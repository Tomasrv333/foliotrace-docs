using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using FolioTrace.Core;

/// <summary>Adapters by provider key.</summary>
sealed class SourceAdapters(IEnumerable<IDocumentSource> adapters)
{
    readonly Dictionary<string, IDocumentSource> byProvider = adapters.ToDictionary(a => a.Provider);
    public IDocumentSource For(string provider) => byProvider[provider];
}

sealed record ConnectionRow(Guid Id, string Provider, string Alias, string State, JsonObject Settings, string? Account,
    string? LastError, DateTimeOffset? LastErrorAt, DateTimeOffset? LastUsedAt, DateTimeOffset CreatedAt, DateTimeOffset? AuthorizedAt, int Items)
{
    public IReadOnlyDictionary<string, string> SettingsMap =>
        Settings.Where(p => p.Value is JsonValue).ToDictionary(p => p.Key, p => p.Value!.ToString());
}

/// <summary>
/// H2.3 external sources: connection administration (sources.manage), Drive authorization separate
/// from sign-in, Picker token, folder browsing and imports (sources.import). An import copies the
/// item into quarantine outside any transaction, then registers the version and its job like an
/// upload, with its provenance. One failing source answers 502 and is recorded on its connection
/// only; the library, other connections and existing copies keep working.
/// </summary>
static partial class SpaceEndpoints
{
    const string ConnectionSql =
        "SELECT c.id, c.provider, c.alias, c.state, c.settings::text, c.account_email, c.last_error, c.last_error_at, c.last_used_at, " +
        "c.created_at, c.authorized_at, (SELECT count(*)::int FROM source_item i WHERE i.space=c.space AND i.connection=c.id) FROM source_connection c";

    static ConnectionRow ReadConnection(Npgsql.NpgsqlDataReader r) => new(
        r.GetGuid(0), r.GetString(1), r.GetString(2), r.GetString(3), JsonNode.Parse(r.GetString(4))!.AsObject(), r.StringOrNull(5),
        r.StringOrNull(6), r.TimeOrNull(7), r.TimeOrNull(8), r.Time(9), r.TimeOrNull(10), r.GetInt32(11));

    static Task<ConnectionRow?> LoadConnection(Tx tx, Guid id) =>
        tx.Row<ConnectionRow?>(ConnectionSql + " WHERE c.id=@c", ReadConnection, ("c", id));

    static object Describe(ConnectionRow c, bool manage)
    {
        var info = Providers.All[c.Provider];
        return new
        {
            id = c.Id, provider = c.Provider, providerName = info.Name, alias = c.Alias, state = c.State,
            account = c.Account, root = c.Settings["root"]?.ToString(), items = c.Items,
            capabilities = new { browse = info.Browse, pick = info.Pick, originalLink = info.OriginalLink },
            canImport = Connections.CanImport(c.State) is null,
            lastUsedAt = c.LastUsedAt, createdAt = c.CreatedAt, authorizedAt = c.AuthorizedAt,
            // Error codes only; administrators inspect them. Credentials are never part of any answer.
            lastError = manage ? c.LastError : c.LastError is null ? null : "source_error",
            lastErrorAt = c.LastErrorAt,
        };
    }

    static IResult Unavailable(string code) => Results.Json(new { error = code }, statusCode: 502);

