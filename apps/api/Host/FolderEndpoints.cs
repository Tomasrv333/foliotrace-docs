using FolioTrace.Core;

/// <summary>
/// U1: the Carpetas view (folder tree with counts and moving documents) and the Actividad view
/// (ingestion jobs of the space with state, errors and retry). Same rules as every space route:
/// one declared permission, RLS transaction for the space and the space named again in the SQL.
/// </summary>
static partial class SpaceEndpoints
{
    static readonly string[] JobStates = ["pending", "processing", "done", "error", "revoked"];

    // A document is listed while it has a version that was not rejected and is not in the trash (same rule as the library).
    const string Listed = "d.deleted_at IS NULL AND EXISTS (SELECT 1 FROM document_version x WHERE x.space=d.space AND x.doc=d.id AND x.state<>'rejected')";

    static void MapFolders(RouteGroupBuilder s)
    {
        s.MapGet("/folders", (HttpContext http, Db db) => db.Space(http.Actor().Space, async tx =>
        {
            var space = http.Actor().Space;
            var entries = await tx.Rows(
                "SELECT key, label, parent, active, sort FROM catalog_entry WHERE space=@s AND catalog='folders' ORDER BY sort, label, key",
                r => (Key: r.GetString(0), Label: r.GetString(1), Parent: r.StringOrNull(2), Active: r.GetBoolean(3), Sort: r.GetInt32(4)),
                ("s", space));
            var counts = (await tx.Rows(
                $"SELECT coalesce(d.folder,''), count(*)::int FROM document d WHERE d.space=@s AND {Listed} GROUP BY d.folder",
                r => (Folder: r.GetString(0), Count: r.GetInt32(1)), ("s", space))).ToDictionary(c => c.Folder, c => c.Count);
            var tree = entries.ToDictionary(e => e.Key, e => e.Parent);
            return Results.Ok(new
            {
                all = counts.Values.Sum(),
                unfiled = counts.GetValueOrDefault(""),
                maxDepth = Folders.MaxDepth,
                folders = entries.Select(e => new
                {
                    e.Key, e.Label, e.Parent, e.Active, e.Sort,
                    documents = counts.GetValueOrDefault(e.Key),
                    total = Folders.Subtree(e.Key, tree).Sum(k => counts.GetValueOrDefault(k)),
                }),
            });
        })).Require(Permission.DocumentsRead);

        // Moves one or more documents to an active folder, or out of every folder (folder null).
        // All or nothing: an unknown document fails the whole request without moving the others.
        s.MapPost("/documents/move", (HttpContext http, Db db, MoveRequest body) =>
        {
            var actor = http.Actor();
            var ids = (body.Documents ?? []).Distinct().ToArray();
            if (ids.Length is 0 or > Folders.MaxMove) return Task.FromResult(Invalid("invalid_documents"));
            return db.Space(actor.Space, async tx =>
            {
                string? label = null;
                if (body.Folder is not null)
                {
                    label = await tx.Row("SELECT label FROM catalog_entry WHERE space=@s AND catalog='folders' AND key=@k AND active",
                        r => r.GetString(0), ("s", actor.Space), ("k", body.Folder));
                    if (label is null) return Invalid("unknown_folder");
                }
                var current = await tx.Rows(
                    $"SELECT d.id, d.folder FROM document d WHERE d.space=@s AND d.id = ANY(@ids) AND {Listed} ORDER BY d.id FOR UPDATE OF d",
                    r => (Id: r.GetGuid(0), Folder: r.StringOrNull(1)), ("s", actor.Space), ("ids", ids));
                if (current.Count != ids.Length) return NotFound();
                var changed = current.Where(c => c.Folder != body.Folder).ToList();
                foreach (var doc in changed)
                {
                    await tx.Exec("UPDATE document SET folder=@f WHERE space=@s AND id=@d", ("f", body.Folder), ("s", actor.Space), ("d", doc.Id));
                    await tx.Audit(actor.Space, actor.Account, "document.moved", $"document:{doc.Id}",
                        new { from = doc.Folder ?? "", to = body.Folder ?? "", by = "person" });
                }
                return Results.Ok(new { folder = body.Folder, label, moved = changed.Count, unchanged = current.Count - changed.Count });
            });
        }).Require(Permission.DocumentsMove);
    }

