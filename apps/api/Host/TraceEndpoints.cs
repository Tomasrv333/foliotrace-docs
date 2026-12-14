using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using FolioTrace.Core;

/// <summary>
/// R2: retrieval traces and feedback. For each answer the person who asked sees which fragments
/// the retrieval looked at, their similarity, which ones the generator received and which ones
/// were cited. They can mark the answer correct or incorrect; a marked answer is an evaluation
/// case that they can download and that evals.read (owner, admin) exports for the whole space.
/// Fragments of documents in the trash are left out of every trace and case (only counted).
/// </summary>
static partial class SpaceEndpoints
{
    static void MapTraces(RouteGroupBuilder s)
    {
        const string Message = "/conversations/{conversation:guid}/messages/{message:guid}";

        s.MapGet(Message + "/trace", (HttpContext http, Db db, Guid conversation, Guid message) =>
            db.Space(http.Actor().Space, async tx =>
            {
                if (!await OwnsAnswer(tx, http.Actor(), conversation, message)) return NotFound();
                return Results.Ok(await EvalCase(tx, message, withText: true));
            })).Require(Permission.DocumentsRead);

        s.MapPut(Message + "/feedback", (HttpContext http, Db db, Guid conversation, Guid message, FeedbackRequest body) =>
        {
            var actor = http.Actor();
            return db.Space(actor.Space, async tx =>
            {
                var row = await tx.Row(
                    "SELECT m.state, m.run->>'outcome' FROM chat_message m JOIN conversation c ON c.space=m.space AND c.id=m.conversation " +
                    "WHERE m.id=@m AND m.conversation=@c AND m.role='assistant' AND c.owner=@a FOR UPDATE OF m",
                    r => (State: r.GetString(0), Outcome: r.StringOrNull(1)), ("m", message), ("c", conversation), ("a", actor.Account));
                if (row.State is null) return NotFound();
                var note = (body.Note ?? "").Trim();
                var expected = (body.Expected ?? "").Trim();
                switch (Feedback.Validate(body.Verdict, note, expected, row.State, row.Outcome))
                {
                    case "not_evaluable": return Conflict("not_evaluable");
                    case { } error: return Invalid(error);
                }
                await tx.Exec(
                    "INSERT INTO chat_feedback(space,message,account,verdict,note,expected) VALUES (@s,@m,@a,@v,@n,@e) " +
                    "ON CONFLICT (space,message) DO UPDATE SET verdict=excluded.verdict, note=excluded.note, expected=excluded.expected, " +
                    "account=excluded.account, updated_at=now()",
                    ("s", actor.Space), ("m", message), ("a", actor.Account), ("v", body.Verdict), ("n", note), ("e", expected));
                // Audited without the question, the note or the answer (they stay in the private conversation).
                await tx.Audit(actor.Space, actor.Account, "chat.feedback", $"message:{message}",
                    new { verdict = body.Verdict, kind = Feedback.Kind(body.Verdict!, row.Outcome!) });
                return Results.Ok(await EvalCase(tx, message, withText: false));
            });
        }).Require(Permission.DocumentsRead);

        s.MapDelete(Message + "/feedback", (HttpContext http, Db db, Guid conversation, Guid message) =>
        {
            var actor = http.Actor();
            return db.Space(actor.Space, async tx =>
            {
                if (!await OwnsAnswer(tx, actor, conversation, message)) return NotFound();
                if (await tx.Exec("DELETE FROM chat_feedback WHERE message=@m", ("m", message)) == 0) return NotFound();
                await tx.Audit(actor.Space, actor.Account, "chat.feedback_removed", $"message:{message}");
                return Results.NoContent();
            });
        }).Require(Permission.DocumentsRead);

        // Every marked answer of the space as evaluation cases: JSON for the page, JSON Lines to download.
        s.MapGet("/evals/cases", (HttpContext http, Db db, string? verdict, string? format) =>
        {
            var actor = http.Actor();
            if (verdict is not (null or "" or Feedback.Correct or Feedback.Incorrect)) return Task.FromResult(Invalid("invalid_verdict"));
            if (format is not (null or "" or "json" or "jsonl")) return Task.FromResult(Invalid("invalid_format"));
            return db.Space(actor.Space, async tx =>
            {
                var ids = await tx.Rows(
                    "SELECT message FROM chat_feedback WHERE (@v::text IS NULL OR verdict=@v::text) ORDER BY updated_at DESC, message LIMIT 1000",
                    r => r.GetGuid(0), ("v", string.IsNullOrEmpty(verdict) ? null : verdict));
                var cases = new List<JsonObject>();
                foreach (var id in ids) cases.Add(await EvalCase(tx, id, withText: format == "jsonl"));
                if (format != "jsonl")
                {
                    var summary = cases.GroupBy(c => c["kind"]!.GetValue<string>()).ToDictionary(g => g.Key, g => g.Count());
                    return Results.Ok(new { total = cases.Count, kinds = summary, cases });
                }
                await tx.Audit(actor.Space, actor.Account, "evals.exported", $"space:{actor.Space}", new { cases = cases.Count, verdict });
                // Readable accents in the file; it is a download, never rendered as HTML.
                var readable = new JsonSerializerOptions { Encoder = System.Text.Encodings.Web.JavaScriptEncoder.UnsafeRelaxedJsonEscaping };
                var lines = string.Join("\n", cases.Select(c => c.ToJsonString(readable))) + (cases.Count > 0 ? "\n" : "");
                http.Response.Headers.ContentDisposition = $"attachment; filename=\"casos-{DateTime.UtcNow:yyyyMMdd}.jsonl\"";
                return Results.Text(lines, "application/x-ndjson", Encoding.UTF8);
            });
        }).Require(Permission.EvalsRead);
    }

