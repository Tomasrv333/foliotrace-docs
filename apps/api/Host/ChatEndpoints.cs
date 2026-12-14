using System.Text.Json;
using System.Text.Json.Nodes;
using FolioTrace.Core;

/// <summary>
/// H4 integrated chat. A question is stored with its scope; the answer runs in the background
/// (ChatRunner) and every step is an event in chat_event, so the SSE stream can be replayed
/// after a reconnection (Last-Event-ID) and the final message survives a refresh. The stream
/// re-checks the session and the membership before each event: when access is lost, delivery
/// stops and the cut is audited. Conversations are private to the member who started them.
/// </summary>
static partial class SpaceEndpoints
{
    static readonly JsonSerializerOptions Web = JsonSerializerOptions.Web;

    static void MapChat(RouteGroupBuilder s)
    {
        s.MapGet("/conversations", (HttpContext http, Db db) => db.Space(http.Actor().Space, async tx => Results.Ok(await tx.Rows(
            "SELECT id, title, created_at, updated_at FROM conversation WHERE owner=@a ORDER BY updated_at DESC LIMIT 50",
            r => new { id = r.GetGuid(0), title = r.GetString(1), createdAt = r.Time(2), updatedAt = r.Time(3) },
            ("a", http.Actor().Account))))).Require(Permission.DocumentsRead);

        s.MapPost("/conversations", (HttpContext http, Db db, ConversationRequest body) =>
        {
            var actor = http.Actor();
            var title = (body.Title ?? "").Trim();
            if (title.Length > 120) return Task.FromResult(Invalid("invalid_title"));
            return db.Space(actor.Space, async tx =>
            {
                var id = Guid.NewGuid();
                await tx.Exec("INSERT INTO conversation(space,id,owner,title) VALUES (@s,@i,@a,@t)",
                    ("s", actor.Space), ("i", id), ("a", actor.Account), ("t", title.Length > 0 ? title : "Conversación"));
                return Results.Json(new { id, title = title.Length > 0 ? title : "Conversación" }, statusCode: 201);
            });
        }).Require(Permission.DocumentsRead);

        s.MapGet("/conversations/{conversation:guid}", (HttpContext http, Db db, Guid conversation) =>
            db.Space(http.Actor().Space, async tx =>
            {
                var actor = http.Actor();
                var title = await tx.Row("SELECT title FROM conversation WHERE id=@c AND owner=@a", r => r.GetString(0),
                    ("c", conversation), ("a", actor.Account));
                if (title is null) return NotFound();
                var messages = await tx.Rows(
                    "SELECT id, role, body, state, scope::text, attachments::text, run::text, reply_to, error, created_at, completed_at " +
                    "FROM chat_message WHERE conversation=@c ORDER BY seq",
                    r => new
                    {
                        id = r.GetGuid(0), role = r.GetString(1), body = r.GetString(2), state = r.GetString(3),
                        scope = JsonNode.Parse(r.GetString(4)), attachments = JsonNode.Parse(r.GetString(5)), run = JsonNode.Parse(r.GetString(6)),
                        replyTo = r.GuidOrNull(7), error = r.StringOrNull(8), createdAt = r.Time(9), completedAt = r.TimeOrNull(10),
                    }, ("c", conversation));
                var citations = await tx.Rows(
                    "SELECT c.message, " + CitationFields + " FROM chat_citation c JOIN chat_message m ON m.space=c.space AND m.id=c.message " +
                    CitationJoin + " WHERE m.conversation=@c ORDER BY c.message, c.n", r => (Message: r.GetGuid(0), Citation: ReadCitation(r, 1)),
                    ("c", conversation));
                var proposals = await tx.Rows(
                    "SELECT p.message, " + ProposalFields + " FROM action_proposal p " + ProposalJoin + " WHERE p.conversation=@c ORDER BY p.created_at",
                    r => (Message: r.GetGuid(0), Proposal: ReadProposal(r, 1)), ("c", conversation));
                // R2: the verdict the owner gave to each answer, shown again after a reload.
                var verdicts = (await tx.Rows(
                    "SELECT f.message, f.verdict FROM chat_feedback f JOIN chat_message m ON m.space=f.space AND m.id=f.message WHERE m.conversation=@c",
                    r => (Message: r.GetGuid(0), Verdict: r.GetString(1)), ("c", conversation))).ToDictionary(v => v.Message, v => v.Verdict);
                return Results.Ok(new
                {
                    id = conversation, title,
                    messages = messages.Select(m => new
                    {
                        m.id, m.role, m.body, m.state, m.scope, m.attachments, m.run, m.replyTo, m.error, m.createdAt, m.completedAt,
                        citations = citations.Where(c => c.Message == m.id).Select(c => c.Citation),
                        proposals = proposals.Where(p => p.Message == m.id).Select(p => p.Proposal),
                        feedback = verdicts.GetValueOrDefault(m.id),
                    }),
                });
            })).Require(Permission.DocumentsRead);

        s.MapPost("/conversations/{conversation:guid}/messages",
            async (HttpContext http, Db db, IClock clock, ChatRunner runner, Guid conversation, ChatRequest body) =>
        {
            var actor = http.Actor();
            var text = (body.Text ?? "").Trim();
            var uploads = body.Attachments ?? [];
            if (text.Length > 2000 || (text.Length == 0 && uploads.Length == 0) || uploads.Length > 5) return Invalid("invalid_message");
            if (ChatScope.Parse(body.Scope) is not { } scope) return Invalid("invalid_scope");
            var created = await db.Space(actor.Space, async tx =>
            {
                if (await tx.Row("SELECT 1 FROM conversation WHERE id=@c AND owner=@a FOR UPDATE", r => r.GetInt32(0),
                        ("c", conversation), ("a", actor.Account)) != 1)
                    return ((object?)null, 404, Guid.Empty);
                // The same request id answers with the same pair of messages.
                if (body.Request is { } request && await tx.Row(
                        "SELECT u.id, a.id FROM chat_message u JOIN chat_message a ON a.space=u.space AND a.reply_to=u.id " +
                        "WHERE u.conversation=@c AND u.client_request=@r", r => (U: r.GetGuid(0), A: r.GetGuid(1)),
                        ("c", conversation), ("r", request)) is { U: var u, A: var a } && u != Guid.Empty)
                    return (Reply(actor.Space, conversation, u, a), 202, Guid.Empty);
                // Attachments are upload sessions of this person with their bytes received; the
                // agent policy decides later whether they are completed (upload.file).
                var attached = new JsonArray();
                foreach (var id in uploads.Distinct())
                {
                    var row = await tx.Row(
                        "SELECT filename, state, received_size IS NOT NULL FROM upload_session WHERE id=@u AND created_by=@a",
                        r => (Name: r.GetString(0), State: r.GetString(1), Received: r.GetBoolean(2)), ("u", id), ("a", actor.Account));
                    if (row.Name is null) return (null, 404, Guid.Empty);
                    if (!row.Received) return (null, 409, Guid.Empty);
                    attached.Add(new JsonObject { ["upload"] = id.ToString(), ["filename"] = row.Name });
                }
                var user = Guid.NewGuid();
                var reply = Guid.NewGuid();
                await tx.Exec("INSERT INTO chat_message(space,conversation,id,role,body,state,scope,attachments,client_request,completed_at) " +
                              "VALUES (@s,@c,@i,'user',@b,'completed',@sc::jsonb,@at::jsonb,@r,now())",
                    ("s", actor.Space), ("c", conversation), ("i", user), ("b", text), ("sc", scope.ToJson().ToJsonString()),
                    ("at", attached.ToJsonString()), ("r", body.Request));
                await tx.Exec("INSERT INTO chat_message(space,conversation,id,role,state,scope,reply_to) VALUES (@s,@c,@i,'assistant','pending',@sc::jsonb,@u)",
                    ("s", actor.Space), ("c", conversation), ("i", reply), ("sc", scope.ToJson().ToJsonString()), ("u", user));
                var first = await tx.Row("SELECT count(*)::int FROM chat_message WHERE conversation=@c", r => r.GetInt32(0), ("c", conversation)) == 2;
                await tx.Exec("UPDATE conversation SET updated_at=now()" + (first && text.Length > 0 ? ", title=@t" : "") + " WHERE id=@c",
                    ("c", conversation), ("t", text.Length > 60 ? text[..60] + "…" : text));
                return (Reply(actor.Space, conversation, user, reply), 202, reply);
            });
            // Only after commit: the runner reads the stored question.
            if (created.Item3 != Guid.Empty) runner.Start(actor, conversation, created.Item3);
            return created.Item2 switch
            {
                404 => NotFound(),
                409 => Conflict("upload_empty"),
                _ => Results.Json(created.Item1, statusCode: 202),
            };
        }).Require(Permission.DocumentsRead);

        s.MapGet("/conversations/{conversation:guid}/messages/{message:guid}/events",
            async (HttpContext http, Db db, Guid conversation, Guid message, long? after) =>
        {
            var actor = http.Actor();
            var token = http.Request.Cookies[Sessions.Cookie] ?? "";
            var owned = await db.Space(actor.Space, tx => tx.Row(
                "SELECT 1 FROM chat_message m JOIN conversation c ON c.space=m.space AND c.id=m.conversation " +
                "WHERE m.id=@m AND m.conversation=@c AND m.role='assistant' AND c.owner=@a",
                r => r.GetInt32(0), ("m", message), ("c", conversation), ("a", actor.Account)));
            if (owned != 1)
            {
                await NotFound().ExecuteAsync(http);
                return;
            }
            var last = after ?? (long.TryParse(http.Request.Headers["Last-Event-ID"], out var id) ? id : 0);
            http.Response.ContentType = "text/event-stream";
            http.Response.Headers.CacheControl = "no-cache, no-store";
            http.Response.Headers["X-Accel-Buffering"] = "no";
            await http.Response.Body.FlushAsync(http.RequestAborted);
            var ct = http.RequestAborted;
            while (!ct.IsCancellationRequested)
            {
                // Before handing out anything: the session is still valid and the person still reads this space.
                if (!await StillAllowed(db, actor, token))
                {
                    await db.Space(actor.Space, async tx =>
                    {
                        await tx.Audit(actor.Space, actor.Account, "chat.stream_revoked", $"message:{message}", new { lastEvent = last });
                        return 0;
                    });
                    return;
                }
                var events = await db.Space(actor.Space, tx => tx.Rows(
                    "SELECT seq, type, data::text FROM chat_event WHERE message=@m AND seq>@l ORDER BY seq LIMIT 50",
                    r => (Seq: r.GetInt32(0), Type: r.GetString(1), Data: r.GetString(2)), ("m", message), ("l", (int)last)));
                foreach (var e in events)
                {
                    if (!await StillAllowed(db, actor, token)) break; // re-checked before every event
                    await http.Response.WriteAsync($"id: {e.Seq}\nevent: {e.Type}\ndata: {e.Data}\n\n", ct);
                    last = e.Seq;
                    if (e.Type is "message.completed" or "message.failed")
                    {
                        await http.Response.Body.FlushAsync(ct);
                        return;
                    }
                }
                await http.Response.Body.FlushAsync(ct);
                if (events.Count == 0)
                {
                    try { await Task.Delay(120, ct); }
                    catch (TaskCanceledException) { return; }
                }
            }
        }).Require(Permission.DocumentsRead);

        // Navigation contract: the client sends the citation id; the backend resolves and authorizes it.
        s.MapGet("/chat/citations/{citation:guid}", (HttpContext http, Db db, Guid citation) =>
            db.Space(http.Actor().Space, async tx =>
            {
                var row = await tx.Row(
                    "SELECT f.space, f.doc, f.version, f.id, f.page, f.location::text, f.body, d.title, v.label, v.format, c.quote, c.n, c.message, " +
                    OriginColumns + ", (SELECT (i.result->'provenance')::text FROM source_import i WHERE i.space=f.space AND i.doc=f.doc " +
                    "AND i.version=f.version ORDER BY i.created_at LIMIT 1) " +
                    "FROM chat_citation c JOIN chat_message m ON m.space=c.space AND m.id=c.message " +
                    "JOIN conversation cv ON cv.space=m.space AND cv.id=m.conversation " +
                    "JOIN fragment f ON f.space=c.space AND f.doc=c.doc AND f.version=c.version AND f.id=c.fragment " +
                    "JOIN document d ON d.space=f.space AND d.id=f.doc JOIN document_version v ON v.space=f.space AND v.doc=f.doc AND v.id=f.version " +
                    OriginJoin + "WHERE c.id=@c AND cv.owner=@a AND v.state='ready' AND d.deleted_at IS NULL",
                    r => new
                    {
                        id = citation, n = r.GetInt32(11), message = r.GetGuid(12),
                        citation = Citation(r.GetGuid(0), r.GetGuid(1), r.GetGuid(2), r.GetGuid(3), r.GetInt32(4), r.GetString(5)),
                        pageSize = JsonNode.Parse(r.GetString(5))!["pageSize"], text = r.GetString(6), title = r.GetString(7),
                        label = r.StringOrNull(8), format = r.GetString(9), quote = r.GetString(10), origin = Origin(r, 13),
                        provenance = r.StringOrNull(13 + OriginColumnsCount) is { } p ? JsonNode.Parse(p) : null,
                        file = $"/api/app/spaces/{r.GetGuid(0)}/documents/{r.GetGuid(1)}/versions/{r.GetGuid(2)}/file",
                        view = r.GetString(9) == "xlsx" ? null
                            : $"/api/app/spaces/{r.GetGuid(0)}/documents/{r.GetGuid(1)}/versions/{r.GetGuid(2)}/view?page={r.GetInt32(4)}",
                    },
                    ("c", citation), ("a", http.Actor().Account));
                return row is null ? NotFound() : Results.Ok(row);
            })).Require(Permission.DocumentsRead);

        // What the agent may do for this person under the published policy (shown in the chat).
        s.MapGet("/agent/policy", (HttpContext http, Db db) => db.Space(http.Actor().Space, async tx =>
        {
            var actor = http.Actor();
            var (revision, settings) = await ActiveSettings(tx);
            return Results.Ok(new
            {
                revision, answerMode = settings["agent.answerMode"]!.GetValue<string>(),
                actions = AgentActions.Catalog.Select(a => new
                {
                    a.Key, a.Title, a.Permission, risk = a.Risk.ToString().ToLowerInvariant(), a.InChat,
                    decision = AgentActions.Decide(a, actor.Role, settings) is var d
                        ? new { outcome = d.Outcome.ToString().ToLowerInvariant(), d.Mode, d.Reason } : null,
                }),
            });
        })).Require(Permission.DocumentsRead);

        s.MapPost("/actions/{proposal:guid}/confirm", async (HttpContext http, Db db, FolioOptions options, IClock clock, Guid proposal) =>
        {
            var actor = http.Actor();
            var checkedOut = await db.Space<(string? Error, int Status, ConfirmedAction? Action)>(actor.Space, async tx =>
            {
                var p = await tx.Row(
                    "SELECT action, mode, state, expires_at, policy_revision, version, doc, args::text, result::text FROM action_proposal " +
                    "WHERE id=@p AND created_by=@a FOR UPDATE",
                    r => (State: new ProposalState(r.GetString(0), r.GetString(1), r.GetString(2), r.Time(3), r.GetInt32(4), r.GuidOrNull(5)),
                        Doc: r.GuidOrNull(6), Args: JsonNode.Parse(r.GetString(7))!.AsObject(), Result: r.StringOrNull(8)),
                    ("p", proposal), ("a", actor.Account));
                if (p.State is null) return ("not_found", 404, null);
                // Confirming again returns what the first confirmation did.
                if (p.State.State == "executed") return ("executed", 200, new ConfirmedAction(p.State.Action, p.Doc, p.Args, JsonNode.Parse(p.Result!)));
                var (revision, settings) = await ActiveSettings(tx);
                var current = p.Doc is { } doc
                    ? await tx.Row("SELECT active_version FROM document WHERE id=@d AND deleted_at IS NULL", r => r.GuidOrNull(0), ("d", doc))
                    : null;
                if (AgentActions.CheckConfirmation(p.State, clock.UtcNow, revision, current, actor.Role, settings) is { } error)
                {
                    var closed = error switch { "proposal_expired" => "expired", "policy_changed" or "target_changed" => "stale", _ => null };
                    if (closed is not null && p.State.State == "proposed")
                        await tx.Exec("UPDATE action_proposal SET state=@x, decided_by=@a, decided_at=now() WHERE id=@p",
                            ("x", closed), ("a", actor.Account), ("p", proposal));
                    await tx.Audit(actor.Space, actor.Account, "agent.action.refused", $"proposal:{proposal}",
                        new { action = p.State.Action, reason = error, policyRevision = revision, proposedUnder = p.State.PolicyRevision });
                    var status = error switch { "forbidden" => 403, "proposal_expired" => 410, _ => 409 };
                    return (error, status, null);
                }
                return (null, 0, new ConfirmedAction(p.State.Action, p.Doc, p.Args, null));
            });
            if (checkedOut.Error == "executed") return Results.Ok(new { proposal, state = "executed", result = checkedOut.Action!.Result, repeated = true });
            if (checkedOut.Error is { } failed)
                return Results.Json(new { error = failed }, statusCode: checkedOut.Status);
            var action = checkedOut.Action!;
            JsonNode? result;
            if (action.Action == AgentActions.Upload)
            {
                // Completion is idempotent per upload id; a failed attempt can be confirmed again.
                var completed = await CompleteUpload(db, actor, Guid.Parse(action.Args["upload"]!.GetValue<string>()), options, clock);
                if (completed is not IValueHttpResult { Value: JsonNode node }) return completed;
                result = node;
            }
            else result = null;
            return await db.Space(actor.Space, async tx =>
            {
                var state = await tx.Row("SELECT state, policy_revision FROM action_proposal WHERE id=@p FOR UPDATE",
                    r => (State: r.GetString(0), Revision: r.GetInt32(1)), ("p", proposal));
                if (state.State == "executed")
                    return Results.Ok(new { proposal, state = "executed", repeated = true });
                if (action.Action != AgentActions.Upload)
                {
                    var outcome = await ExecuteAction(tx, actor, action.Action, action.Doc!.Value, action.Args);
                    if (outcome.Error is { } e) return Conflict(e);
                    result = outcome.Result;
                }
                await tx.Exec("UPDATE action_proposal SET state='executed', decided_by=@a, decided_at=now(), result=@r::jsonb WHERE id=@p",
                    ("a", actor.Account), ("r", (result ?? new JsonObject()).ToJsonString()), ("p", proposal));
                await tx.Audit(actor.Space, actor.Account, "agent.action.executed", $"proposal:{proposal}",
                    new { action = action.Action, mode = "confirm", document = action.Doc, args = action.Args, policyRevision = state.Revision, result });
                return Results.Ok(new { proposal, state = "executed", result });
            });
        }).Require(Permission.AgentActionsConfirm);

        s.MapPost("/actions/{proposal:guid}/reject", (HttpContext http, Db db, Guid proposal) =>
        {
            var actor = http.Actor();
            return db.Space(actor.Space, async tx =>
            {
                var changed = await tx.Exec("UPDATE action_proposal SET state='rejected', decided_by=@a, decided_at=now() " +
                                            "WHERE id=@p AND created_by=@a AND state='proposed'", ("a", actor.Account), ("p", proposal));
                if (changed == 0) return NotFound();
                await tx.Audit(actor.Space, actor.Account, "agent.action.rejected", $"proposal:{proposal}");
                return Results.Ok(new { proposal, state = "rejected" });
            });
        }).Require(Permission.DocumentsRead);
    }

