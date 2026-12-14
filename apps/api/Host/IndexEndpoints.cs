using System.Text.Json.Nodes;
using FolioTrace.Core;

/// <summary>
/// R1: reindexing without re-importing. The API only reads the index state and queues,
/// activates or cancels runs; the worker embeds the stored fragment text with the target model
/// and performs the switch in one transaction per space (workers/ingestion/folio/reindex.py).
/// A model can be chosen only if this API can embed questions with it, so a space never ends
/// up on an index it cannot query.
/// </summary>
static partial class SpaceEndpoints
{
    const string RunColumns = "r.id, r.model, r.from_model, r.purpose, r.state, r.activate, r.total, r.done, r.last_error, " +
                              "r.created_at, r.ready_at, r.activated_at, r.finished_at, a.email";

    static object RunRow(Npgsql.NpgsqlDataReader r) => new
    {
        id = r.GetGuid(0), model = r.GetString(1), fromModel = r.StringOrNull(2), purpose = r.GetString(3), state = r.GetString(4),
        activate = r.GetBoolean(5), total = r.GetInt32(6), done = r.GetInt32(7), error = r.StringOrNull(8), createdAt = r.Time(9),
        readyAt = r.TimeOrNull(10), activatedAt = r.TimeOrNull(11), finishedAt = r.TimeOrNull(12), requestedBy = r.StringOrNull(13),
    };

