namespace FolioTrace.Core;

/// <summary>
/// External document sources (H2.3, Anexo v0.4). A connection is one instance of a provider inside a
/// space. The library itself is not a connection. Providers declare capabilities and the use cases
/// decide what may run; the Host adapters only list, describe and fetch.
/// </summary>
public static class Providers
{
    public const string Drive = "google-drive";
    public const string Local = "local-folder";

    public static readonly IReadOnlyDictionary<string, ProviderInfo> All = new Dictionary<string, ProviderInfo>
    {
        // Drive: files chosen in Google Picker (drive.file scope), never a listing of the account.
        [Drive] = new(Drive, "Google Drive", NeedsAuthorization: true, Browse: false, Pick: true, OriginalLink: true),
        // Local folder: an operator-authorized root mounted read-only on the server.
        [Local] = new(Local, "Carpeta local", NeedsAuthorization: false, Browse: true, Pick: false, OriginalLink: false),
    };

    public static bool Exists(string? provider) => provider is not null && All.ContainsKey(provider);
}

public sealed record ProviderInfo(string Key, string Name, bool NeedsAuthorization, bool Browse, bool Pick, bool OriginalLink);

/// <summary>States of a connection and which operations each one allows.</summary>
public static class Connections
{
    public const string NeedsAuthorization = "needs_authorization";
    public const string Active = "active";
    public const string Disabled = "disabled";
    public const string Disconnected = "disconnected";

    /// <summary>Selecting and importing need an active connection. Imported copies stay usable in any state.</summary>
    public static string? CanImport(string state) => state switch
    {
        Active => null,
        Disabled => "source_disabled",
        _ => "source_not_authorized",
    };

    public static string InitialState(string provider) =>
        Providers.All[provider].NeedsAuthorization ? NeedsAuthorization : Active;

    /// <summary>Enabling a connection returns it to where its credential leaves it.</summary>
    public static string Enabled(string provider, bool hasCredential) =>
        !Providers.All[provider].NeedsAuthorization || hasCredential ? Active : NeedsAuthorization;

    public static string? ValidateAlias(string? alias) =>
        alias?.Trim() is { Length: > 0 and <= 80 } a && !a.Any(char.IsControl) ? null : "invalid_alias";
}

/// <summary>What a source says about one item, before any byte is trusted.</summary>
public sealed record SourceFile(
    string Id, string Name, string MimeType, long? Size, string? Revision, DateTimeOffset? ModifiedAt,
    string? Link, bool Trashed = false, bool CanDownload = true);

/// <summary>One entry when browsing a source that allows it (local folder).</summary>
public sealed record SourceEntry(string Id, string Name, bool Folder, long? Size, DateTimeOffset? ModifiedAt, bool Supported);

/// <summary>How a source item becomes a file the library can ingest.</summary>
public sealed record ImportPlan(string Filename, string Extension, string StoredMime, bool Export);

/// <summary>Bytes copied from a source into quarantine, with what the adapter measured.</summary>
public sealed record FetchedFile(long Size, string Sha256, byte[] Head);

/// <summary>
/// Port for a source adapter. Implementations validate paths and scopes; errors are SourceException
/// codes so one failing source is reported without affecting the others.
/// </summary>
public interface IDocumentSource
{
    string Provider { get; }
    Task<IReadOnlyList<SourceEntry>> Browse(SourceContext context, string? folder, CancellationToken ct);
    Task<SourceFile> Describe(SourceContext context, string id, CancellationToken ct);
    /// <summary>Copies the item (download or export, per plan) to a quarantine path, refusing more than maxBytes.</summary>
    Task<FetchedFile> Fetch(SourceContext context, SourceFile file, ImportPlan plan, string destination, long maxBytes, CancellationToken ct);
}

/// <summary>What an adapter receives about a connection: its settings and, for OAuth providers, an access token.</summary>
public sealed record SourceContext(Guid Space, Guid Connection, IReadOnlyDictionary<string, string> Settings, string? AccessToken);

public sealed class SourceException(string code, bool unavailable = false) : Exception(code)
{
    public string Code { get; } = code;
    /// <summary>The source could not be reached or answered with a server error: recorded on the connection.</summary>
    public bool Unavailable { get; } = unavailable;
}

/// <summary>Google Drive rules of the import contract (Anexo v0.3).</summary>
public static class DriveFiles
{
    public const string GoogleDoc = "application/vnd.google-apps.document";
    public const string GoogleSheet = "application/vnd.google-apps.spreadsheet";
    public const string Folder = "application/vnd.google-apps.folder";

    /// <summary>drive.file: only files the person chose in Picker or the app created.</summary>
    public const string Scope = "https://www.googleapis.com/auth/drive.file";

    /// <summary>
    /// Native Docs export as DOCX and Sheets as XLSX; binary files are downloaded when their MIME
    /// maps to an enabled extension. Anything else is refused with unsupported_format.
    /// </summary>
    public static ImportPlan? Plan(SourceFile file, IReadOnlySet<string> enabled)
    {
        var (extension, export) = file.MimeType switch
        {
            GoogleDoc => (".docx", true),
            GoogleSheet => (".xlsx", true),
            _ when file.MimeType.StartsWith("application/vnd.google-apps.") => ("", false),
            _ => (ExtensionFor(file.MimeType, file.Name), false),
        };
        if (extension == "" || !enabled.Contains(extension)) return null;
        var stored = Uploads.Known[extension].ContentType;
        return new ImportPlan(Filename(file.Name, extension), extension, stored, export);
    }

