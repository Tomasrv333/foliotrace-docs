using System.Security.Cryptography;
using System.Text.Json;
using System.Text.Json.Nodes;
using FolioTrace.Core;
using Microsoft.AspNetCore.Http.Features;

/// <summary>
/// H2.1 own library: upload session, bytes into a private quarantine, idempotent completion that
/// registers the pending version and its ingestion job (the outbox) in one transaction, job status
/// and retry. The worker publishes the version only after re-checking the requester's permission.
/// </summary>
static partial class SpaceEndpoints
{
    const int Uploaded = 202;

    static string Incoming(FolioOptions options, Guid space, Guid upload) =>
        Path.Combine(options.Objects, ".incoming", space.ToString(), upload.ToString());

    static void MapUploads(RouteGroupBuilder s)
    {
        s.MapPost("/uploads", (HttpContext http, Db db, FolioOptions options, IClock clock, UploadRequest body) =>
        {
            var actor = http.Actor();
            return db.Space(actor.Space, async tx =>
            {
                var (_, settings) = await ActiveSettings(tx);
                var max = Uploads.MaxBytes(Parameters.Number(settings["limits.uploadMb"]!));
                if (Uploads.Validate(body.Filename, body.Size, body.ContentType, max, options.Formats) is { } error)
                    return Invalid(error, new { maxBytes = max, formats = options.Formats.Order() });
                if (body.Document is { } doc)
                {
                    var trashed = await tx.Row("SELECT deleted_at IS NOT NULL FROM document WHERE id=@d", r => (bool?)r.GetBoolean(0), ("d", doc));
                    if (trashed is null) return NotFound();
                    if (trashed == true) return InTrash();
                }
                // A document imported from a source gets new revisions by re-importing from that source.
                if (body.Document is { } linked &&
                    await tx.Row("SELECT 1 FROM source_item WHERE doc=@d", r => r.GetInt32(0), ("d", linked)) == 1)
                    return Conflict("document_from_source");
                var id = Guid.NewGuid();
                var expires = clock.UtcNow + Uploads.Lifetime;
                var title = Uploads.Title(body.Filename!, body.Title);
                var format = Uploads.Known[Uploads.Extension(body.Filename!.Trim())];
                await tx.Exec(
                    "INSERT INTO upload_session(space,id,created_by,doc,title,filename,content_type,format,declared_size,max_size,expires_at) " +
                    "VALUES (@s,@i,@a,@d,@t,@f,@c,@k,@z,@m,@x)",
                    ("s", actor.Space), ("i", id), ("a", actor.Account), ("d", body.Document), ("t", title),
                    ("f", body.Filename!.Trim()), ("c", format.ContentType), ("k", format.Kind), ("z", body.Size!.Value), ("m", max), ("x", expires));
                var path = $"/api/app/spaces/{actor.Space}/uploads/{id}";
                return Results.Json(new
                {
                    upload = id, method = "PUT", url = path + "/content", headers = new { contentType = format.ContentType }, format = format.Kind,
                    complete = path + "/complete", maxBytes = max, expiresAt = expires,
                }, statusCode: 201);
            });
        }).Require(Permission.DocumentsWrite);

        // Bytes go to a quarantine folder outside the served objects. Only the session's creator
        // may write, the size is enforced while streaming and the signature is checked on the bytes.
        s.MapPut("/uploads/{upload:guid}/content", async (HttpContext http, Db db, FolioOptions options, IClock clock, Guid upload) =>
        {
            var actor = http.Actor();
            var session = await db.Space(actor.Space, tx => tx.Row(
                "SELECT state, declared_size, expires_at, filename FROM upload_session WHERE id=@u AND created_by=@a",
                r => (State: r.GetString(0), Size: r.GetInt64(1), Expires: r.Time(2), Filename: r.GetString(3)), ("u", upload), ("a", actor.Account)));
            if (session.State is null) return NotFound();
            if (session.State != "open") return Conflict("upload_closed");
            if (session.Expires <= clock.UtcNow) return Results.Json(new { error = "upload_expired" }, statusCode: 410);
            if (http.Features.Get<IHttpMaxRequestBodySizeFeature>() is { IsReadOnly: false } limit)
                limit.MaxRequestBodySize = session.Size + 1;

            var target = Incoming(options, actor.Space, upload);
            Directory.CreateDirectory(Path.GetDirectoryName(target)!);
            var part = $"{target}.{Guid.NewGuid():N}.part";
            long received = 0;
            var head = new byte[1024];
            var headLength = 0;
            string sha;
            try
            {
                using var hash = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
                await using (var file = new FileStream(part, FileMode.CreateNew, FileAccess.Write, FileShare.None, 81920, true))
                {
                    var buffer = new byte[81920];
                    int read;
                    while ((read = await http.Request.Body.ReadAsync(buffer)) > 0)
                    {
                        received += read;
                        if (received > session.Size) return Results.Json(new { error = "too_large" }, statusCode: 413);
                        if (headLength < head.Length)
                        {
                            var n = Math.Min(read, head.Length - headLength);
                            Array.Copy(buffer, 0, head, headLength, n);
                            headLength += n;
                        }
                        hash.AppendData(buffer, 0, read);
                        await file.WriteAsync(buffer.AsMemory(0, read));
                    }
                }
                if (received != session.Size) return Invalid("size_mismatch", new { declared = session.Size, received });
                if (!Uploads.LooksLike(Uploads.Extension(session.Filename), head.AsSpan(0, headLength))) return Invalid("invalid_format");
                sha = Convert.ToHexStringLower(hash.GetHashAndReset());
                File.Move(part, target, overwrite: true);
            }
            catch (BadHttpRequestException e) when (e.StatusCode == 413)
            {
                return Results.Json(new { error = "too_large" }, statusCode: 413);
            }
            finally
            {
                if (File.Exists(part)) File.Delete(part);
            }
            await db.Space(actor.Space, tx => tx.Exec(
                "UPDATE upload_session SET received_size=@z, sha256=@h WHERE id=@u AND state='open'",
                ("z", received), ("h", sha), ("u", upload)));
            return Results.Ok(new { upload, received, sha256 = sha });
        }).Require(Permission.DocumentsWrite);

        s.MapPost("/uploads/{upload:guid}/complete", (HttpContext http, Db db, FolioOptions options, IClock clock, Guid upload) =>
            CompleteUpload(db, http.Actor(), upload, options, clock)).Require(Permission.DocumentsWrite);

        s.MapGet("/jobs/{job:guid}", (HttpContext http, Db db, Guid job) => db.Space(http.Actor().Space, async tx =>
        {
            var row = await JobRow(tx, job);
            return row is null ? NotFound() : Results.Ok(row);
        })).Require(Permission.DocumentsRead);

        s.MapPost("/jobs/{job:guid}/retry", (HttpContext http, Db db, Guid job) =>
        {
            var actor = http.Actor();
            return db.Space(actor.Space, async tx =>
            {
                var row = await tx.Row("SELECT state, doc, version FROM ingestion_job WHERE id=@j FOR UPDATE",
                    r => (State: r.GetString(0), Doc: r.GetGuid(1), Version: r.GetGuid(2)), ("j", job));
                if (row.State is null) return NotFound();
                if (!Import.CanRetry(row.State)) return Conflict("not_retryable");
                if (await tx.Row("SELECT 1 FROM document WHERE id=@d AND deleted_at IS NOT NULL", r => r.GetInt32(0), ("d", row.Doc)) == 1)
                    return InTrash();
                // The person who retries becomes the requester whose permission the worker re-checks.
                await tx.Exec("UPDATE ingestion_job SET state='pending', attempts=0, run_after=now(), lease_until=NULL, leased_by=NULL, " +
                              "last_error=NULL, finished_at=NULL, requested_by=@a, updated_at=now() WHERE id=@j", ("a", actor.Account), ("j", job));
                await tx.Exec("UPDATE document_version SET state='pending' WHERE doc=@d AND id=@v", ("d", row.Doc), ("v", row.Version));
                await tx.Audit(actor.Space, actor.Account, "ingestion.retried", $"job:{job}", new { document = row.Doc, version = row.Version });
                return Results.Json(await JobRow(tx, job), statusCode: Uploaded);
            });
        }).Require(Permission.DocumentsWrite);

        s.MapGet("/documents/{document:guid}/versions", (HttpContext http, Db db, Guid document) => db.Space(http.Actor().Space, async tx =>
        {
            var active = await tx.Row("SELECT coalesce(active_version::text,'') FROM document WHERE id=@d AND deleted_at IS NULL", r => r.GetString(0), ("d", document));
            if (active is null) return NotFound();
            return Results.Ok(await tx.Rows(
                "SELECT v.id, v.label, v.state, v.sha256, v.size, v.filename, v.created_at, a.email, j.id, j.state, j.last_error, v.format, v.pages, " +
                "(SELECT (i.result->'provenance')::text FROM source_import i WHERE i.space=v.space AND i.doc=v.doc AND i.version=v.id ORDER BY i.created_at LIMIT 1) " +
                "FROM document_version v LEFT JOIN account a ON a.id=v.created_by " +
                "LEFT JOIN LATERAL (SELECT id, state, last_error FROM ingestion_job x WHERE x.space=v.space AND x.doc=v.doc AND x.version=v.id " +
                "ORDER BY x.created_at DESC LIMIT 1) j ON true WHERE v.doc=@d ORDER BY v.created_at DESC, v.id",
                r => new
                {
                    id = r.GetGuid(0), label = r.StringOrNull(1), state = r.GetString(2), sha256 = r.GetString(3),
                    size = r.IsDBNull(4) ? (long?)null : r.GetInt64(4), filename = r.StringOrNull(5), createdAt = r.Time(6),
                    createdBy = r.StringOrNull(7), active = r.GetGuid(0).ToString() == active,
                    job = r.GuidOrNull(8), jobState = r.StringOrNull(9), error = r.StringOrNull(10),
                    format = r.GetString(11), pages = r.IsDBNull(12) ? (int?)null : r.GetInt32(12),
                    provenance = r.StringOrNull(13) is { } p ? JsonNode.Parse(p) : null,
                },
                ("d", document)));
        })).Require(Permission.DocumentsRead);
    }