    static void MapIndex(RouteGroupBuilder s)
    {
        s.MapGet("/index", (HttpContext http, Db db, EmbedderSet embedders) => db.Space(http.Actor().Space, async tx =>
        {
            var space = http.Actor().Space;
            var state = await tx.Row("SELECT model, previous_model, activated_at FROM index_state WHERE space=@s",
                r => new { model = r.GetString(0), previous = r.StringOrNull(1), activatedAt = (DateTimeOffset?)r.Time(2) }, ("s", space));
            var model = state?.model ?? embedders.Default.Name;
            var fragments = await tx.Row("SELECT count(*) FROM fragment WHERE space=@s", r => r.GetInt64(0), ("s", space));
            // Vectors kept or prepared per model: the previous index (rollback) and runs in progress.
            var prepared = await tx.Rows("SELECT model, count(*) FROM fragment_vector WHERE space=@s GROUP BY model ORDER BY model",
                r => (Model: r.GetString(0), Count: r.GetInt64(1)), ("s", space));
            var runs = await tx.Rows($"SELECT {RunColumns} FROM reindex_run r LEFT JOIN account a ON a.id=r.requested_by " +
                "WHERE r.space=@s ORDER BY r.created_at DESC LIMIT 20", RunRow, ("s", space));
            // Live progress of the open run: fragments imported meanwhile also count.
            var open = await tx.Row("SELECT id, model FROM reindex_run WHERE space=@s AND state IN ('queued','running','ready')",
                r => (Id: r.GetGuid(0), Model: r.GetString(1)), ("s", space));
            object? progress = null;
            if (open.Model is not null)
            {
                var missing = await tx.Row(
                    "SELECT count(*) FROM fragment f WHERE f.space=@s AND f.model IS DISTINCT FROM @m AND NOT EXISTS (" +
                    "SELECT 1 FROM fragment_vector v WHERE v.space=f.space AND v.model=@m AND v.doc=f.doc AND v.version=f.version AND v.fragment=f.id)",
                    r => r.GetInt64(0), ("s", space), ("m", open.Model));
                progress = new { run = open.Id, model = open.Model, total = fragments, done = fragments - missing, missing };
            }
            var (revision, settings) = await ActiveSettings(tx);
            var configured = Parameters.Number(settings["retrieval.minSimilarity"]!);
            return Results.Ok(new
            {
                active = new
                {
                    model, previous = state?.previous, activatedAt = state?.activatedAt, fragments,
                    available = embedders.Get(model) is not null,
                },
                prepared = prepared.Select(p => new { model = p.Model, vectors = p.Count, available = embedders.Get(p.Model) is not null }),
                models = embedders.Names.Select(n => new
                {
                    name = n, active = n == model, isDefault = n == embedders.Default.Name,
                    floor = EmbedderSet.Floor(n), kind = EmbeddingModels.Known.ContainsKey(n) ? "model" : "test-double",
                }),
                floor = new { revision, configured, effective = EmbedderSet.EffectiveFloor(configured, model) },
                progress, runs,
            });
        })).Require(Permission.IndexManage);

        s.MapPost("/index/runs", (HttpContext http, Db db, EmbedderSet embedders, ReindexRequest? body) =>
        {
            var actor = http.Actor();
            var model = body?.Model?.Trim();
            if (string.IsNullOrEmpty(model) || embedders.Get(model) is null)
                return Task.FromResult(Invalid("model_unavailable", new { known = embedders.Names }));
            return db.Space(actor.Space, async tx =>
            {
                var current = await tx.Row("SELECT model FROM index_state WHERE space=@s", r => r.GetString(0), ("s", actor.Space))
                    ?? embedders.Default.Name;
                if (current == model) return Conflict("already_active");
                return await Queue(tx, actor, model, current, "reindex", body!.Activate ?? false);
            });
        }).Require(Permission.IndexManage);

        // Rollback: a run towards the previous model, activated as soon as it is complete. Its
        // vectors were kept at the switch, so only fragments imported since then are embedded.
        s.MapPost("/index/rollback", (HttpContext http, Db db, EmbedderSet embedders) =>
        {
            var actor = http.Actor();
            return db.Space(actor.Space, async tx =>
            {
                var state = await tx.Row("SELECT model, previous_model FROM index_state WHERE space=@s",
                    r => (Model: r.GetString(0), Previous: r.StringOrNull(1)), ("s", actor.Space));
                if (state.Previous is null) return Conflict("no_previous_index");
                if (embedders.Get(state.Previous) is null) return Invalid("model_unavailable", new { model = state.Previous });
                return await Queue(tx, actor, state.Previous, state.Model, "rollback", true);
            });
        }).Require(Permission.IndexManage);

        s.MapPost("/index/runs/{run:guid}/activate", (HttpContext http, Db db, EmbedderSet embedders, Guid run) =>
            db.Space(http.Actor().Space, async tx =>
            {
                var actor = http.Actor();
                var row = await tx.Row("SELECT model, state FROM reindex_run WHERE space=@s AND id=@r FOR UPDATE",
                    r => (Model: r.GetString(0), State: r.GetString(1)), ("s", actor.Space), ("r", run));
                if (row.Model is null) return NotFound();
                if (row.State is not ("queued" or "running" or "ready")) return Conflict("run_closed");
                if (embedders.Get(row.Model) is null) return Invalid("model_unavailable", new { model = row.Model });
                await tx.Exec("UPDATE reindex_run SET activate=true, requested_by=@a, updated_at=now() WHERE space=@s AND id=@r",
                    ("a", actor.Account), ("s", actor.Space), ("r", run));
                await tx.Audit(actor.Space, actor.Account, "index.activation_requested", $"index:{row.Model}", new { run });
                return Results.Accepted(value: new { id = run, model = row.Model, state = row.State, activate = true });
            })).Require(Permission.IndexManage);

        // Cancelling keeps the active index untouched. Vectors already prepared stay until the
        // next switch, so a later run towards the same model resumes where this one stopped.
        s.MapPost("/index/runs/{run:guid}/cancel", (HttpContext http, Db db, Guid run) =>
            db.Space(http.Actor().Space, async tx =>
            {
                var actor = http.Actor();
                var model = await tx.Row(
                    "UPDATE reindex_run SET state='cancelled', finished_at=now(), lease_until=NULL, updated_at=now() " +
                    "WHERE space=@s AND id=@r AND state IN ('queued','running','ready') RETURNING model",
                    r => r.GetString(0), ("s", actor.Space), ("r", run));
                if (model is null)
                {
                    var exists = await tx.Row("SELECT 1 FROM reindex_run WHERE space=@s AND id=@r", r => 1, ("s", actor.Space), ("r", run));
                    return exists == 0 ? NotFound() : Conflict("run_closed");
                }
                await tx.Audit(actor.Space, actor.Account, "index.cancelled", $"index:{model}", new { run });
                return Results.Ok(new { id = run, model, state = "cancelled" });
            })).Require(Permission.IndexManage);
    }

    static async Task<IResult> Queue(Tx tx, Actor actor, string model, string current, string purpose, bool activate)
    {
        var open = await tx.Row("SELECT id FROM reindex_run WHERE space=@s AND state IN ('queued','running','ready')",
            r => r.GetGuid(0), ("s", actor.Space));
        if (open != Guid.Empty) return Results.Json(new { error = "run_in_progress", run = open }, statusCode: 409);
        var id = Guid.NewGuid();
        await tx.Exec("INSERT INTO reindex_run(space,id,model,from_model,purpose,activate,requested_by) VALUES (@s,@i,@m,@f,@p,@a,@by)",
            ("s", actor.Space), ("i", id), ("m", model), ("f", current), ("p", purpose), ("a", activate), ("by", actor.Account));
        await tx.Audit(actor.Space, actor.Account, purpose == "rollback" ? "index.rollback_requested" : "index.requested",
            $"index:{model}", new { run = id, model, from = current, activate });
        return Results.Json(new { id, model, fromModel = current, purpose, state = "queued", activate }, statusCode: 202);
    }
}

record ReindexRequest(string? Model, bool? Activate);
