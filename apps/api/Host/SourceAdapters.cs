using System.Net;
using System.Net.Http.Headers;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using FolioTrace.Core;

/// <summary>
/// Source settings (H2.3). Local roots are authorized by the operator; Drive is enabled when a client
/// is configured. The endpoints default to Google; the simulated Drive (infra/drive-dev.mjs) overrides them.
/// </summary>
sealed record SourceOptions(IReadOnlyDictionary<string, string> LocalRoots, DriveOptions? Drive, byte[]? Key)
{
    public string? KeyId => Key is null ? null : Convert.ToHexStringLower(SHA256.HashData(Key))[..12];

    public static SourceOptions From(IConfiguration config)
    {
        var drive = config.GetSection("Folio:Drive");
        DriveOptions? d = null;
        if (!string.IsNullOrEmpty(drive["ClientId"]))
        {
            Uri U(string key, string fallback) => new(drive[key] is { Length: > 0 } v ? v : fallback);
            d = new DriveOptions(drive["ClientId"]!, drive["ClientSecret"] ?? "", drive["ApiKey"] ?? "", drive["AppId"] ?? "",
                U("AuthUrl", "https://accounts.google.com/o/oauth2/v2/auth"), U("TokenUrl", "https://oauth2.googleapis.com/token"),
                U("RevokeUrl", "https://oauth2.googleapis.com/revoke"), U("UserInfoUrl", "https://openidconnect.googleapis.com/v1/userinfo"),
                U("ApiBase", "https://www.googleapis.com"), drive["PickerUrl"] is { Length: > 0 } p ? new Uri(p) : null);
        }
        byte[]? key = null;
        if (config["Folio:Sources:Key"] is { Length: > 0 } k)
        {
            key = Convert.FromBase64String(k);
            if (key.Length != 32) throw new InvalidOperationException("Folio:Sources:Key must be 32 bytes in base64");
        }
        var roots = LocalPaths.Roots(config["Folio:Sources:LocalRoots"])
            .ToDictionary(r => r.Key, r => Path.GetFullPath(r.Value));
        return new SourceOptions(roots, d, key);
    }
}

sealed record DriveOptions(string ClientId, string ClientSecret, string ApiKey, string AppId, Uri AuthUrl, Uri TokenUrl,
    Uri RevokeUrl, Uri UserInfoUrl, Uri ApiBase, Uri? PickerUrl)
{
    /// <summary>Simulated when a picker page is configured (development and CI only).</summary>
    public bool Simulated => PickerUrl is not null;
}

/// <summary>
/// Seals connector credentials with AES-GCM. The connection is the associated data, so a sealed
/// blob copied to another connection or space does not open.
/// </summary>
static class SecretBox
{
    public static byte[] Seal(byte[] key, Guid space, Guid connection, string plaintext)
    {
        var nonce = RandomNumberGenerator.GetBytes(12);
        var data = Encoding.UTF8.GetBytes(plaintext);
        var cipher = new byte[data.Length];
        var tag = new byte[16];
        using var aes = new AesGcm(key, 16);
        aes.Encrypt(nonce, data, cipher, tag, Aad(space, connection));
        return [.. nonce, .. tag, .. cipher];
    }

    public static string Open(byte[] key, Guid space, Guid connection, byte[] sealedBytes)
    {
        var nonce = sealedBytes.AsSpan(0, 12);
        var tag = sealedBytes.AsSpan(12, 16);
        var cipher = sealedBytes.AsSpan(28);
        var data = new byte[cipher.Length];
        using var aes = new AesGcm(key, 16);
        aes.Decrypt(nonce, cipher, tag, data, Aad(space, connection));
        return Encoding.UTF8.GetString(data);
    }

    static byte[] Aad(Guid space, Guid connection) => Encoding.ASCII.GetBytes($"folio.source/{space}/{connection}");
}