    static void MapSources(RouteGroupBuilder s)
    {
        s.MapGet("/sources", (HttpContext http, Db db, SourceOptions so) =>
        {
            var actor = http.Actor();
            var manage = Roles.PermissionsOf(actor.Role).Contains(Permission.SourcesManage);
            return db.Space(actor.Space, async tx =>
            {
                var rows = await tx.Rows(ConnectionSql + " ORDER BY c.created_at, c.id", ReadConnection);
                return Results.Ok(new
                {
                    library = new { name = "Biblioteca propia", documents = await tx.Row(
                        "SELECT count(*)::int FROM document d WHERE d.deleted_at IS NULL AND NOT EXISTS (SELECT 1 FROM source_item i WHERE i.space=d.space AND i.doc=d.id)",
                        r => r.GetInt32(0)) },
                    providers = Providers.All.Values.Select(p => new
                    {
                        key = p.Key, name = p.Name,
                        available = p.Key == Providers.Drive ? so.Drive is not null : so.LocalRoots.Count > 0,
                        simulated = p.Key == Providers.Drive && so.Drive?.Simulated == true,
                        roots = manage && p.Key == Providers.Local ? so.LocalRoots.Keys.Order().ToArray() : null,
                    }),
                    connections = rows.Select(c => Describe(c, manage)),
                });
            });
        }).Require(Permission.SourcesRead);

        s.MapPost("/sources", (HttpContext http, Db db, SourceOptions so, ConnectionRequest body) =>
        {
            var actor = http.Actor();
            if (!Providers.Exists(body.Provider)) return Task.FromResult(Invalid("invalid_provider"));
            if (Connections.ValidateAlias(body.Alias) is { } aliasError) return Task.FromResult(Invalid(aliasError));
            var settings = new JsonObject();
            if (body.Provider == Providers.Drive && so.Drive is null) return Task.FromResult(Invalid("provider_not_configured"));
            if (body.Provider == Providers.Local)
            {
                if (body.Root is null || !so.LocalRoots.ContainsKey(body.Root)) return Task.FromResult(Invalid("source_root_unknown"));
                settings["root"] = body.Root;
            }
            return db.Space(actor.Space, async tx =>
            {
                var id = Guid.NewGuid();
                var state = Connections.InitialState(body.Provider!);
                await tx.Exec("INSERT INTO source_connection(space,id,provider,alias,state,settings,created_by) VALUES (@s,@i,@p,@a,@st,@x::jsonb,@by)",
                    ("s", actor.Space), ("i", id), ("p", body.Provider), ("a", body.Alias!.Trim()), ("st", state),
                    ("x", settings.ToJsonString()), ("by", actor.Account));
                await tx.Audit(actor.Space, actor.Account, "source.created", $"source:{id}",
                    new { provider = body.Provider, alias = body.Alias!.Trim(), root = body.Root });
                return Results.Json(Describe((await LoadConnection(tx, id))!, true), statusCode: 201);
            });
        }).Require(Permission.SourcesManage);

        s.MapPatch("/sources/{connection:guid}", (HttpContext http, Db db, Guid connection, ConnectionPatch body) =>
        {
            var actor = http.Actor();
            if (body.Alias is not null && Connections.ValidateAlias(body.Alias) is { } aliasError) return Task.FromResult(Invalid(aliasError));
            return db.Space(actor.Space, async tx =>
            {
                var c = await tx.Row("SELECT provider, alias, state, EXISTS (SELECT 1 FROM source_credential k WHERE k.space=c.space AND k.connection=c.id) " +
                                     "FROM source_connection c WHERE id=@c FOR UPDATE",
                    r => (Provider: r.GetString(0), Alias: r.GetString(1), State: r.GetString(2), Credential: r.GetBoolean(3)), ("c", connection));
                if (c.Provider is null) return NotFound();
                var alias = body.Alias?.Trim() ?? c.Alias;
                var state = body.Enabled switch
                {
                    false => Connections.Disabled,
                    true when c.State is Connections.Disabled or Connections.Disconnected => Connections.Enabled(c.Provider, c.Credential),
                    _ => c.State,
                };
                await tx.Exec("UPDATE source_connection SET alias=@a, state=@st WHERE id=@c", ("a", alias), ("st", state), ("c", connection));
                await tx.Audit(actor.Space, actor.Account, body.Enabled switch { false => "source.disabled", true => "source.enabled", _ => "source.renamed" },
                    $"source:{connection}", new { before = new { alias = c.Alias, state = c.State }, after = new { alias, state } });
                return Results.Ok(Describe((await LoadConnection(tx, connection))!, true));
            });
        }).Require(Permission.SourcesManage);

        // Drive authorization is separate from sign-in: its own consent, drive.file only, offline access.
        s.MapPost("/sources/{connection:guid}/authorize", (HttpContext http, Db db, FolioOptions options, SourceOptions so, DriveOAuth oauth,
            Guid connection, AuthorizeRequest? body) =>
        {
            var actor = http.Actor();
            return db.Space(actor.Space, async tx =>
            {
                var c = await LoadConnection(tx, connection);
                if (c is null) return NotFound();
                if (c.Provider != Providers.Drive) return Invalid("not_supported");
                if (so.Drive is null) return Invalid("provider_not_configured");
                if (so.Keys is null) return Results.Json(new { error = "sources_key_missing" }, statusCode: 503);
                var (state, stateHash) = Tokens.New();
                var verifier = Tokens.New().Token;
                var challenge = Convert.ToBase64String(SHA256.HashData(Encoding.ASCII.GetBytes(verifier))).TrimEnd('=').Replace('+', '-').Replace('/', '_');
                await tx.Exec("INSERT INTO source_authorization(state_sha256,space,connection,account,verifier,expires_at) VALUES (@h,@s,@c,@a,@v,now()+interval '10 minutes')",
                    ("h", stateHash), ("s", actor.Space), ("c", connection), ("a", actor.Account), ("v", verifier));
                var hint = body?.Account is { Length: > 3 and < 255 } h && Invitations.LooksLikeEmail(h) ? h : null;
                return Results.Ok(new { url = oauth.AuthorizeUrl(DriveCallback(options), state, challenge, hint) });
            });
        }).Require(Permission.SourcesManage);

        s.MapPost("/sources/{connection:guid}/disconnect", async (HttpContext http, Db db, SourceOptions so, DriveOAuth oauth, Guid connection, CancellationToken ct) =>
        {
            var actor = http.Actor();
            var found = await db.Space(actor.Space, async tx =>
            {
                var c = await LoadConnection(tx, connection);
                var sealedBytes = await tx.Row("SELECT sealed, key_id FROM source_credential WHERE connection=@c",
                    r => (Blob: (byte[])r[0], KeyId: r.GetString(1)), ("c", connection));
                return (Connection: c, Sealed: sealedBytes);
            });
            if (found.Connection is null) return NotFound();
            var revoked = false;
            if (found.Sealed.Blob is not null && so.Keys is not null && so.Drive is not null)
            {
                // A credential sealed with a key this instance no longer has cannot be revoked at
                // Google; it is still deleted here (the owner can revoke it in their Google account).
                JsonNode? credential = null;
                try { credential = JsonNode.Parse(so.Keys.Open(found.Sealed.KeyId, actor.Space, connection, found.Sealed.Blob)); }
                catch (CryptographicException) { }
                if (credential is not null)
                    revoked = await oauth.Revoke(credential["refresh"]?.GetValue<string>() ?? credential["access"]!.GetValue<string>(), ct);
            }
            return await db.Space(actor.Space, async tx =>
            {
                await tx.Exec("SELECT 1 FROM source_connection WHERE id=@c FOR UPDATE", ("c", connection));
                await tx.Exec("DELETE FROM source_credential WHERE connection=@c", ("c", connection));
                await tx.Exec("DELETE FROM source_authorization WHERE connection=@c", ("c", connection));
                await tx.Exec("UPDATE source_connection SET state='disconnected' WHERE id=@c", ("c", connection));
                // Copies already imported stay in the library under the space's rules.
                await tx.Audit(actor.Space, actor.Account, "source.disconnected", $"source:{connection}",
                    new { revokedAtProvider = revoked, hadCredential = found.Sealed.Blob is not null });
                return Results.Ok(Describe((await LoadConnection(tx, connection))!, true));
            });
        }).Require(Permission.SourcesManage);

        s.MapGet("/sources/{connection:guid}/activity", (HttpContext http, Db db, Guid connection) => db.Space(http.Actor().Space, async tx =>
        {
            if (await LoadConnection(tx, connection) is null) return NotFound();
            return Results.Ok(await tx.Rows(
                "SELECT e.id, e.at, a.email, e.action, e.target, e.detail::text FROM audit_event e LEFT JOIN account a ON a.id=e.actor " +
                "WHERE e.target=@t OR e.detail->>'connection'=@c ORDER BY e.id DESC LIMIT 50",
                r => new { id = r.GetInt64(0), at = r.Time(1), actorEmail = r.StringOrNull(2), action = r.GetString(3), target = r.StringOrNull(4), detail = JsonNode.Parse(r.GetString(5)) },
                ("t", $"source:{connection}"), ("c", connection.ToString())));
        })).Require(Permission.SourcesManage);

        s.MapGet("/sources/{connection:guid}/items", async (HttpContext http, Db db, SourceAdapters adapters, Guid connection, string? folder, CancellationToken ct) =>
        {
            var actor = http.Actor();
            var c = await db.Space(actor.Space, tx => LoadConnection(tx, connection));
            if (c is null) return NotFound();
            if (!Providers.All[c.Provider].Browse) return Invalid("not_supported");
            if (Connections.CanImport(c.State) is { } blocked) return Conflict(blocked);
            if (folder is { Length: > 0 } && LocalPaths.Segments(folder) is null) return Invalid("invalid_item");
            try
            {
                var entries = await adapters.For(c.Provider).Browse(new SourceContext(actor.Space, connection, c.SettingsMap, null), folder, ct);
                return Results.Ok(new { folder = folder ?? "", entries });
            }
            catch (SourceException e)
            {
                if (e.Unavailable) await MarkSourceError(db, actor, connection, e.Code);
                return e.Unavailable ? Unavailable(e.Code) : Invalid(e.Code);
            }
        }).Require(Permission.SourcesImport);

        // Google Picker runs in the browser with a short-lived drive.file token; the API then reads
        // only what was picked, with the credential it keeps server-side.
        s.MapPost("/sources/{connection:guid}/picker", async (HttpContext http, Db db, FolioOptions options, SourceOptions so, DriveOAuth oauth,
            Guid connection, CancellationToken ct) =>
        {
            var actor = http.Actor();
            var c = await db.Space(actor.Space, tx => LoadConnection(tx, connection));
            if (c is null) return NotFound();
            if (c.Provider != Providers.Drive) return Invalid("not_supported");
            if (Connections.CanImport(c.State) is { } blocked) return Conflict(blocked);
            try
            {
                var token = await AccessToken(db, so, oauth, actor, connection, ct);
                var drive = so.Drive!;
                var url = drive.PickerUrl is { } picker
                    ? $"{picker}?token={Uri.EscapeDataString(token)}&key={Uri.EscapeDataString(drive.ApiKey)}&origin={Uri.EscapeDataString(options.Origin)}"
                    : null;
                return Results.Ok(new
                {
                    mode = drive.Simulated ? "simulated" : "google", accessToken = token, developerKey = drive.ApiKey, appId = drive.AppId,
                    scope = DriveFiles.Scope, account = c.Account, url,
                    origin = drive.PickerUrl?.GetLeftPart(UriPartial.Authority) ?? "https://docs.google.com",
                });
            }
            catch (SourceException e)
            {
                if (e.Unavailable) { await MarkSourceError(db, actor, connection, e.Code); return Unavailable(e.Code); }
                return Conflict(e.Code);
            }
        }).Require(Permission.SourcesImport);

        s.MapPost("/sources/{connection:guid}/imports", (HttpContext http, Db db, FolioOptions options, SourceOptions so, SourceAdapters adapters,
            DriveOAuth oauth, Guid connection, SourceImportRequest body, CancellationToken ct) =>
            ImportFromSource(http.Actor(), db, options, so, adapters, oauth, connection, body, ct)).Require(Permission.SourcesImport);
    }