    /// <summary>Every folder of the space (RLS) as key → parent.</summary>
    static async Task<Dictionary<string, string?>> FolderTree(Tx tx) =>
        (await tx.Rows("SELECT key, parent FROM catalog_entry WHERE catalog='folders'",
            r => (Key: r.GetString(0), Parent: r.StringOrNull(1)))).ToDictionary(e => e.Key, e => e.Parent);

    /// <summary>Folder keys the library filter matches: none (no filter), the folder, or its subtree.</summary>
    static async Task<string[]?> FolderFilter(Tx tx, string? folder, bool? deep)
    {
        if (folder is null || folder == Folders.Unfiled) return null;
        var tree = await FolderTree(tx);
        return !tree.ContainsKey(folder) ? [] : deep == true ? [.. Folders.Subtree(folder, tree)] : [folder];
    }

    static void MapActivity(RouteGroupBuilder s)
    {
        // Newest first, keyset pagination with `before` (the last job of the previous page).
        s.MapGet("/jobs", (HttpContext http, Db db, string? state, int? limit, Guid? before) =>
        {
            if (state is not null && !JobStates.Contains(state)) return Task.FromResult(Invalid("invalid_state"));
            var space = http.Actor().Space;
            var take = Math.Clamp(limit ?? 50, 1, 200);
            return db.Space(space, async tx =>
            {
                var counts = (await tx.Rows("SELECT j.state, count(*)::int FROM ingestion_job j JOIN document d ON d.space=j.space AND d.id=j.doc " +
                    "WHERE j.space=@s AND d.deleted_at IS NULL GROUP BY j.state",
                    r => (State: r.GetString(0), Count: r.GetInt32(1)), ("s", space))).ToDictionary(c => c.State, c => c.Count);
                var jobs = await tx.Rows(
                    "SELECT j.id, j.state, j.attempts, j.max_attempts, j.last_error, j.created_at, j.updated_at, j.finished_at, j.run_after, " +
                    "a.email, d.id, d.title, v.id, v.label, v.filename, v.format, v.state, (d.active_version = v.id), sc.alias, sc.provider " +
                    "FROM ingestion_job j JOIN document d ON d.space=j.space AND d.id=j.doc " +
                    "JOIN document_version v ON v.space=j.space AND v.doc=j.doc AND v.id=j.version " +
                    "LEFT JOIN account a ON a.id=j.requested_by " + OriginJoin +
                    "WHERE j.space=@s AND d.deleted_at IS NULL AND (@st::text IS NULL OR j.state=@st::text) " +
                    "AND (@b::uuid IS NULL OR (j.created_at, j.id) < (SELECT created_at, id FROM ingestion_job WHERE space=@s AND id=@b::uuid)) " +
                    "ORDER BY j.created_at DESC, j.id DESC LIMIT @l",
                    r => new
                    {
                        id = r.GetGuid(0), state = r.GetString(1), attempts = r.GetInt32(2), maxAttempts = r.GetInt32(3),
                        error = r.StringOrNull(4), createdAt = r.Time(5), updatedAt = r.Time(6), finishedAt = r.TimeOrNull(7),
                        runAfter = r.Time(8), requestedBy = r.StringOrNull(9), canRetry = Import.CanRetry(r.GetString(1)),
                        document = new { id = r.GetGuid(10), title = r.GetString(11) },
                        version = new
                        {
                            id = r.GetGuid(12), label = r.StringOrNull(13), filename = r.StringOrNull(14), format = r.GetString(15),
                            state = r.GetString(16), active = !r.IsDBNull(17) && r.GetBoolean(17),
                        },
                        source = r.StringOrNull(18) ?? "Biblioteca propia", provider = r.StringOrNull(19),
                    },
                    ("s", space), ("st", state), ("b", before), ("l", take + 1));
                return Results.Ok(new
                {
                    counts = JobStates.ToDictionary(k => k, k => counts.GetValueOrDefault(k)),
                    jobs = jobs.Take(take),
                    next = jobs.Count > take ? jobs[take - 1].id : (Guid?)null,
                });
            });
        }).Require(Permission.DocumentsRead);
    }
}

record MoveRequest(Guid[]? Documents, string? Folder);