    static object Reply(Guid space, Guid conversation, Guid user, Guid reply) => new
    {
        message = user, reply,
        events = $"/api/app/spaces/{space}/conversations/{conversation}/messages/{reply}/events",
    };

    /// <summary>Session not revoked or expired, and the membership still grants documents.read.</summary>
    static async Task<bool> StillAllowed(Db db, Actor actor, string token)
    {
        var role = await db.Global(tx => tx.Row(
            "SELECT m.role FROM membership m JOIN app_session s ON s.account=m.account " +
            "WHERE m.space=@s AND m.account=@a AND s.token_sha256=@h AND s.revoked_at IS NULL AND s.expires_at > now()",
            r => r.GetString(0), ("s", actor.Space), ("a", actor.Account), ("h", Tokens.Hash(token))));
        return Access.Authorize(role, Permission.DocumentsRead) == Decision.Allowed;
    }

    const string CitationFields = "c.id, c.n, c.doc, c.version, c.fragment, c.quote, d.title, v.label, f.page, d.deleted_at IS NOT NULL";
    const string CitationJoin = "JOIN document d ON d.space=c.space AND d.id=c.doc " +
                                "JOIN document_version v ON v.space=c.space AND v.doc=c.doc AND v.id=c.version " +
                                "JOIN fragment f ON f.space=c.space AND f.doc=c.doc AND f.version=c.version AND f.id=c.fragment ";