    static string DriveCallback(FolioOptions options) => $"{options.Origin}/api/app/sources/drive/callback";

    static async Task MarkSourceError(Db db, Actor actor, Guid connection, string code) =>
        await db.Space(actor.Space, async tx =>
        {
            await tx.Exec("UPDATE source_connection SET last_error=@e, last_error_at=now() WHERE id=@c", ("e", code), ("c", connection));
            await tx.Audit(actor.Space, actor.Account, "source.failed", $"source:{connection}", new { error = code });
            return 0;
        });

    /// <summary>
    /// A valid access token for a Drive connection, refreshed with the sealed refresh token when it
    /// expires. A refused refresh (revoked at Google) drops the credential and asks for re-authorization.
    /// </summary>
    static async Task<string> AccessToken(Db db, SourceOptions so, DriveOAuth oauth, Actor actor, Guid connection, CancellationToken ct, bool force = false)
    {
        if (so.Keys is null || so.Drive is null) throw new SourceException("source_not_authorized");
        var stored = await db.Space(actor.Space, tx => tx.Row("SELECT sealed, key_id FROM source_credential WHERE connection=@c",
            r => (Blob: (byte[])r[0], KeyId: r.GetString(1)), ("c", connection)));
        if (stored.Blob is null) throw new SourceException("source_not_authorized");
        JsonNode credential;
        // F3: opened with the key the row names (primary or a previous one still configured).
        try { credential = JsonNode.Parse(so.Keys.Open(stored.KeyId, actor.Space, connection, stored.Blob))!; }
        catch (CryptographicException) { throw new SourceException("source_not_authorized"); }
        var expires = credential["expires"]?.GetValue<DateTimeOffset>() ?? DateTimeOffset.MinValue;
        if (!force && expires > DateTimeOffset.UtcNow.AddSeconds(60)) return credential["access"]!.GetValue<string>();
        if (credential["refresh"]?.GetValue<string>() is not { } refresh) throw new SourceException("source_not_authorized");
        JsonNode fresh;
        try { fresh = await oauth.Refresh(refresh, ct); }
        catch (SourceException e) when (e.Code is "authorization_revoked")
        {
            await db.Space(actor.Space, async tx =>
            {
                await tx.Exec("DELETE FROM source_credential WHERE connection=@c", ("c", connection));
                await tx.Exec("UPDATE source_connection SET state=CASE WHEN state='active' THEN 'needs_authorization' ELSE state END, " +
                              "last_error='authorization_revoked', last_error_at=now() WHERE id=@c", ("c", connection));
                await tx.Audit(actor.Space, actor.Account, "source.authorization_revoked", $"source:{connection}");
                return 0;
            });
            throw new SourceException("source_not_authorized");
        }
        var token = fresh["access_token"]!.GetValue<string>();
        credential["access"] = token;
        credential["expires"] = DateTimeOffset.UtcNow.AddSeconds(fresh["expires_in"]?.GetValue<int>() ?? 3600);
        var resealed = so.Keys.Seal(actor.Space, connection, credential.ToJsonString());
        await db.Space(actor.Space, tx => tx.Exec("UPDATE source_credential SET sealed=@b, key_id=@k WHERE connection=@c",
            ("b", resealed.Sealed), ("k", resealed.KeyId), ("c", connection)));
        return token;
    }