    static string ExtensionFor(string mime, string name)
    {
        var byName = Uploads.Extension(name);
        // The MIME decides; the name only picks between extensions of the same type (.jpg/.jpeg, .tif/.tiff).
        var candidates = Uploads.Known.Where(k => string.Equals(k.Value.ContentType, mime, StringComparison.OrdinalIgnoreCase))
            .Select(k => k.Key).ToList();
        return candidates.Contains(byName) ? byName : candidates.FirstOrDefault() ?? "";
    }

    /// <summary>A safe file name ending in the stored extension (Drive names may contain slashes or none).</summary>
    public static string Filename(string name, string extension)
    {
        var clean = new string(name.Where(c => !char.IsControl(c) && c is not '/' and not '\\').ToArray()).Trim();
        if (clean.Length == 0) clean = "documento";
        if (!clean.EndsWith(extension, StringComparison.OrdinalIgnoreCase))
        {
            var dot = clean.LastIndexOf('.');
            var current = dot > 0 ? clean[dot..].ToLowerInvariant() : "";
            if (Uploads.Known.ContainsKey(current)) clean = clean[..dot];
            clean += extension;
        }
        if (clean.Length > 255) clean = clean[..(255 - extension.Length)] + extension;
        return clean;
    }

    /// <summary>
    /// The import refuses files the person cannot download or that are in the trash. Drive reports
    /// size only for binary files; exports are bounded while streaming.
    /// </summary>
    public static string? Check(SourceFile file, long maxBytes)
    {
        if (file.Trashed) return "source_item_missing";
        if (!file.CanDownload) return "source_item_unreadable";
        if (file.MimeType == Folder) return "unsupported_format";
        if (file.Size is > 0 && file.Size > maxBytes) return "too_large";
        return null;
    }
}

/// <summary>
/// Rules for local folder items. An item id is a relative path inside the authorized root, with "/"
/// separators. The adapter resolves it against the real root and refuses anything that leaves it.
/// </summary>
public static class LocalPaths
{
    /// <summary>Validates a relative id. Returns its segments or null when it could escape or is malformed.</summary>
    public static IReadOnlyList<string>? Segments(string? id)
    {
        if (id is null) return null;
        if (id.Length == 0) return [];
        if (id.Length > 1024 || id.Contains('\\') || id.Contains('\0') || id.StartsWith('/') || id.Contains(':')) return null;
        var parts = id.Split('/');
        foreach (var p in parts)
            if (p.Length == 0 || p == "." || p == ".." || p.Any(char.IsControl)) return null;
        return parts;
    }

    /// <summary>True when a resolved full path is the root or inside it (both already canonical).</summary>
    public static bool Inside(string root, string path, char separator) =>
        path == root || path.StartsWith(root.TrimEnd(separator) + separator, StringComparison.Ordinal);

    /// <summary>A local file is copied as is when its extension is known and enabled.</summary>
    public static ImportPlan? Plan(SourceFile file, IReadOnlySet<string> enabled)
    {
        var extension = Uploads.Extension(file.Name);
        if (!Uploads.Known.TryGetValue(extension, out var format) || !enabled.Contains(extension)) return null;
        return new ImportPlan(file.Name, extension, format.ContentType, false);
    }

    /// <summary>Operator roots from configuration: "name=/path;other=/path". Names are what connections store.</summary>
    public static IReadOnlyDictionary<string, string> Roots(string? configured)
    {
        var roots = new Dictionary<string, string>();
        foreach (var entry in (configured ?? "").Split(';', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries))
        {
            var eq = entry.IndexOf('=');
            if (eq <= 0) continue;
            var name = entry[..eq].Trim();
            var path = entry[(eq + 1)..].Trim();
            if (name.Length is > 0 and <= 40 && name.All(c => char.IsAsciiLetterOrDigit(c) || c is '-' or '_') && path.Length > 0)
                roots[name] = path;
        }
        return roots;
    }
}

/// <summary>Import decision for a source item, mirroring the own library (Anexo v0.3).</summary>
public static class SourceImport
{
    /// <summary>
    /// First import of an item creates a document linked to it. Importing it again goes to that same
    /// document: same bytes reuse the version, other bytes create a new one. Equal bytes from another
    /// connection never merge documents (separate provenance and policies).
    /// </summary>
    public static UploadOutcome Decide(Guid? linkedDocument, bool sameBytesInLinked) =>
        Import.Decide(linkedDocument, sameBytesInLinked);

    /// <summary>Item ids accepted per provider before any call to the source.</summary>
    public static bool ValidItem(string provider, string? id) => provider switch
    {
        Providers.Drive => id is { Length: > 0 and <= 200 } && id.All(c => char.IsAsciiLetterOrDigit(c) || c is '-' or '_'),
        Providers.Local => LocalPaths.Segments(id) is { Count: > 0 },
        _ => false,
    };

    public static ImportPlan? Plan(string provider, SourceFile file, IReadOnlySet<string> enabled) =>
        provider == Providers.Drive ? DriveFiles.Plan(file, enabled) : LocalPaths.Plan(file, enabled);

    /// <summary>The worker re-checks these for the requester before publishing a source import.</summary>
    public static readonly string[] JobPermissions = [Permission.DocumentsWrite, Permission.SourcesImport];

    public static string OutcomeName(UploadOutcome outcome) => outcome switch
    {
        UploadOutcome.NewDocument => "new_document",
        UploadOutcome.NewVersion => "new_version",
        _ => "reuse_version",
    };
}