    /// <summary>Completes an upload (also from the chat, H4) and compensates the object move on failure.</summary>
    internal static async Task<IResult> CompleteUpload(Db db, Actor actor, Guid upload, FolioOptions options, IClock clock)
    {
        var staged = Incoming(options, actor.Space, upload);
        string? moved = null;
        IResult result;
        try
        {
            result = await db.Space(actor.Space, tx => Complete(tx, actor, upload, staged, options, clock, path => moved = path));
        }
        catch (DocumentInTrashException)
        {
            return InTrash(); // raised before any object moved; the transaction rolled back
        }
        catch
        {
            // Compensation: the transaction did not commit, so the object goes back to quarantine.
            if (moved is not null && File.Exists(moved)) File.Move(moved, staged, overwrite: true);
            throw;
        }
        if (moved is null && File.Exists(staged) && result is IStatusCodeHttpResult { StatusCode: Uploaded })
            File.Delete(staged); // reused version: the duplicate bytes are not kept
        return result;
    }

    static async Task<IResult> Complete(Tx tx, Actor actor, Guid upload, string staged, FolioOptions options, IClock clock, Action<string> onMoved)
    {
        var u = await tx.Row(
            "SELECT state, doc, title, filename, content_type, declared_size, sha256, expires_at, result::text FROM upload_session " +
            "WHERE id=@u AND created_by=@a FOR UPDATE",
            r => new
            {
                State = r.GetString(0), Doc = r.GuidOrNull(1), Title = r.GetString(2), Filename = r.GetString(3),
                ContentType = r.GetString(4), Size = r.GetInt64(5), Sha = r.StringOrNull(6), Expires = r.Time(7), Result = r.StringOrNull(8),
            },
            ("u", upload), ("a", actor.Account));
        if (u is null) return NotFound();
        // The same upload id always answers with the same operation.
        if (u.State == "completed") return Results.Json(JsonNode.Parse(u.Result!), statusCode: Uploaded);
        if (u.State != "open" || u.Expires <= clock.UtcNow) return Results.Json(new { error = "upload_expired" }, statusCode: 410);
        if (u.Sha is null || !File.Exists(staged)) return Conflict("upload_empty");
        await using (var file = File.OpenRead(staged))
        {
            var head = new byte[1024];
            var n = await file.ReadAtLeastAsync(head, head.Length, throwOnEndOfStream: false);
            file.Position = 0;
            if (file.Length != u.Size || !Uploads.LooksLike(Uploads.Extension(u.Filename), head.AsSpan(0, n))
                || Convert.ToHexStringLower(await SHA256.HashDataAsync(file)) != u.Sha)
                return Conflict("upload_changed");
        }

        var registered = await RegisterVersion(tx, actor, u.Doc, u.Title, u.Filename, u.ContentType, u.Size, u.Sha, staged, options, onMoved,
            upload, [Permission.DocumentsWrite]);
        if (registered is null) return NotFound();
        var (doc, version, label, job, outcome) = registered;

        var sameContentAs = await tx.Rows(
            "SELECT DISTINCT v.doc FROM document_version v WHERE v.sha256=@h AND v.doc<>@d AND v.state<>'rejected'",
            r => r.GetGuid(0), ("h", u.Sha), ("d", doc));
        var reply = new JsonObject
        {
            ["upload"] = upload.ToString(), ["document"] = doc.ToString(), ["version"] = version.ToString(), ["label"] = label,
            ["job"] = job?.ToString(), ["reused"] = outcome == UploadOutcome.ReuseVersion,
            ["status"] = job is null ? null : $"/api/app/spaces/{actor.Space}/jobs/{job}",
            ["sameContentAs"] = new JsonArray([.. sameContentAs.Select(d => (JsonNode)d.ToString())]),
        };
        await tx.Exec("UPDATE upload_session SET state='completed', completed_at=now(), result=@r::jsonb WHERE id=@u",
            ("r", reply.ToJsonString()), ("u", upload));
        await tx.Audit(actor.Space, actor.Account, outcome switch
        {
            UploadOutcome.NewDocument => "document.uploaded",
            UploadOutcome.NewVersion => "version.uploaded",
            _ => "version.reused",
        }, $"document:{doc}", new { version, label, sha256 = u.Sha, size = u.Size, job });
        return Results.Json(reply, statusCode: Uploaded);
    }