/// <summary>Streams a source into a quarantine file with a size limit, hashing and keeping the head for the signature check.</summary>
static class Quarantine
{
    public static async Task<FetchedFile> Copy(Stream input, string destination, long maxBytes, CancellationToken ct)
    {
        Directory.CreateDirectory(Path.GetDirectoryName(destination)!);
        var part = $"{destination}.{Guid.NewGuid():N}.part";
        long received = 0;
        var head = new byte[1024];
        var headLength = 0;
        try
        {
            using var hash = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
            await using (var file = new FileStream(part, FileMode.CreateNew, FileAccess.Write, FileShare.None, 81920, true))
            {
                var buffer = new byte[81920];
                int read;
                while ((read = await input.ReadAsync(buffer, ct)) > 0)
                {
                    received += read;
                    if (received > maxBytes) throw new SourceException("too_large");
                    if (headLength < head.Length)
                    {
                        var n = Math.Min(read, head.Length - headLength);
                        Array.Copy(buffer, 0, head, headLength, n);
                        headLength += n;
                    }
                    hash.AppendData(buffer, 0, read);
                    await file.WriteAsync(buffer.AsMemory(0, read), ct);
                }
            }
            if (received == 0) throw new SourceException("invalid_size");
            File.Move(part, destination, overwrite: true);
            return new FetchedFile(received, Convert.ToHexStringLower(hash.GetHashAndReset()), head[..headLength]);
        }
        finally
        {
            if (File.Exists(part)) File.Delete(part);
        }
    }
}

/// <summary>
/// Google Drive v3 adapter. Reads only files the person chose in Picker (drive.file). Native Docs and
/// Sheets are exported (DOCX, XLSX); binary files are downloaded. Network and 5xx errors mark the
/// source unavailable; they never reach other connections.
/// </summary>
sealed class DriveSource(IHttpClientFactory http, SourceOptions options) : IDocumentSource
{
    public string Provider => Providers.Drive;
    DriveOptions Drive => options.Drive ?? throw new SourceException("provider_not_configured");

    public Task<IReadOnlyList<SourceEntry>> Browse(SourceContext context, string? folder, CancellationToken ct) =>
        throw new SourceException("not_supported");

    public async Task<SourceFile> Describe(SourceContext context, string id, CancellationToken ct)
    {
        var fields = "id,name,mimeType,size,headRevisionId,version,modifiedTime,webViewLink,trashed,capabilities/canDownload";
        using var response = await Send(context, $"drive/v3/files/{Uri.EscapeDataString(id)}?fields={Uri.EscapeDataString(fields)}&supportsAllDrives=true", ct);
        var json = JsonNode.Parse(await response.Content.ReadAsStringAsync(ct))!;
        var size = json["size"]?.GetValue<string>() is { } s && long.TryParse(s, out var n) ? n : (long?)null;
        return new SourceFile(
            json["id"]!.GetValue<string>(), json["name"]?.GetValue<string>() ?? "", json["mimeType"]?.GetValue<string>() ?? "",
            size,
            // Binary files have a head revision; native files only a version number.
            json["headRevisionId"]?.GetValue<string>() ?? (json["version"]?.GetValue<string>() is { } v ? "version:" + v : null),
            json["modifiedTime"]?.GetValue<string>() is { } m ? DateTimeOffset.Parse(m) : null,
            json["webViewLink"]?.GetValue<string>(),
            json["trashed"]?.GetValue<bool>() ?? false,
            json["capabilities"]?["canDownload"]?.GetValue<bool>() ?? true);
    }