    static async Task<bool> OwnsAnswer(Tx tx, Actor actor, Guid conversation, Guid message) => await tx.Row(
        "SELECT 1 FROM chat_message m JOIN conversation c ON c.space=m.space AND c.id=m.conversation " +
        "WHERE m.id=@m AND m.conversation=@c AND m.role='assistant' AND c.owner=@a",
        r => r.GetInt32(0), ("m", message), ("c", conversation), ("a", actor.Account)) == 1;

    /// <summary>
    /// The answer with its question, settings, citations, retrieval trace and feedback. The same
    /// shape is the trace shown in the chat and the evaluation case (evals/r2/replay.mjs reads it).
    /// </summary>
    static async Task<JsonObject> EvalCase(Tx tx, Guid message, bool withText)
    {
        var m = await tx.Row(
            "SELECT a.state, a.body, a.run::text, a.scope::text, a.created_at, u.body, f.verdict, f.note, f.expected, f.updated_at " +
            "FROM chat_message a JOIN chat_message u ON u.space=a.space AND u.id=a.reply_to " +
            "LEFT JOIN chat_feedback f ON f.space=a.space AND f.message=a.id WHERE a.id=@m",
            r => new
            {
                State = r.GetString(0), Answer = r.GetString(1), Run = JsonNode.Parse(r.GetString(2))!.AsObject(),
                Scope = JsonNode.Parse(r.GetString(3)), At = r.Time(4), Question = r.GetString(5), Verdict = r.StringOrNull(6),
                Note = r.StringOrNull(7), Expected = r.StringOrNull(8), MarkedAt = r.TimeOrNull(9),
            }, ("m", message));
        var citations = await tx.Rows(
            "SELECT c.id, c.n, c.doc, c.version, c.fragment, c.quote, d.title, f.page FROM chat_citation c " +
            "JOIN document d ON d.space=c.space AND d.id=c.doc " +
            "JOIN fragment f ON f.space=c.space AND f.doc=c.doc AND f.version=c.version AND f.id=c.fragment " +
            "WHERE c.message=@m AND d.deleted_at IS NULL ORDER BY c.n",
            r => new JsonObject
            {
                ["id"] = r.GetGuid(0).ToString(), ["n"] = r.GetInt32(1), ["document"] = r.GetGuid(2).ToString(),
                ["version"] = r.GetGuid(3).ToString(), ["fragment"] = r.GetGuid(4).ToString(), ["quote"] = r.GetString(5),
                ["title"] = r.GetString(6), ["page"] = r.GetInt32(7),
            }, ("m", message));
        var cited = citations.ToDictionary(c => c["fragment"]!.GetValue<string>(), c => c["id"]!.GetValue<string>());
        var retrieved = await tx.Rows(
            "SELECT t.rank, t.doc, t.version, t.fragment, t.page, t.similarity, t.n, t.reason, d.title, fr.body, v.label " +
            "FROM chat_retrieval t JOIN document d ON d.space=t.space AND d.id=t.doc " +
            "JOIN document_version v ON v.space=t.space AND v.doc=t.doc AND v.id=t.version " +
            "JOIN fragment fr ON fr.space=t.space AND fr.doc=t.doc AND fr.version=t.version AND fr.id=t.fragment " +
            "WHERE t.message=@m AND d.deleted_at IS NULL ORDER BY t.rank",
            r =>
            {
                var fragment = r.GetGuid(3).ToString();
                var row = new JsonObject
                {
                    ["rank"] = r.GetInt32(0), ["document"] = r.GetGuid(1).ToString(), ["version"] = r.GetGuid(2).ToString(),
                    ["fragment"] = fragment, ["page"] = r.GetInt32(4), ["similarity"] = r.GetDouble(5),
                    ["n"] = r.IsDBNull(6) ? null : r.GetInt32(6), ["reason"] = r.GetString(7), ["title"] = r.GetString(8),
                    ["label"] = r.StringOrNull(10), ["cited"] = cited.ContainsKey(fragment),
                    ["citation"] = cited.TryGetValue(fragment, out var c) ? c : null,
                };
                if (withText) row["text"] = r.GetString(9);
                return row;
            }, ("m", message));
        var total = await tx.Row("SELECT count(*)::int FROM chat_retrieval WHERE message=@m", r => r.GetInt32(0), ("m", message));
        var outcome = m.Run["outcome"]?.GetValue<string>();
        var kind = m.Verdict is { } v && outcome is { } o ? Feedback.Kind(v, o) : null;
        var settings = new JsonObject();
        foreach (var key in new[] { "embedder", "retrieval", "prompt", "generator", "answerMode", "policyRevision" })
            if (m.Run.ContainsKey(key)) settings[key] = m.Run[key]?.DeepClone();
        return new JsonObject
        {
            ["id"] = message.ToString(), ["format"] = "foliotrace-eval-case-v1",
            ["kind"] = kind, ["expectation"] = kind is null ? null : Feedback.Expectation(kind),
            ["question"] = m.Question, ["scope"] = m.Scope?.DeepClone(), ["askedAt"] = m.At,
            ["state"] = m.State, ["outcome"] = outcome, ["reason"] = m.Run["reason"]?.DeepClone(),
            ["answer"] = m.Answer, ["settings"] = settings,
            ["timings"] = new JsonObject
            {
                ["retrievalMs"] = m.Run["retrievalMs"]?.DeepClone(), ["firstDeltaMs"] = m.Run["firstDeltaMs"]?.DeepClone(),
                ["generationMs"] = m.Run["generationMs"]?.DeepClone(),
            },
            ["citations"] = new JsonArray([.. citations]),
            ["retrieved"] = new JsonArray([.. retrieved]),
            // Candidates of documents now in the trash: counted, never shown.
            ["hidden"] = total - retrieved.Count,
            ["feedback"] = m.Verdict is null ? null : new JsonObject
            {
                ["verdict"] = m.Verdict, ["note"] = m.Note, ["expected"] = m.Expected, ["markedAt"] = m.MarkedAt,
            },
        };
    }
}

record FeedbackRequest(string? Verdict, string? Note, string? Expected);