    /// <summary>
    /// Shared by uploads and source imports: decides the outcome for a target document, and for a new
    /// version inserts it with its ingestion job (the outbox) and moves the staged bytes into the
    /// private objects. Returns null when the target document is not in the space.
    /// </summary>
    internal static async Task<Registered?> RegisterVersion(Tx tx, Actor actor, Guid? target, string title, string filename,
        string contentType, long size, string sha, string staged, FolioOptions options, Action<string> onMoved, Guid? upload,
        string[] jobPermissions)
    {
        Guid doc;
        Guid version;
        Guid? job = null;
        string label;
        var outcome = Import.Decide(target, false);
        if (target is { } existing)
        {
            // Serializes concurrent imports into one document so equal bytes cannot race into two versions.
            var trashed = await tx.Row("SELECT deleted_at IS NOT NULL FROM document WHERE id=@d FOR UPDATE", r => (bool?)r.GetBoolean(0), ("d", existing));
            if (trashed is null) return null;
            // A document in the trash gets no revisions (upload or re-import) until it is restored.
            if (trashed == true) throw new DocumentInTrashException();
            var same = await tx.Row(
                "SELECT v.id, v.label, (SELECT id FROM ingestion_job j WHERE j.space=v.space AND j.doc=v.doc AND j.version=v.id ORDER BY created_at DESC LIMIT 1) " +
                "FROM document_version v WHERE v.doc=@d AND v.sha256=@h AND v.state<>'rejected'",
                r => (Id: r.GetGuid(0), Label: r.StringOrNull(1) ?? "", Job: r.GuidOrNull(2)), ("d", existing), ("h", sha));
            outcome = Import.Decide(existing, same.Id != Guid.Empty);
            doc = existing;
            (version, label, job) = outcome == UploadOutcome.ReuseVersion ? (same.Id, same.Label, same.Job) : (Guid.NewGuid(), "", null);
        }
        else
        {
            doc = Guid.NewGuid();
            version = Guid.NewGuid();
            label = "";
            await tx.Exec("INSERT INTO document(space,id,title,created_by) VALUES (@s,@d,@t,@a)",
                ("s", actor.Space), ("d", doc), ("t", title), ("a", actor.Account));
        }

        if (outcome != UploadOutcome.ReuseVersion)
        {
            var count = await tx.Row("SELECT count(*)::int FROM document_version WHERE doc=@d", r => r.GetInt32(0), ("d", doc));
            label = Uploads.Label(count);
            var extension = Uploads.Extension(filename);
            var key = Uploads.ObjectKey(actor.Space, doc, version, extension);
            await tx.Exec(
                "INSERT INTO document_version(space,doc,id,sha256,object_key,provider,label,state,created_by,filename,content_type,size,upload,format) " +
                "VALUES (@s,@d,@v,@h,@k,'local-volume',@l,'pending',@a,@f,@c,@z,@u,@m)",
                ("s", actor.Space), ("d", doc), ("v", version), ("h", sha), ("k", key), ("l", label), ("a", actor.Account),
                ("f", filename), ("c", contentType), ("z", size), ("u", upload), ("m", Uploads.Known[extension].Kind));
            job = Guid.NewGuid();
            await tx.Exec("INSERT INTO ingestion_job(space,id,doc,version,requested_by,permissions) VALUES (@s,@j,@d,@v,@a,@p)",
                ("s", actor.Space), ("j", job), ("d", doc), ("v", version), ("a", actor.Account), ("p", jobPermissions));
            // The object leaves quarantine only inside this transaction; the caller moves it back if commit fails.
            var final = Path.Combine(options.Objects, key);
            Directory.CreateDirectory(Path.GetDirectoryName(final)!);
            File.Move(staged, final);
            onMoved(final);
        }
        return new Registered(doc, version, label, job, outcome);
    }