    public async Task<FetchedFile> Fetch(SourceContext context, SourceFile file, ImportPlan plan, string destination, long maxBytes, CancellationToken ct)
    {
        var id = Uri.EscapeDataString(file.Id);
        var path = plan.Export
            ? $"drive/v3/files/{id}/export?mimeType={Uri.EscapeDataString(plan.StoredMime)}"
            : $"drive/v3/files/{id}?alt=media&supportsAllDrives=true";
        using var response = await Send(context, path, ct, HttpCompletionOption.ResponseHeadersRead);
        if (response.Content.Headers.ContentLength is > 0 and var length && length > maxBytes) throw new SourceException("too_large");
        await using var stream = await response.Content.ReadAsStreamAsync(ct);
        return await Quarantine.Copy(stream, destination, maxBytes, ct);
    }

    async Task<HttpResponseMessage> Send(SourceContext context, string path, CancellationToken ct,
        HttpCompletionOption completion = HttpCompletionOption.ResponseContentRead)
    {
        var request = new HttpRequestMessage(HttpMethod.Get, new Uri(Drive.ApiBase, path));
        request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", context.AccessToken ?? throw new SourceException("source_not_authorized"));
        HttpResponseMessage response;
        try
        {
            response = await http.CreateClient("sources").SendAsync(request, completion, ct);
        }
        catch (Exception e) when (e is HttpRequestException or TaskCanceledException)
        {
            throw new SourceException("source_unavailable", unavailable: true);
        }
        if (response.IsSuccessStatusCode) return response;
        var status = response.StatusCode;
        var reason = "";
        try { reason = JsonNode.Parse(await response.Content.ReadAsStringAsync(ct))?["error"]?["errors"]?[0]?["reason"]?.GetValue<string>() ?? ""; }
        catch (JsonException) { }
        response.Dispose();
        throw status switch
        {
            HttpStatusCode.Unauthorized => new SourceException("source_token_rejected"),
            HttpStatusCode.NotFound => new SourceException("source_item_missing"),
            HttpStatusCode.TooManyRequests => new SourceException("source_rate_limited", unavailable: true),
            HttpStatusCode.Forbidden when reason is "rateLimitExceeded" or "userRateLimitExceeded" => new SourceException("source_rate_limited", unavailable: true),
            HttpStatusCode.Forbidden or HttpStatusCode.BadRequest when reason is "fileNotExportable" or "fileNotDownloadable" or "badRequest"
                => new SourceException("unsupported_format"),
            HttpStatusCode.Forbidden => new SourceException("source_item_unreadable"),
            >= HttpStatusCode.InternalServerError => new SourceException("source_unavailable", unavailable: true),
            _ => new SourceException("source_error"),
        };
    }
}

/// <summary>Google OAuth for the Drive connection: separate from sign-in, PKCE, offline access, drive.file only.</summary>
sealed class DriveOAuth(IHttpClientFactory http, SourceOptions options)
{
    DriveOptions Drive => options.Drive ?? throw new SourceException("provider_not_configured");
    public static string Scopes => $"openid email {DriveFiles.Scope}";

    public string AuthorizeUrl(string redirect, string state, string challenge, string? hint)
    {
        var q = new Dictionary<string, string>
        {
            ["client_id"] = Drive.ClientId, ["redirect_uri"] = redirect, ["response_type"] = "code", ["scope"] = Scopes,
            ["state"] = state, ["code_challenge"] = challenge, ["code_challenge_method"] = "S256",
            ["access_type"] = "offline", ["prompt"] = "consent", ["include_granted_scopes"] = "false",
        };
        if (hint is { Length: > 0 }) q["login_hint"] = hint;
        return Drive.AuthUrl + "?" + string.Join("&", q.Select(p => $"{p.Key}={Uri.EscapeDataString(p.Value)}"));
    }

    public Task<JsonNode> Exchange(string code, string verifier, string redirect, CancellationToken ct) => Token(new()
    {
        ["grant_type"] = "authorization_code", ["code"] = code, ["code_verifier"] = verifier, ["redirect_uri"] = redirect,
    }, ct);

    public Task<JsonNode> Refresh(string refreshToken, CancellationToken ct) => Token(new()
    {
        ["grant_type"] = "refresh_token", ["refresh_token"] = refreshToken,
    }, ct);