    static async Task<IResult> ImportFromSource(Actor actor, Db db, FolioOptions options, SourceOptions so, SourceAdapters adapters,
        DriveOAuth oauth, Guid connection, SourceImportRequest body, CancellationToken ct)
    {
        if (body.Request is not { } request || request == Guid.Empty) return Invalid("invalid_request");
        var pre = await db.Space(actor.Space, async tx =>
        {
            var replay = await tx.Row("SELECT result::text, actor FROM source_import WHERE id=@r",
                r => (Result: r.GetString(0), Actor: r.GetGuid(1)), ("r", request));
            var c = await LoadConnection(tx, connection);
            var (_, settings) = await ActiveSettings(tx);
            return (Replay: replay, Connection: c, Max: Uploads.MaxBytes(Parameters.Number(settings["limits.uploadMb"]!)));
        });
        if (pre.Connection is not { } c) return NotFound();
        // The same request always answers with the same operation (idempotent per request).
        if (pre.Replay.Result is not null)
            return pre.Replay.Actor == actor.Account ? Results.Json(JsonNode.Parse(pre.Replay.Result), statusCode: Uploaded) : Conflict("request_conflict");
        if (Connections.CanImport(c.State) is { } blocked) return Conflict(blocked);
        if (!SourceImport.ValidItem(c.Provider, body.Item)) return Invalid("invalid_item");
        var item = body.Item!;

        var staged = Path.Combine(options.Objects, ".incoming", actor.Space.ToString(), $"src-{request}");
        string? moved = null;
        try
        {
            var drive = c.Provider == Providers.Drive;
            var context = new SourceContext(actor.Space, connection, c.SettingsMap, drive ? await AccessToken(db, so, oauth, actor, connection, ct) : null);
            var adapter = adapters.For(c.Provider);
            SourceFile file;
            try { file = await adapter.Describe(context, item, ct); }
            catch (SourceException e) when (drive && e.Code == "source_token_rejected")
            {
                // The access token was refused before it expired (revoked at Google?): refresh once.
                context = context with { AccessToken = await AccessToken(db, so, oauth, actor, connection, ct, force: true) };
                file = await adapter.Describe(context, item, ct);
            }
            if (DriveFiles.Check(file, pre.Max) is { } refused) return await ItemProblem(db, actor, connection, item, refused, pre.Max);
            if (SourceImport.Plan(c.Provider, file, options.Formats) is not { } plan) return Invalid("unsupported_format", new { mimeType = file.MimeType, formats = options.Formats.Order() });
            var fetched = await adapter.Fetch(context, file, plan, staged, pre.Max, ct);
            if (!Uploads.LooksLike(plan.Extension, fetched.Head)) return Invalid("invalid_format");

            var result = await db.Space(actor.Space, tx => CommitImport(tx, actor, options, c, request, file, plan, fetched, staged, path => moved = path));
            if (moved is null && File.Exists(staged)) File.Delete(staged); // reused version or refused: bytes not kept
            return result;
        }
        catch (DocumentInTrashException)
        {
            return InTrash();
        }
        catch (SourceException e)
        {
            if (e.Unavailable)
            {
                await MarkSourceError(db, actor, connection, e.Code);
                return Unavailable(e.Code);
            }
            if (e.Code == "source_token_rejected")
            {
                await MarkSourceError(db, actor, connection, e.Code);
                return Conflict("source_not_authorized");
            }
            if (e.Code is "source_not_authorized" or "provider_not_configured") return Conflict(e.Code);
            return await ItemProblem(db, actor, connection, item, e.Code, pre.Max);
        }
        catch
        {
            if (moved is not null && File.Exists(moved)) File.Delete(moved);
            throw;
        }
        finally
        {
            if (moved is null && File.Exists(staged)) File.Delete(staged);
        }
    }