    internal static JsonObject ReadCitation(Npgsql.NpgsqlDataReader r, int at) => new()
    {
        ["id"] = r.GetGuid(at).ToString(), ["n"] = r.GetInt32(at + 1), ["document"] = r.GetGuid(at + 2).ToString(),
        ["version"] = r.GetGuid(at + 3).ToString(), ["fragment"] = r.GetGuid(at + 4).ToString(), ["quote"] = r.GetString(at + 5),
        ["title"] = r.GetString(at + 6), ["label"] = r.StringOrNull(at + 7), ["page"] = r.GetInt32(at + 8),
        // The cited document is in the trash: the reference stays, but it does not open until restored.
        ["trashed"] = r.GetBoolean(at + 9),
    };

    const string ProposalFields = "p.id, p.action, p.mode, p.state, p.doc, p.version, p.args::text, p.preview::text, p.policy_revision, " +
                                  "p.expires_at, p.result::text, d.title";
    const string ProposalJoin = "LEFT JOIN document d ON d.space=p.space AND d.id=p.doc ";

    internal static JsonObject ReadProposal(Npgsql.NpgsqlDataReader r, int at) => new()
    {
        ["id"] = r.GetGuid(at).ToString(), ["action"] = r.GetString(at + 1),
        ["title"] = AgentActions.Get(r.GetString(at + 1)).Title, ["mode"] = r.GetString(at + 2), ["state"] = r.GetString(at + 3),
        ["target"] = r.IsDBNull(at + 4) ? null : new JsonObject
        {
            ["document"] = r.GetGuid(at + 4).ToString(), ["version"] = r.GuidOrNull(at + 5)?.ToString(), ["title"] = r.StringOrNull(at + 11),
        },
        ["args"] = JsonNode.Parse(r.GetString(at + 6)), ["preview"] = JsonNode.Parse(r.GetString(at + 7)),
        ["policyRevision"] = r.GetInt32(at + 8), ["expiresAt"] = r.Time(at + 9),
        ["result"] = r.StringOrNull(at + 10) is { } res ? JsonNode.Parse(res) : null,
    };