    static Task<object?> JobRow(Tx tx, Guid job) => tx.Row<object?>(
        "SELECT j.id, j.doc, j.version, j.state, j.attempts, j.max_attempts, j.last_error, j.created_at, j.updated_at, j.finished_at, " +
        "v.label, v.state FROM ingestion_job j JOIN document_version v ON v.space=j.space AND v.doc=j.doc AND v.id=j.version WHERE j.id=@j",
        r => new
        {
            id = r.GetGuid(0), document = r.GetGuid(1), version = r.GetGuid(2), state = r.GetString(3), attempts = r.GetInt32(4),
            maxAttempts = r.GetInt32(5), error = r.StringOrNull(6), createdAt = r.Time(7), updatedAt = r.Time(8),
            finishedAt = r.TimeOrNull(9), label = r.StringOrNull(10), versionState = r.GetString(11),
        },
        ("j", job));
}

sealed record Registered(Guid Doc, Guid Version, string Label, Guid? Job, UploadOutcome Outcome);

record UploadRequest(string? Filename, long? Size, string? ContentType, Guid? Document, string? Title);

/// <summary>Writes Core's role templates where the worker can read them (re-authorization before publishing).</summary>
static class RolePermissions
{
    public static Task Sync(Db db) => db.Global(async tx =>
    {
        await tx.Exec("LOCK TABLE role_permission IN EXCLUSIVE MODE");
        await tx.Exec("DELETE FROM role_permission");
        foreach (var role in Roles.All)
            foreach (var permission in Roles.PermissionsOf(role))
                await tx.Exec("INSERT INTO role_permission(role,permission) VALUES (@r,@p)", ("r", role), ("p", permission));
        return 0;
    });
}

/// <summary>Raised by RegisterVersion before touching objects when the target document is in the trash.</summary>
sealed class DocumentInTrashException() : Exception("document_in_trash");