    /// <summary>An item the source refuses or no longer has: the linked copy shows that the original is not available.</summary>
    static async Task<IResult> ItemProblem(Db db, Actor actor, Guid connection, string item, string code, long max)
    {
        var availability = code switch { "source_item_missing" => "missing", "source_item_unreadable" => "unreadable", _ => null };
        if (availability is not null)
            await db.Space(actor.Space, tx => tx.Exec("UPDATE source_item SET availability=@a WHERE connection=@c AND external_id=@e",
                ("a", availability), ("c", connection), ("e", item)));
        return Invalid(code, code == "too_large" ? new { maxBytes = max } : null);
    }

    static async Task<IResult> CommitImport(Tx tx, Actor actor, FolioOptions options, ConnectionRow c, Guid request, SourceFile file,
        ImportPlan plan, FetchedFile fetched, string staged, Action<string> onMoved)
    {
        // Serializes imports per connection and against disable or disconnect in flight.
        var state = await tx.Row("SELECT state FROM source_connection WHERE id=@c FOR UPDATE", r => r.GetString(0), ("c", c.Id));
        if (state is null) return NotFound();
        if (Connections.CanImport(state) is { } blocked) return Conflict(blocked);
        var replay = await tx.Row("SELECT result::text, actor FROM source_import WHERE id=@r", r => (Result: r.GetString(0), Actor: r.GetGuid(1)), ("r", request));
        if (replay.Result is not null)
            return replay.Actor == actor.Account ? Results.Json(JsonNode.Parse(replay.Result), statusCode: Uploaded) : Conflict("request_conflict");

        var linked = await tx.Row("SELECT doc FROM source_item WHERE connection=@c AND external_id=@e", r => r.GetGuid(0), ("c", c.Id), ("e", file.Id));
        Guid? target = linked == Guid.Empty ? null : linked;
        var registered = await RegisterVersion(tx, actor, target, Uploads.Title(plan.Filename, null), plan.Filename, plan.StoredMime,
            fetched.Size, fetched.Sha256, staged, options, onMoved, null, SourceImport.JobPermissions);
        if (registered is null) return NotFound();
        var (doc, version, label, job, outcome) = registered;
        if (target is null)
            await tx.Exec("INSERT INTO source_item(space,connection,external_id,doc,name,link,last_imported_at,last_revision) VALUES (@s,@c,@e,@d,@n,@l,now(),@r)",
                ("s", actor.Space), ("c", c.Id), ("e", file.Id), ("d", doc), ("n", file.Name), ("l", file.Link), ("r", file.Revision));
        else
            await tx.Exec("UPDATE source_item SET name=@n, link=@l, last_imported_at=now(), last_revision=@r, availability='available' " +
                          "WHERE connection=@c AND external_id=@e",
                ("n", file.Name), ("l", file.Link), ("r", file.Revision), ("c", c.Id), ("e", file.Id));

        var sameContentAs = await tx.Rows(
            "SELECT DISTINCT v.doc FROM document_version v WHERE v.sha256=@h AND v.doc<>@d AND v.state<>'rejected'",
            r => r.GetGuid(0), ("h", fetched.Sha256), ("d", doc));
        var provenance = new JsonObject
        {
            ["provider"] = c.Provider, ["connection"] = c.Id.ToString(), ["alias"] = c.Alias, ["account"] = c.Account, ["item"] = file.Id,
            ["name"] = file.Name, ["link"] = file.Link, ["sourceMime"] = file.MimeType, ["storedMime"] = plan.StoredMime,
            ["exported"] = plan.Export, ["revision"] = file.Revision, ["modifiedAt"] = file.ModifiedAt?.ToString("O"),
            ["sha256"] = fetched.Sha256, ["size"] = fetched.Size,
        };
        var reply = new JsonObject
        {
            ["request"] = request.ToString(), ["document"] = doc.ToString(), ["version"] = version.ToString(), ["label"] = label,
            ["job"] = job?.ToString(), ["reused"] = outcome == UploadOutcome.ReuseVersion, ["outcome"] = SourceImport.OutcomeName(outcome),
            ["status"] = job is null ? null : $"/api/app/spaces/{actor.Space}/jobs/{job}",
            ["sameContentAs"] = new JsonArray([.. sameContentAs.Select(d => (JsonNode)d.ToString())]),
            ["provenance"] = provenance,
        };
        await tx.Exec(
            "INSERT INTO source_import(space,id,connection,external_id,doc,version,outcome,provider,name,link,source_mime,stored_mime,exported,revision," +
            "modified_at,sha256,size,actor,result) VALUES (@s,@i,@c,@e,@d,@v,@o,@p,@n,@l,@sm,@tm,@x,@r,@m,@h,@z,@a,@res::jsonb)",
            ("s", actor.Space), ("i", request), ("c", c.Id), ("e", file.Id), ("d", doc), ("v", version), ("o", SourceImport.OutcomeName(outcome)),
            ("p", c.Provider), ("n", file.Name), ("l", file.Link), ("sm", file.MimeType), ("tm", plan.StoredMime), ("x", plan.Export),
            ("r", file.Revision), ("m", file.ModifiedAt), ("h", fetched.Sha256), ("z", fetched.Size), ("a", actor.Account), ("res", reply.ToJsonString()));
        await tx.Exec("UPDATE source_connection SET last_used_at=now(), last_error=NULL, last_error_at=NULL WHERE id=@c", ("c", c.Id));
        await tx.Audit(actor.Space, actor.Account, outcome switch
        {
            UploadOutcome.NewDocument => "source.imported",
            UploadOutcome.NewVersion => "source.reimported",
            _ => "source.reused",
        }, $"document:{doc}", new { connection = c.Id, version, label, job, provenance });
        return Results.Json(reply, statusCode: Uploaded);
    }

