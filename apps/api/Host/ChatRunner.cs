using System.Diagnostics;
using System.Globalization;
using System.Text.Json;
using System.Text.Json.Nodes;
using FolioTrace.Core;

/// <summary>Optional generator: null answers with the verified fragments only (extractive).</summary>
sealed record GeneratorSlot(IGenerator? Generator);

/// <summary>
/// Produces one assistant message in the background and writes each step as an event. The
/// person's message is read for action intents (never document text). Questions are answered
/// from fragments retrieved in the conversation scope; the generator must quote them, the
/// quotes are verified before anything is shown, and without a verified quote the answer is
/// that evidence is missing. Membership is re-checked while the answer runs: if access is lost
/// the run stops, nothing else is written and the event is audited.
/// </summary>
sealed class ChatRunner(Db db, EmbedderSet embedders, GeneratorSlot slot, FolioOptions options, IClock clock, ILogger<ChatRunner> log)
{
    static readonly TimeSpan RecheckEvery = TimeSpan.FromMilliseconds(300);

    public void Start(Actor actor, Guid conversation, Guid reply) => _ = Task.Run(async () =>
    {
        try { await Run(actor, conversation, reply); }
        catch (Exception e)
        {
            log.LogError(e, "chat run {Reply} failed", reply);
            await Finish(actor, reply, "failed", "", new JsonObject(), "internal_error");
        }
    });

    sealed class Revoked : Exception;

    sealed class Context(Actor actor, Guid reply)
    {
        public Actor Actor = actor;
        public Guid Reply = reply;
        public int Seq;
        public DateTimeOffset Checked = DateTimeOffset.MinValue;
    }

    async Task Run(Actor actor, Guid conversation, Guid reply)
    {
        var ctx = new Context(actor, reply);
        var question = await db.Space(actor.Space, tx => tx.Row(
            "SELECT u.body, u.scope::text, u.attachments::text FROM chat_message a JOIN chat_message u ON u.space=a.space AND u.id=a.reply_to " +
            "WHERE a.id=@r", r => (Text: r.GetString(0), Scope: r.GetString(1), Attachments: r.GetString(2)), ("r", reply)));
        var scope = ChatScope.Parse(JsonNode.Parse(question.Scope)!.AsObject())!;
        var (revision, settings) = await db.Space(actor.Space, SpaceEndpoints.ActiveSettings);
        // R1: the space's active index decides the model that embeds the question.
        var model = await SpaceEndpoints.ActiveModel(db, embedders, actor.Space);
        var run = new JsonObject
        {
            ["policyRevision"] = revision, ["prompt"] = Grounding.PromptVersion, ["embedder"] = model,
            ["answerMode"] = settings["agent.answerMode"]!.GetValue<string>(),
        };
        try
        {
            await Check(ctx, force: true);
            await db.Space(actor.Space, tx => tx.Exec("UPDATE chat_message SET state='streaming' WHERE id=@r", ("r", reply)));
            await Emit(ctx, "message.started", new { scope = await DescribeScope(actor, scope), policyRevision = revision });
            var lines = new List<string>();
            var attachedDocs = new List<Guid>();
            foreach (var a in JsonNode.Parse(question.Attachments)!.AsArray())
            {
                var (line, doc) = await Attach(ctx, settings, revision, conversation, Guid.Parse(a!["upload"]!.GetValue<string>()),
                    a["filename"]!.GetValue<string>());
                lines.Add(line);
                if (doc is { } d) attachedDocs.Add(d);
            }
            var text = question.Text;
            if (text.Length > 0 && Intents.Parse(text) is { } intent)
            {
                run["intent"] = intent.Action;
                lines.Add(await Act(ctx, settings, revision, conversation, intent, scope, attachedDocs));
                await Complete(ctx, string.Join("\n", lines), run);
                return;
            }
            if (text.Length == 0)
            {
                await Complete(ctx, string.Join("\n", lines), run);
                return;
            }
            if (lines.Count > 0)
            {
                lines.Add("");
                await Emit(ctx, "message.delta", new { text = string.Join("\n", lines) + "\n" });
            }
            await Answer(ctx, text, scope, settings, run, string.Join("\n", lines));
        }
        catch (Revoked)
        {
            // Nothing else reaches the person; the cut is audited with how far the answer got.
            await db.Space(actor.Space, async tx =>
            {
                await tx.Audit(actor.Space, actor.Account, "chat.answer_revoked", $"message:{reply}", new { events = ctx.Seq });
                return 0;
            });
            await Finish(actor, reply, "revoked", "", run, "access_revoked");
        }
    }