    /// <summary>Applies a metadata action inside the caller's transaction and audits it.</summary>
    internal static async Task<(string? Error, JsonNode? Result)> ExecuteAction(Tx tx, Actor actor, string action, Guid doc, JsonObject args)
    {
        switch (action)
        {
            case AgentActions.Tag:
            {
                var tag = args["tag"]!.GetValue<string>();
                if (await tx.Row("SELECT 1 FROM catalog_entry WHERE catalog='tags' AND key=@k AND active", r => r.GetInt32(0), ("k", tag)) != 1)
                    return ("unknown_tag", null);
                await tx.Exec("INSERT INTO document_tag(space,doc,tag,created_by) VALUES (@s,@d,@t,@a) ON CONFLICT DO NOTHING",
                    ("s", actor.Space), ("d", doc), ("t", tag), ("a", actor.Account));
                await tx.Audit(actor.Space, actor.Account, "document.tagged", $"document:{doc}", new { tag, by = "agent" });
                return (null, new JsonObject { ["document"] = doc.ToString(), ["tag"] = tag });
            }
            case AgentActions.Move:
            {
                var folder = args["folder"]!.GetValue<string>();
                if (await tx.Row("SELECT 1 FROM catalog_entry WHERE catalog='folders' AND key=@k AND active", r => r.GetInt32(0), ("k", folder)) != 1)
                    return ("unknown_folder", null);
                var before = await tx.Row("SELECT coalesce(folder,'') FROM document WHERE id=@d FOR UPDATE", r => r.GetString(0), ("d", doc));
                await tx.Exec("UPDATE document SET folder=@f WHERE id=@d", ("f", folder), ("d", doc));
                await tx.Audit(actor.Space, actor.Account, "document.moved", $"document:{doc}", new { from = before, to = folder, by = "agent" });
                return (null, new JsonObject { ["document"] = doc.ToString(), ["folder"] = folder });
            }
            case AgentActions.Rename:
            {
                var title = args["title"]!.GetValue<string>();
                var before = await tx.Row("SELECT title FROM document WHERE id=@d FOR UPDATE", r => r.GetString(0), ("d", doc));
                await tx.Exec("UPDATE document SET title=@t WHERE id=@d", ("t", title), ("d", doc));
                await tx.Audit(actor.Space, actor.Account, "document.renamed", $"document:{doc}", new { from = before, to = title, by = "agent" });
                return (null, new JsonObject { ["document"] = doc.ToString(), ["title"] = title });
            }
            default:
                return ("not_executable", null);
        }
    }
}