    /// <summary>Global callback of the Drive consent. Only the person who started it, still allowed to manage sources, completes it.</summary>
    public static void MapDriveCallback(RouteGroupBuilder api) =>
        api.MapGet("/sources/drive/callback", async (HttpContext http, Db db, FolioOptions options, SourceOptions so, DriveOAuth oauth,
            string? code, string? state, string? error, CancellationToken ct) =>
        {
            var me = Principal.From(http.User);
            if (state is not { Length: > 0 and < 200 }) return Results.Redirect("/fuentes?error=authorization_failed");
            var pending = await db.Global(async tx =>
            {
                var row = await tx.Row(
                    "SELECT a.space, a.connection, a.account, a.verifier, a.expires_at, a.used_at, m.role FROM source_authorization a " +
                    "LEFT JOIN membership m ON m.space=a.space AND m.account=a.account WHERE a.state_sha256=@h FOR UPDATE OF a",
                    r => (Space: r.GetGuid(0), Connection: r.GetGuid(1), Account: r.GetGuid(2), Verifier: r.GetString(3),
                          Expires: r.Time(4), Used: r.TimeOrNull(5), Role: r.StringOrNull(6)),
                    ("h", Tokens.Hash(state)));
                if (row.Verifier is not null)
                    await tx.Exec("UPDATE source_authorization SET used_at=now() WHERE state_sha256=@h", ("h", Tokens.Hash(state)));
                return row;
            });
            if (pending.Verifier is null || pending.Used is not null || pending.Expires <= DateTimeOffset.UtcNow || pending.Account != me.Account)
                return Results.Redirect("/fuentes?error=authorization_failed");
            if (Access.Authorize(pending.Role, Permission.SourcesManage) != Decision.Allowed)
                return Results.Redirect("/fuentes?error=forbidden");
            var actor = new Actor(me.Account, pending.Space, pending.Role!);
            if (error is not null || code is not { Length: > 0 })
            {
                await MarkSourceError(db, actor, pending.Connection, "authorization_denied");
                return Results.Redirect($"/fuentes?error=authorization_denied&fuente={pending.Connection}");
            }
            try
            {
                var tokens = await oauth.Exchange(code, pending.Verifier, DriveCallback(options), ct);
                var scopes = tokens["scope"]?.GetValue<string>() ?? "";
                if (!scopes.Split(' ').Contains(DriveFiles.Scope))
                {
                    await MarkSourceError(db, actor, pending.Connection, "scope_missing");
                    return Results.Redirect($"/fuentes?error=scope_missing&fuente={pending.Connection}");
                }
                var access = tokens["access_token"]!.GetValue<string>();
                var email = await oauth.Email(access, ct);
                var credential = new JsonObject
                {
                    ["access"] = access, ["refresh"] = tokens["refresh_token"]?.GetValue<string>(),
                    ["expires"] = DateTimeOffset.UtcNow.AddSeconds(tokens["expires_in"]?.GetValue<int>() ?? 3600),
                };
                var (sealedBytes, keyId) = so.Keys!.Seal(pending.Space, pending.Connection, credential.ToJsonString());
                await db.Space(pending.Space, async tx =>
                {
                    var before = await tx.Row("SELECT account_email, state FROM source_connection WHERE id=@c FOR UPDATE",
                        r => (Account: r.StringOrNull(0), State: r.GetString(1)), ("c", pending.Connection));
                    await tx.Exec("INSERT INTO source_credential(space,connection,sealed,key_id,scopes,created_by) VALUES (@s,@c,@b,@k,@sc,@a) " +
                                  "ON CONFLICT (space,connection) DO UPDATE SET sealed=@b, key_id=@k, scopes=@sc, created_by=@a, created_at=now()",
                        ("s", pending.Space), ("c", pending.Connection), ("b", sealedBytes), ("k", keyId), ("sc", scopes), ("a", me.Account));
                    // A disabled connection stays disabled; otherwise it becomes usable.
                    await tx.Exec("UPDATE source_connection SET account_email=@e, authorized_by=@a, authorized_at=now(), last_error=NULL, last_error_at=NULL, " +
                                  "state=CASE WHEN state='disabled' THEN 'disabled' ELSE 'active' END WHERE id=@c",
                        ("e", email), ("a", me.Account), ("c", pending.Connection));
                    await tx.Audit(pending.Space, me.Account, "source.authorized", $"source:{pending.Connection}",
                        new { account = email, previousAccount = before.Account, scopes, refreshToken = credential["refresh"] is not null });
                    return 0;
                });
                return Results.Redirect($"/fuentes?autorizada={pending.Connection}");
            }
            catch (SourceException e)
            {
                await MarkSourceError(db, actor, pending.Connection, e.Code);
                return Results.Redirect($"/fuentes?error={e.Code}&fuente={pending.Connection}");
            }
        }).RequireAuthorization();
}

record ConnectionRequest(string? Provider, string? Alias, string? Root);
record ConnectionPatch(string? Alias, bool? Enabled);
record AuthorizeRequest(string? Account);
record SourceImportRequest(Guid? Request, string? Item);