    async Task<JsonNode> Token(Dictionary<string, string> form, CancellationToken ct)
    {
        form["client_id"] = Drive.ClientId;
        form["client_secret"] = Drive.ClientSecret;
        HttpResponseMessage response;
        try { response = await http.CreateClient("sources").PostAsync(Drive.TokenUrl, new FormUrlEncodedContent(form), ct); }
        catch (Exception e) when (e is HttpRequestException or TaskCanceledException)
        {
            throw new SourceException("source_unavailable", unavailable: true);
        }
        using (response)
        {
            var text = await response.Content.ReadAsStringAsync(ct);
            if ((int)response.StatusCode >= 500) throw new SourceException("source_unavailable", unavailable: true);
            JsonNode? json = null;
            try { json = JsonNode.Parse(text); } catch (JsonException) { }
            if (!response.IsSuccessStatusCode || json?["access_token"] is null)
                throw new SourceException(json?["error"]?.GetValue<string>() == "invalid_grant" ? "authorization_revoked" : "authorization_failed");
            return json;
        }
    }

    public async Task<string?> Email(string accessToken, CancellationToken ct)
    {
        using var request = new HttpRequestMessage(HttpMethod.Get, Drive.UserInfoUrl);
        request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", accessToken);
        try
        {
            using var response = await http.CreateClient("sources").SendAsync(request, ct);
            if (!response.IsSuccessStatusCode) return null;
            return JsonNode.Parse(await response.Content.ReadAsStringAsync(ct))?["email"]?.GetValue<string>();
        }
        catch (Exception e) when (e is HttpRequestException or TaskCanceledException) { return null; }
    }

    /// <summary>Best effort: Google revokes the grant; the credential is deleted locally either way.</summary>
    public async Task<bool> Revoke(string token, CancellationToken ct)
    {
        try
        {
            using var response = await http.CreateClient("sources").PostAsync(Drive.RevokeUrl,
                new FormUrlEncodedContent(new Dictionary<string, string> { ["token"] = token }), ct);
            return response.IsSuccessStatusCode;
        }
        catch (Exception e) when (e is HttpRequestException or TaskCanceledException) { return false; }
    }
}

/// <summary>
/// Read-only folder adapter. Ids are relative paths validated by Core; resolution stays inside the
/// operator root, symbolic links are neither listed nor followed, and the opened handle is checked
/// again (Linux) so a path swapped for a link after validation is refused.
/// </summary>
sealed class LocalFolderSource(SourceOptions options) : IDocumentSource
{
    public string Provider => Providers.Local;

    string Root(SourceContext context)
    {
        if (!context.Settings.TryGetValue("root", out var name) || !options.LocalRoots.TryGetValue(name, out var root))
            throw new SourceException("source_root_unknown");
        if (!Directory.Exists(root)) throw new SourceException("source_unavailable", unavailable: true);
        // The configured root may be reached through links (a mount point); compare against its real path.
        return RealPath(root);
    }

    static string RealPath(string path)
    {
        var current = Path.GetPathRoot(Path.GetFullPath(path))!;
        foreach (var part in Path.GetFullPath(path)[current.Length..].Split(Path.DirectorySeparatorChar, StringSplitOptions.RemoveEmptyEntries))
        {
            var next = Path.Combine(current, part);
            var info = new DirectoryInfo(next);
            current = info.LinkTarget is not null ? Path.GetFullPath(info.ResolveLinkTarget(true)!.FullName) : next;
        }
        return current.TrimEnd(Path.DirectorySeparatorChar);
    }