sealed record ConfirmedAction(string Action, Guid? Doc, JsonObject Args, JsonNode? Result);

/// <summary>What a question searches: the whole space, one source, or explicit documents.</summary>
sealed record ChatScope(string Kind, string? Source, Guid[] Documents)
{
    public static ChatScope? Parse(JsonObject? json)
    {
        if (json is null) return new("space", null, []);
        var kind = json["kind"]?.GetValue<string>() ?? "space";
        switch (kind)
        {
            case "space": return new("space", null, []);
            case "source":
                var source = json["source"]?.GetValue<string>();
                return source == "library" || Guid.TryParse(source, out _) ? new("source", source, []) : null;
            case "documents":
                if (json["documents"] is not JsonArray docs || docs.Count is 0 or > 20) return null;
                var ids = new List<Guid>();
                foreach (var d in docs)
                    if (d is JsonValue v && v.TryGetValue<string>(out var s) && Guid.TryParse(s, out var g)) ids.Add(g);
                    else return null;
                return new("documents", null, [.. ids.Distinct()]);
            default: return null;
        }
    }

    public JsonObject ToJson() => new()
    {
        ["kind"] = Kind, ["source"] = Source, ["documents"] = new JsonArray([.. Documents.Select(d => (JsonNode)d.ToString())]),
    };
}

record ConversationRequest(string? Title);
record ChatRequest(string? Text, JsonObject? Scope, Guid[]? Attachments, Guid? Request);