    /// <summary>Throws Revoked when the person no longer reads this space.</summary>
    async Task Check(Context ctx, bool force = false)
    {
        var now = DateTimeOffset.UtcNow;
        if (!force && now - ctx.Checked < RecheckEvery) return;
        var role = await db.Global(tx => tx.Row("SELECT role FROM membership WHERE space=@s AND account=@a", r => r.GetString(0),
            ("s", ctx.Actor.Space), ("a", ctx.Actor.Account)));
        if (Access.Authorize(role, Permission.DocumentsRead) != Decision.Allowed) throw new Revoked();
        ctx.Actor = ctx.Actor with { Role = role! };
        ctx.Checked = now;
    }

    async Task Emit(Context ctx, string type, object data)
    {
        await Check(ctx);
        ctx.Seq++;
        await db.Space(ctx.Actor.Space, tx => tx.Exec(
            "INSERT INTO chat_event(space,message,seq,type,data) VALUES (@s,@m,@n,@t,@d::jsonb)",
            ("s", ctx.Actor.Space), ("m", ctx.Reply), ("n", ctx.Seq), ("t", type), ("d", JsonSerializer.Serialize(data, JsonSerializerOptions.Web))));
    }

    async Task Complete(Context ctx, string body, JsonObject run)
    {
        await Check(ctx, force: true);
        // Stored before the event: a client that reacts to message.completed (the trace, a verdict)
        // must already find the answer completed with its run.
        await Store(ctx.Actor, ctx.Reply, "completed", body, run, null);
        await Emit(ctx, "message.completed", new { message = ctx.Reply, body, run });
        Record("completed", run);
    }

    static readonly System.Diagnostics.Metrics.Meter Meter = new("FolioTrace");
    static readonly System.Diagnostics.Metrics.Counter<long> Answers =
        Meter.CreateCounter<long>("folio.chat.answers", description: "Chat answers by state and outcome");
    static readonly System.Diagnostics.Metrics.Histogram<double> FirstDelta =
        Meter.CreateHistogram<double>("folio.chat.first_delta", "ms", "Time until the first answer text");
    static readonly System.Diagnostics.Metrics.Histogram<double> Generation =
        Meter.CreateHistogram<double>("folio.chat.generation", "ms", "Generation time of an answer");

    static void Record(string state, JsonObject run)
    {
        Answers.Add(1, new("state", state), new("outcome", run["outcome"]?.ToString() ?? "none"));
        if (run["firstDeltaMs"] is JsonValue first) FirstDelta.Record(first.GetValue<long>());
        if (run["generationMs"] is JsonValue generation) Generation.Record(generation.GetValue<long>());
    }

    Task Finish(Actor actor, Guid reply, string state, string body, JsonObject run, string? error)
    {
        Record(state, run);
        return Store(actor, reply, state, body, run, error);
    }

    Task Store(Actor actor, Guid reply, string state, string body, JsonObject run, string? error) => db.Space(actor.Space, async tx =>
    {
        if (state != "completed")
        {
            var seq = await tx.Row("SELECT coalesce(max(seq),0) FROM chat_event WHERE message=@m", r => r.GetInt32(0), ("m", reply));
            await tx.Exec("INSERT INTO chat_event(space,message,seq,type,data) VALUES (@s,@m,@n,'message.failed',@d::jsonb) ON CONFLICT DO NOTHING",
                ("s", actor.Space), ("m", reply), ("n", seq + 1), ("d", JsonSerializer.Serialize(new { error }, JsonSerializerOptions.Web)));
        }
        await tx.Exec("UPDATE chat_message SET state=@x, body=@b, run=@r::jsonb, error=@e, completed_at=now() WHERE id=@m",
            ("x", state), ("b", body), ("r", run.ToJsonString()), ("e", error), ("m", reply));
        return 0;
    });