    /// <summary>Walks the validated segments from the root, refusing any link on the way.</summary>
    static string Resolve(string root, string? id, bool expectFile)
    {
        var segments = LocalPaths.Segments(id ?? "") ?? throw new SourceException("invalid_item");
        var path = root;
        for (var i = 0; i < segments.Count; i++)
        {
            path = Path.Combine(path, segments[i]);
            var last = i == segments.Count - 1;
            FileSystemInfo node = last && expectFile ? new FileInfo(path) : new DirectoryInfo(path);
            if (!node.Exists) throw new SourceException("source_item_missing");
            if (node.LinkTarget is not null || node.Attributes.HasFlag(FileAttributes.ReparsePoint)) throw new SourceException("invalid_item");
            if (segments[i].StartsWith('.')) throw new SourceException("invalid_item");
        }
        var full = Path.GetFullPath(path);
        if (!LocalPaths.Inside(root, full, Path.DirectorySeparatorChar)) throw new SourceException("invalid_item");
        return full;
    }

    public Task<IReadOnlyList<SourceEntry>> Browse(SourceContext context, string? folder, CancellationToken ct)
    {
        var root = Root(context);
        var dir = Resolve(root, folder, expectFile: false);
        var prefix = string.IsNullOrEmpty(folder) ? "" : folder + "/";
        var entries = new List<SourceEntry>();
        try
        {
            foreach (var info in new DirectoryInfo(dir).EnumerateFileSystemInfos())
            {
                if (info.Name.StartsWith('.') || info.LinkTarget is not null) continue;
                if (info is DirectoryInfo)
                    entries.Add(new SourceEntry(prefix + info.Name, info.Name, true, null, info.LastWriteTimeUtc, true));
                else if (info is FileInfo file)
                    entries.Add(new SourceEntry(prefix + info.Name, info.Name, false, file.Length, file.LastWriteTimeUtc,
                        Uploads.Known.ContainsKey(Uploads.Extension(info.Name))));
            }
        }
        catch (UnauthorizedAccessException) { throw new SourceException("source_item_unreadable"); }
        catch (IOException) { throw new SourceException("source_unavailable", unavailable: true); }
        return Task.FromResult<IReadOnlyList<SourceEntry>>(
            [.. entries.OrderByDescending(e => e.Folder).ThenBy(e => e.Name, StringComparer.CurrentCultureIgnoreCase)]);
    }

    public Task<SourceFile> Describe(SourceContext context, string id, CancellationToken ct)
    {
        var path = Resolve(Root(context), id, expectFile: true);
        var info = new FileInfo(path);
        var extension = Uploads.Extension(info.Name);
        var mime = Uploads.Known.TryGetValue(extension, out var f) ? f.ContentType : "application/octet-stream";
        // No revision ids on a plain folder: modification time and size identify what was read.
        var revision = $"{info.LastWriteTimeUtc:yyyyMMddTHHmmss.fffffffZ}/{info.Length}";
        return Task.FromResult(new SourceFile(id, info.Name, mime, info.Length, revision, info.LastWriteTimeUtc, null));
    }

    public async Task<FetchedFile> Fetch(SourceContext context, SourceFile file, ImportPlan plan, string destination, long maxBytes, CancellationToken ct)
    {
        var root = Root(context);
        var path = Resolve(root, file.Id, expectFile: true);
        try
        {
            await using var stream = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read, 81920, true);
            if (OperatingSystem.IsLinux())
            {
                // What the handle really points to, after any swap between the check and the open.
                var fd = stream.SafeFileHandle.DangerousGetHandle().ToInt32();
                var real = new FileInfo($"/proc/self/fd/{fd}").LinkTarget;
                if (real is null || !LocalPaths.Inside(root, real, '/')) throw new SourceException("invalid_item");
            }
            if (stream.Length > maxBytes) throw new SourceException("too_large");
            return await Quarantine.Copy(stream, destination, maxBytes, ct);
        }
        catch (UnauthorizedAccessException) { throw new SourceException("source_item_unreadable"); }
        catch (FileNotFoundException) { throw new SourceException("source_item_missing"); }
        catch (IOException) when (!File.Exists(path)) { throw new SourceException("source_item_missing"); }
    }
}