    async Task<object> DescribeScope(Actor actor, ChatScope scope) => scope.Kind switch
    {
        "source" when scope.Source == "library" => new { kind = "source", source = "library", label = "Biblioteca propia" },
        "source" => new
        {
            kind = "source", source = scope.Source,
            label = await db.Space(actor.Space, tx => tx.Row("SELECT alias FROM source_connection WHERE id=@c", r => r.GetString(0),
                ("c", Guid.Parse(scope.Source!)))) ?? "Fuente",
        },
        "documents" => new
        {
            kind = "documents",
            documents = await db.Space(actor.Space, tx => tx.Rows("SELECT id, title FROM document WHERE id = ANY(@d) AND deleted_at IS NULL ORDER BY title",
                r => new { id = r.GetGuid(0), title = r.GetString(1) }, ("d", scope.Documents))),
            label = "Documentos elegidos",
        },
        _ => new { kind = "space", label = "Toda la biblioteca" },
    };

    // ---- Questions -------------------------------------------------------------------------

    async Task Answer(Context ctx, string question, ChatScope scope, JsonObject settings, JsonObject run, string prefix)
    {
        var watch = Stopwatch.StartNew();
        var topK = (int)Parameters.Number(settings["retrieval.topK"]!);
        var model = run["embedder"]!.GetValue<string>();
        var floor = EmbedderSet.EffectiveFloor(Parameters.Number(settings["retrieval.minSimilarity"]!), model);
        run["retrieval"] = new JsonObject { ["topK"] = topK, ["minSimilarity"] = floor, ["method"] = "vector" };
        IReadOnlyList<Evidence> evidence;
        try
        {
            if (embedders.Get(model) is not { } embedder)
            {
                await Fail(ctx, run, "index_model_unavailable");
                return;
            }
            var candidates = await Retrieve(ctx.Actor, embedder, question, scope, topK);
            var selected = Traces.Select(candidates, floor, topK);
            evidence = selected.Evidence;
            // R2: what the retrieval looked at, so the person can see why the answer is what it is.
            await StoreTrace(ctx, selected.Trace);
            run["candidates"] = candidates.Count;
        }
        catch (Exception e) when (e is HttpRequestException or TaskCanceledException)
        {
            await Fail(ctx, run, "embedder_unavailable");
            return;
        }
        run["retrieved"] = evidence.Count;
        run["retrievedDocuments"] = new JsonArray(evidence.Select(e => e.Document).Distinct().Select(d => (JsonNode)d.ToString()).ToArray());
        run["retrievalMs"] = watch.ElapsedMilliseconds;
        if (evidence.Count == 0)
        {
            await InsufficientAnswer(ctx, run, prefix, "no_fragments");
            return;
        }
        var generator = slot.Generator;
        if (run["answerMode"]!.GetValue<string>() == "extractive" || generator is null)
        {
            run["generator"] = null;
            await Extractive(ctx, run, prefix, [new VerifiedQuote(evidence[0], evidence[0].Text)]);
            return;
        }
        run["generator"] = generator.Name;
        var request = Grounding.Request(question, evidence, settings["agent.instructions"]?.GetValue<string>());
        var stream = new AnswerStream();
        IReadOnlyList<VerifiedQuote>? quotes = null;
        var shown = 0;
        var firstEvent = -1L;
        using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(120));
        try
        {
            await foreach (var chunk in generator.StreamAsync(request, cts.Token))
            {
                await Check(ctx);
                stream.Push(chunk);
                if (!stream.EvidencesReady) continue;
                if (quotes is null)
                {
                    quotes = Grounding.Verify(stream.Evidences, evidence);
                    run["claimed"] = stream.Evidences is JsonArray claimed ? claimed.Count : 0;
                    run["verified"] = quotes.Count;
                    if (quotes.Count == 0) break;
                }
                // Hold the first sentence back: a model that quotes but then says the fact is not
                // there is treated as an abstention, with no citation shown.
                var answer = stream.Answer;
                var closed = stream.Raw.TrimEnd().EndsWith('}');
                if (shown == 0 && !closed && answer.Length < 200 && !answer.Contains(". ") && !answer.Contains(".\n")) continue;
                if (shown == 0)
                {
                    if (Grounding.SaysInsufficient(answer)) { quotes = []; break; }
                    await Cite(ctx, quotes);
                    firstEvent = watch.ElapsedMilliseconds;
                }
                if (answer.Length > shown)
                {
                    await Emit(ctx, "message.delta", new { text = (shown == 0 ? prefix : "") + answer[shown..] });
                    shown = answer.Length;
                }
            }
        }
        catch (Exception e) when (e is HttpRequestException or TaskCanceledException or JsonException)
        {
            // Generator down or too slow: answer with the best fragment, as with generation disabled.
            log.LogWarning(e, "generation failed");
            run["generatorError"] = e is TaskCanceledException ? "timeout" : "unavailable";
            if (shown == 0)
            {
                await Extractive(ctx, run, prefix, [new VerifiedQuote(evidence[0], evidence[0].Text)]);
                return;
            }
        }
        run["generationMs"] = watch.ElapsedMilliseconds;
        if (firstEvent >= 0) run["firstDeltaMs"] = firstEvent;
        if (quotes is null || quotes.Count == 0)
        {
            await InsufficientAnswer(ctx, run, prefix, quotes is null ? "no_answer" : "no_verified_quote");
            return;
        }
        if (shown == 0)
        {
            await Cite(ctx, quotes);
            if (stream.Answer.Length > 0) await Emit(ctx, "message.delta", new { text = prefix + stream.Answer });
        }
        var final = stream.Answer.Trim();
        var unsupported = Grounding.UnsupportedFigures(final, quotes);
        run["outcome"] = "answered";
        run["citations"] = quotes.Count;
        if (unsupported.Count > 0 || final.Length == 0)
        {
            // The text added figures that the evidence does not contain: keep only the verified fragments.
            run["revised"] = new JsonArray([.. unsupported.Select(u => (JsonNode)u)]);
            final = Grounding.Extractive(quotes);
        }
        await Complete(ctx, prefix + final, run);
    }

    async Task Fail(Context ctx, JsonObject run, string error)
    {
        await Check(ctx, force: true);
        run["outcome"] = "failed";
        await Finish(ctx.Actor, ctx.Reply, "failed", "", run, error);
    }

    async Task InsufficientAnswer(Context ctx, JsonObject run, string prefix, string reason)
    {
        run["outcome"] = "insufficient";
        run["reason"] = reason;
        await Emit(ctx, "message.delta", new { text = prefix + Grounding.Insufficient });
        await Complete(ctx, prefix + Grounding.Insufficient, run);
    }

    async Task Extractive(Context ctx, JsonObject run, string prefix, IReadOnlyList<VerifiedQuote> quotes)
    {
        run["outcome"] = "answered";
        run["citations"] = quotes.Count;
        await Cite(ctx, quotes);
        var body = Grounding.Extractive(quotes);
        await Emit(ctx, "message.delta", new { text = prefix + body });
        await Complete(ctx, prefix + body, run);
    }

    /// <summary>Stores the verified citations and announces them; the first one is offered for focus.</summary>
    async Task Cite(Context ctx, IReadOnlyList<VerifiedQuote> quotes)
    {
        var ids = new List<Guid>();
        foreach (var q in quotes)
        {
            await Check(ctx);
            var id = Guid.NewGuid();
            ids.Add(id);
            await db.Space(ctx.Actor.Space, tx => tx.Exec(
                "INSERT INTO chat_citation(space,id,message,n,doc,version,fragment,quote) VALUES (@s,@i,@m,@n,@d,@v,@f,@q)",
                ("s", ctx.Actor.Space), ("i", id), ("m", ctx.Reply), ("n", q.Evidence.N), ("d", q.Evidence.Document),
                ("v", q.Evidence.Version), ("f", q.Evidence.Fragment), ("q", q.Quote)));
            await Emit(ctx, "citation.added", new
            {
                id, n = q.Evidence.N, document = q.Evidence.Document, version = q.Evidence.Version, fragment = q.Evidence.Fragment,
                page = q.Evidence.Page, title = q.Evidence.Title, quote = q.Quote,
            });
        }
        await Emit(ctx, "navigation.suggested", new { type = "open_citation", citationId = ids[0] });
    }

    async Task StoreTrace(Context ctx, IReadOnlyList<TraceEntry> trace)
    {
        if (trace.Count == 0) return;
        await Check(ctx);
        await db.Space(ctx.Actor.Space, async tx =>
        {
            foreach (var t in trace)
                await tx.Exec(
                    "INSERT INTO chat_retrieval(space,message,rank,doc,version,fragment,page,similarity,n,reason) " +
                    "VALUES (@s,@m,@r,@d,@v,@f,@p,@x,@n,@why)",
                    ("s", ctx.Actor.Space), ("m", ctx.Reply), ("r", t.Rank), ("d", t.Candidate.Document), ("v", t.Candidate.Version),
                    ("f", t.Candidate.Fragment), ("p", t.Candidate.Page), ("x", Math.Round(t.Candidate.Similarity, 4)), ("n", t.N), ("why", t.Reason));
            return 0;
        });
    }

    async Task<IReadOnlyList<Candidate>> Retrieve(Actor actor, IEmbedder embedder, string question, ChatScope scope, int topK)
    {
        if (LexicalHashEmbedder.Tokens(question).Count == 0) return [];
        var embedded = await embedder.EmbedQueryAsync(question);
        var vector = "[" + string.Join(",", embedded.Select(v => v.ToString("F6", CultureInfo.InvariantCulture))) + "]";
        var hits = await db.Space(actor.Space, tx => tx.Rows(
            "SELECT f.doc, f.version, f.id, f.page, f.body, d.title, 1 - (f.embedding <=> @q::vector) " +
            "FROM fragment f JOIN document d ON d.space=f.space AND d.id=f.doc AND d.active_version=f.version " +
            "JOIN document_version v ON v.space=f.space AND v.doc=f.doc AND v.id=f.version " +
            "LEFT JOIN source_item si ON si.space=d.space AND si.doc=d.id " +
            "WHERE f.space=@s AND f.model=@m AND v.state='ready' AND d.deleted_at IS NULL " +
            "AND (@src::text IS NULL OR (@src::text='library' AND si.doc IS NULL) OR si.connection::text=@src::text) " +
            "AND (cardinality(@docs::uuid[]) = 0 OR f.doc = ANY(@docs::uuid[])) " +
            "ORDER BY f.embedding <=> @q::vector, f.id LIMIT @k",
            r => new Candidate(r.GetGuid(0), r.GetGuid(1), r.GetGuid(2), r.GetInt32(3), r.GetString(5), r.GetString(4), r.GetDouble(6)),
            ("q", vector), ("s", actor.Space), ("m", embedder.Name), ("src", scope.Source), ("docs", scope.Documents), ("k", topK * 3)));
        return hits;
    }

    // ---- Actions ---------------------------------------------------------------------------

    /// <summary>An attached file: the upload.file policy decides whether it is completed now.</summary>
    async Task<(string Line, Guid? Doc)> Attach(Context ctx, JsonObject settings, int revision, Guid conversation, Guid upload, string filename)
    {
        var action = AgentActions.Get(AgentActions.Upload);
        var decision = AgentActions.Decide(action, ctx.Actor.Role, settings);
        var args = new JsonObject { ["upload"] = upload.ToString(), ["filename"] = filename };
        switch (decision.Outcome)
        {
            case Outcome.Execute:
                var completed = await SpaceEndpoints.CompleteUpload(db, ctx.Actor, upload, options, clock);
                if (completed is not IValueHttpResult { Value: JsonNode result })
                {
                    var code = (completed as IValueHttpResult)?.Value is { } v ? JsonSerializer.SerializeToNode(v)?["error"]?.ToString() : null;
                    await Denied(ctx, action, null, args, revision, code ?? "upload_failed", decision.Mode);
                    return ($"No pude cargar «{filename}» ({code ?? "error"}).", null);
                }
                var id = await Proposal(ctx, conversation, action, "execute", "executed", null, null, args, new JsonObject(), revision, result);
                await db.Space(ctx.Actor.Space, async tx =>
                {
                    await tx.Audit(ctx.Actor.Space, ctx.Actor.Account, "agent.action.executed", $"proposal:{id}",
                        new { action = action.Key, mode = "execute", args, policyRevision = revision, result });
                    return 0;
                });
                await Emit(ctx, "action.executed", new { proposal = id, action = action.Key, title = action.Title, mode = "execute", args, result, policyRevision = revision });
                return ($"Cargué «{filename}» en la biblioteca. Se está procesando; podrás preguntar por él cuando esté listo.",
                    Guid.Parse(result["document"]!.GetValue<string>()));
            case Outcome.Confirm or Outcome.Suggest:
                await Propose(ctx, conversation, action, decision, null, null, args, new JsonObject { ["filename"] = filename }, revision, settings);
                return (decision.Outcome == Outcome.Confirm
                    ? $"Antes de cargar «{filename}» necesito tu confirmación."
                    : $"La política del espacio solo permite sugerir la carga de «{filename}». Usa Subir archivo en la Biblioteca.", null);
            default:
                await Denied(ctx, action, null, args, revision, decision.Reason!, decision.Mode);
                return ($"No puedo cargar «{filename}»: {Reason(decision.Reason!)}", null);
        }
    }

    async Task<string> Act(Context ctx, JsonObject settings, int revision, Guid conversation, Intent intent, ChatScope scope, List<Guid> attached)
    {
        var action = AgentActions.Get(intent.Action);
        var decision = AgentActions.Decide(action, ctx.Actor.Role, settings);
        var target = await Target(ctx.Actor, intent.Target, scope, attached);
        var args = new JsonObject();
        if (decision.Outcome == Outcome.Denied)
        {
            await Denied(ctx, action, target?.Doc, args, revision, decision.Reason!, decision.Mode);
            return $"No puedo {action.Title.ToLowerInvariant()} desde el chat: {Reason(decision.Reason!)}";
        }
        if (target is null)
        {
            await Denied(ctx, action, null, args, revision, "target_unknown", decision.Mode);
            return "No sé a qué documento te refieres. Escribe su título entre comillas «…» o elige un documento en el alcance.";
        }
        var preview = new JsonObject { ["document"] = target.Value.Title };
        switch (intent.Action)
        {
            case AgentActions.Tag or AgentActions.Move:
            {
                var catalog = intent.Action == AgentActions.Tag ? "tags" : "folders";
                var entries = await Entries(ctx.Actor, catalog);
                if (Intents.MatchEntry(entries, intent.Value ?? "") is not { } entry)
                {
                    await Denied(ctx, action, target.Value.Doc, new JsonObject { ["value"] = intent.Value }, revision, "unknown_" + (catalog == "tags" ? "tag" : "folder"), decision.Mode);
                    var known = string.Join(", ", entries.Where(e => e.Active).Select(e => $"«{e.Label}»"));
                    return $"«{intent.Value}» no está en el catálogo de {(catalog == "tags" ? "etiquetas" : "carpetas")}." +
                           (known.Length > 0 ? $" Opciones: {known}." : " Un administrador puede añadirla en Catálogos.");
                }
                args[catalog == "tags" ? "tag" : "folder"] = entry.Key;
                preview[catalog == "tags" ? "tag" : "folder"] = entry.Label;
                break;
            }
            case AgentActions.Rename:
            {
                var title = (intent.Value ?? "").Trim();
                if (title.Length is 0 or > 200)
                {
                    await Denied(ctx, action, target.Value.Doc, args, revision, "invalid_title", decision.Mode);
                    return "El nombre nuevo debe tener entre 1 y 200 caracteres.";
                }
                args["title"] = title;
                preview["title"] = title;
                break;
            }
            case AgentActions.Suggest:
            {
                var tags = Intents.SuggestEntries(await Entries(ctx.Actor, "tags"), target.Value.Title);
                var folders = Intents.SuggestEntries(await Entries(ctx.Actor, "folders"), target.Value.Title);
                preview["tags"] = new JsonArray([.. tags.Select(t => (JsonNode)t.Label)]);
                preview["folder"] = folders.FirstOrDefault()?.Label;
                await Propose(ctx, conversation, action, decision with { Outcome = Outcome.Suggest, Mode = "suggest" }, target.Value.Doc,
                    target.Value.Version, args, preview, revision, settings);
                return tags.Count + folders.Count == 0
                    ? $"No encuentro etiquetas ni carpetas del catálogo que correspondan a «{target.Value.Title}»."
                    : $"Sugerencia para «{target.Value.Title}»: " +
                      string.Join("; ", new[]
                      {
                          tags.Count > 0 ? "etiquetas " + string.Join(", ", tags.Select(t => $"«{t.Label}»")) : null,
                          folders.Count > 0 ? $"carpeta «{folders[0].Label}»" : null,
                      }.Where(x => x is not null)) + ". Para aplicarla, pídemelo (por ejemplo: etiqueta este documento como …).";
            }
        }
        switch (decision.Outcome)
        {
            case Outcome.Execute:
            {
                var (error, result) = await db.Space(ctx.Actor.Space, tx => SpaceEndpoints.ExecuteAction(tx, ctx.Actor, action.Key, target.Value.Doc, args));
                if (error is not null)
                {
                    await Denied(ctx, action, target.Value.Doc, args, revision, error, decision.Mode);
                    return $"No se pudo aplicar: {Reason(error)}";
                }
                var id = await Proposal(ctx, conversation, action, "execute", "executed", target.Value.Doc, target.Value.Version, args, preview, revision, result);
                await db.Space(ctx.Actor.Space, async tx =>
                {
                    await tx.Audit(ctx.Actor.Space, ctx.Actor.Account, "agent.action.executed", $"proposal:{id}",
                        new { action = action.Key, mode = "execute", document = target.Value.Doc, args, policyRevision = revision, result });
                    return 0;
                });
                await Emit(ctx, "action.executed", new
                {
                    proposal = id, action = action.Key, title = action.Title, mode = "execute", args, preview, result, policyRevision = revision,
                    target = new { document = target.Value.Doc, version = target.Value.Version, title = target.Value.Title },
                });
                return $"Hecho: {Describe(action.Key, preview)}. La política del espacio permite esta acción sin confirmación.";
            }
            case Outcome.Confirm:
                await Propose(ctx, conversation, action, decision, target.Value.Doc, target.Value.Version, args, preview, revision, settings);
                return $"Propongo {Describe(action.Key, preview)}. Confírmalo para aplicarlo.";
            default:
                await Propose(ctx, conversation, action, decision, target.Value.Doc, target.Value.Version, args, preview, revision, settings);
                return $"Sugerencia: {Describe(action.Key, preview)}. " + (decision.Reason == "confirm_not_allowed"
                    ? "Tu rol no puede confirmar acciones del agente."
                    : "La política del espacio solo permite sugerirlo; puedes aplicarlo desde la Biblioteca.");
        }
    }

    static string Describe(string action, JsonObject p) => action switch
    {
        AgentActions.Tag => $"etiquetar «{p["document"]}» como «{p["tag"]}»",
        AgentActions.Move => $"mover «{p["document"]}» a la carpeta «{p["folder"]}»",
        AgentActions.Rename => $"renombrar «{p["document"]}» como «{p["title"]}»",
        _ => action,
    };

    static string Reason(string code) => code switch
    {
        "forbidden" => "tu rol no tiene ese permiso.",
        "policy_disabled" => "la política del espacio la tiene deshabilitada.",
        "admin_flow_only" => "esa acción solo se hace en los flujos de administración, nunca desde el chat.",
        "unknown_tag" => "esa etiqueta no está en el catálogo.",
        "unknown_folder" => "esa carpeta no está en el catálogo.",
        "upload_expired" => "la carga venció.",
        _ => code,
    };

    async Task<List<CatalogEntry>> Entries(Actor actor, string catalog) => await db.Space(actor.Space, tx => tx.Rows(
        "SELECT key, label, active, sort FROM catalog_entry WHERE catalog=@c ORDER BY sort, key",
        r => new CatalogEntry(r.GetString(0), r.GetString(1), r.GetBoolean(2), r.GetInt32(3)), ("c", catalog)));

    /// <summary>The document an action is about: a quoted title, the only document in scope, or this message's attachment.</summary>
    async Task<(Guid Doc, Guid? Version, string Title)?> Target(Actor actor, string? quoted, ChatScope scope, List<Guid> attached)
    {
        var docs = await db.Space(actor.Space, tx => tx.Rows("SELECT id, active_version, title FROM document WHERE deleted_at IS NULL",
            r => (Doc: r.GetGuid(0), Version: r.GuidOrNull(1), Title: r.GetString(2))));
        if (quoted is { Length: > 0 })
        {
            var wanted = Intents.Fold(quoted);
            var exact = docs.Where(d => Intents.Fold(d.Title) == wanted || Intents.Fold(Path.GetFileNameWithoutExtension(d.Title)) == wanted).ToList();
            var candidates = exact.Count > 0 ? exact : docs.Where(d => Intents.Fold(d.Title).Contains(wanted)).ToList();
            return candidates.Count == 1 ? candidates[0] : null;
        }
        var ids = attached.Count == 1 ? attached : scope.Documents.Length == 1 ? [scope.Documents[0]] : [];
        return ids.Count == 1 && docs.FirstOrDefault(d => d.Doc == ids[0]) is { Title: not null } hit ? hit : null;
    }

    async Task Propose(Context ctx, Guid conversation, AgentAction action, PolicyDecision decision, Guid? doc, Guid? version,
        JsonObject args, JsonObject preview, int revision, JsonObject settings)
    {
        var minutes = (int)Parameters.Number(settings["agent.proposalMinutes"]!);
        var mode = decision.Outcome == Outcome.Confirm ? "confirm" : "suggest";
        var expires = clock.UtcNow.AddMinutes(minutes);
        var id = await Proposal(ctx, conversation, action, mode, "proposed", doc, version, args, preview, revision, null, expires);
        await db.Space(ctx.Actor.Space, async tx =>
        {
            await tx.Audit(ctx.Actor.Space, ctx.Actor.Account, "agent.action.proposed", $"proposal:{id}",
                new { action = action.Key, mode, document = doc, version, args, policyRevision = revision, reason = decision.Reason });
            return 0;
        });
        await Emit(ctx, "action.proposed", new
        {
            proposal = id, action = action.Key, title = action.Title, mode, args, preview, expiresAt = expires, policyRevision = revision,
            reason = decision.Reason, target = doc is null ? null : new { document = doc, version },
            confirm = mode == "confirm" ? $"/api/app/spaces/{ctx.Actor.Space}/actions/{id}/confirm" : null,
        });
    }

    async Task<Guid> Proposal(Context ctx, Guid conversation, AgentAction action, string mode, string state, Guid? doc, Guid? version,
        JsonObject args, JsonObject preview, int revision, JsonNode? result, DateTimeOffset? expires = null)
    {
        var id = Guid.NewGuid();
        await db.Space(ctx.Actor.Space, tx => tx.Exec(
            "INSERT INTO action_proposal(space,id,conversation,message,action,mode,state,doc,version,args,preview,policy_revision,created_by,expires_at," +
            "decided_by,decided_at,result) VALUES (@s,@i,@c,@m,@x,@o,@st,@d,@v,@ar::jsonb,@p::jsonb,@rv,@a,@e,@db,@da,@r::jsonb)",
            ("s", ctx.Actor.Space), ("i", id), ("c", conversation), ("m", ctx.Reply), ("x", action.Key), ("o", mode), ("st", state),
            ("d", doc), ("v", version), ("ar", args.ToJsonString()), ("p", preview.ToJsonString()), ("rv", revision), ("a", ctx.Actor.Account),
            ("e", expires ?? clock.UtcNow), ("db", state == "executed" ? ctx.Actor.Account : null),
            ("da", state == "executed" ? clock.UtcNow : null), ("r", result?.ToJsonString())));
        return id;
    }

    async Task Denied(Context ctx, AgentAction action, Guid? doc, JsonObject args, int revision, string reason, string mode)
    {
        await db.Space(ctx.Actor.Space, async tx =>
        {
            await tx.Audit(ctx.Actor.Space, ctx.Actor.Account, "agent.action.denied", doc is null ? $"action:{action.Key}" : $"document:{doc}",
                new { action = action.Key, reason, mode, args, policyRevision = revision, risk = action.Risk.ToString().ToLowerInvariant() });
            return 0;
        });
        await Emit(ctx, "action.denied", new { action = action.Key, title = action.Title, reason, mode, document = doc, policyRevision = revision });
    }
}
