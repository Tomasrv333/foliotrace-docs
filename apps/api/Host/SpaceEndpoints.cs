using System.Text.Json;
using System.Text.Json.Nodes;
using FolioTrace.Core;
using Microsoft.AspNetCore.Mvc;

sealed record RequiredPermission(string Name);

sealed record Actor(Guid Account, Guid Space, string Role);

static partial class SpaceEndpoints
{
    /// <summary>
    /// Every space route declares one permission. The filter resolves the caller's membership in
    /// the route's space before the handler runs, so no handler touches data unauthorized.
    /// Non-members get 404 so they cannot probe which spaces exist.
    /// </summary>
    static RouteHandlerBuilder Require(this RouteHandlerBuilder route, string permission) => route
        .WithMetadata(new RequiredPermission(permission))
        .AddEndpointFilter(async (context, next) =>
        {
            var http = context.HttpContext;
            var me = Principal.From(http.User);
            var space = Guid.Parse((string)http.GetRouteValue("space")!);
            var role = await http.RequestServices.GetRequiredService<Db>().Global(tx => tx.Row(
                "SELECT role FROM membership WHERE space=@s AND account=@a", r => r.GetString(0),
                ("s", space), ("a", me.Account)));
            switch (Access.Authorize(role, permission))
            {
                case Decision.NotMember: return Results.Json(new { error = "not_found" }, statusCode: 404);
                case Decision.Forbidden: return Results.Json(new { error = "forbidden", permission }, statusCode: 403);
            }
            http.Items[typeof(Actor)] = new Actor(me.Account, space, role!);
            return await next(context);
        });

    static Actor Actor(this HttpContext http) => (Actor)http.Items[typeof(Actor)]!;

    public static void AssertProtected(WebApplication app)
    {
        var open = ((IEndpointRouteBuilder)app).DataSources.SelectMany(s => s.Endpoints).OfType<RouteEndpoint>()
            .Where(e => e.RoutePattern.RawText!.Contains("{space") && e.Metadata.GetMetadata<RequiredPermission>() is null)
            .Select(e => e.RoutePattern.RawText).ToList();
        if (open.Count > 0) throw new InvalidOperationException("Space routes without permission: " + string.Join(", ", open));
    }

    static IResult Invalid(string error, object? detail = null) =>
        Results.Json(new { error, detail }, statusCode: 422);

    static IResult Conflict(string error) => Results.Json(new { error }, statusCode: 409);

    static IResult NotFound() => Results.Json(new { error = "not_found" }, statusCode: 404);

    public static void Map(RouteGroupBuilder s)
    {
        MapMembers(s);
        MapCatalogs(s);
        MapParameters(s);
        MapLibrary(s);
        MapSources(s);
        MapChat(s);
        MapTraces(s);
        MapIndex(s);
        MapOperations(s);
        MapFolders(s);
        MapCompare(s);
        MapActivity(s);
        ServiceEndpoints.MapClients(s, (route, permission) => route.Require(permission), http => http.Actor());
        s.MapGet("/audit", (HttpContext http, Db db, int? limit) => db.Space(http.Actor().Space, async tx => Results.Ok(await tx.Rows(
            "SELECT e.id, e.at, e.actor, a.email, e.action, e.target, e.detail::text FROM audit_event e " +
            "LEFT JOIN account a ON a.id=e.actor ORDER BY e.id DESC LIMIT @l",
            r => new
            {
                id = r.GetInt64(0), at = r.Time(1), actor = r.GuidOrNull(2), actorEmail = r.StringOrNull(3),
                action = r.GetString(4), target = r.StringOrNull(5), detail = JsonNode.Parse(r.GetString(6)),
            },
            ("l", Math.Clamp(limit ?? 100, 1, 500)))))).Require(Permission.AuditRead);
    }

    static void MapMembers(RouteGroupBuilder s)
    {
        s.MapGet("/members", (HttpContext http, Db db) => db.Space(http.Actor().Space, async tx => Results.Ok(await tx.Rows(
            "SELECT m.account, a.email, a.name, m.role, m.created_at FROM membership m JOIN account a ON a.id=m.account ORDER BY a.email",
            r => new { account = r.GetGuid(0), email = r.GetString(1), name = r.StringOrNull(2), role = r.GetString(3), since = r.Time(4) }))))
            .Require(Permission.MembersRead);

        s.MapPut("/members/{account:guid}", (HttpContext http, Db db, Guid account, RoleRequest body) =>
        {
            var actor = http.Actor();
            if (!Roles.Exists(body.Role)) return Task.FromResult(Invalid("invalid_role"));
            return db.Space(actor.Space, async tx =>
            {
                var current = await tx.Row("SELECT role FROM membership WHERE account=@a FOR UPDATE", r => r.GetString(0), ("a", account));
                if (current is null) return NotFound();
                var owners = await tx.Row("SELECT count(*)::int FROM membership WHERE role='owner'", r => r.GetInt32(0));
                if (Access.CheckMembershipChange(current, body.Role, owners) is { } error) return Conflict(error);
                await tx.Exec("UPDATE membership SET role=@r WHERE account=@a", ("r", body.Role), ("a", account));
                await tx.Audit(actor.Space, actor.Account, "member.role_changed", $"account:{account}", new { from = current, to = body.Role });
                return Results.Ok(new { account, role = body.Role });
            });
        }).Require(Permission.RolesAssign);

        s.MapDelete("/members/{account:guid}", (HttpContext http, Db db, Guid account) =>
        {
            var actor = http.Actor();
            return db.Space(actor.Space, async tx =>
            {
                var current = await tx.Row("SELECT role FROM membership WHERE account=@a FOR UPDATE", r => r.GetString(0), ("a", account));
                if (current is null) return NotFound();
                var owners = await tx.Row("SELECT count(*)::int FROM membership WHERE role='owner'", r => r.GetInt32(0));
                if (Access.CheckMembershipChange(current, null, owners) is { } error) return Conflict(error);
                await tx.Exec("DELETE FROM membership WHERE account=@a", ("a", account));
                await tx.Audit(actor.Space, actor.Account, "member.removed", $"account:{account}", new { role = current });
                return Results.NoContent();
            });
        }).Require(Permission.MembersRemove);

        s.MapGet("/invitations", (HttpContext http, Db db) => db.Space(http.Actor().Space, async tx => Results.Ok(await tx.Rows(
            "SELECT id, email, role, created_at, expires_at, accepted_at, revoked_at FROM invitation ORDER BY created_at DESC",
            r => new
            {
                id = r.GetGuid(0), email = r.GetString(1), role = r.GetString(2), createdAt = r.Time(3), expiresAt = r.Time(4),
                state = !r.IsDBNull(6) ? "revoked" : !r.IsDBNull(5) ? "accepted" : r.Time(4) <= DateTimeOffset.UtcNow ? "expired" : "pending",
            }))))
            .Require(Permission.MembersInvite);

        s.MapPost("/invitations", (HttpContext http, Db db, FolioOptions options, IClock clock, InviteRequest body) =>
        {
            var actor = http.Actor();
            if (!Invitations.LooksLikeEmail(body.Email)) return Task.FromResult(Invalid("invalid_email"));
            if (!Roles.Exists(body.Role)) return Task.FromResult(Invalid("invalid_role"));
            if (body.Role == Roles.Owner && actor.Role != Roles.Owner) return Task.FromResult(Results.Json(new { error = "forbidden" }, statusCode: 403));
            var days = body.Days ?? Invitations.DefaultLifetime.TotalDays;
            if (days <= 0 || days > Invitations.MaxLifetime.TotalDays) return Task.FromResult(Invalid("invalid_days"));
            return db.Space(actor.Space, async tx =>
            {
                var (token, hash) = Tokens.New();
                var id = Guid.NewGuid();
                var expires = clock.UtcNow.AddDays(days);
                var email = Invitations.NormalizeEmail(body.Email!);
                await tx.Exec("INSERT INTO invitation(space,id,token_sha256,email,role,created_by,expires_at) VALUES (@s,@i,@h,@e,@r,@a,@x)",
                    ("s", actor.Space), ("i", id), ("h", hash), ("e", email), ("r", body.Role), ("a", actor.Account), ("x", expires));
                await tx.Audit(actor.Space, actor.Account, "invitation.created", $"invitation:{id}", new { email, role = body.Role, expiresAt = expires });
                // The token is shown once; only its hash is stored.
                return Results.Json(new { id, email, role = body.Role, expiresAt = expires, token, url = $"{options.Origin}/invitacion#{token}" }, statusCode: 201);
            });
        }).Require(Permission.MembersInvite);

        s.MapDelete("/invitations/{id:guid}", (HttpContext http, Db db, Guid id) =>
        {
            var actor = http.Actor();
            return db.Space(actor.Space, async tx =>
            {
                var changed = await tx.Exec("UPDATE invitation SET revoked_at=now() WHERE id=@i AND revoked_at IS NULL AND accepted_at IS NULL", ("i", id));
                if (changed == 0) return NotFound();
                await tx.Audit(actor.Space, actor.Account, "invitation.revoked", $"invitation:{id}");
                return Results.NoContent();
            });
        }).Require(Permission.MembersInvite);
    }

    static void MapCatalogs(RouteGroupBuilder s)
    {
        s.MapGet("/catalogs", (HttpContext http, Db db) => db.Space(http.Actor().Space, async tx =>
        {
            var rows = await tx.Rows("SELECT catalog, key, label, active, sort, parent FROM catalog_entry ORDER BY catalog, sort, key",
                r => (Catalog: r.GetString(0), Entry: new CatalogEntry(r.GetString(1), r.GetString(2), r.GetBoolean(3), r.GetInt32(4), r.StringOrNull(5))));
            return Results.Ok(Catalogs.Names.Select(c => new
            {
                key = c.Key, name = c.Value, entries = rows.Where(r => r.Catalog == c.Key).Select(r => r.Entry),
            }));
        })).Require(Permission.CatalogsRead);

        s.MapPut("/catalogs/{catalog}/{key}", (HttpContext http, Db db, string catalog, string key, CatalogRequest body) =>
        {
            var actor = http.Actor();
            if (!Catalogs.Exists(catalog)) return Task.FromResult(NotFound());
            var parent = string.IsNullOrEmpty(body.Parent) ? null : body.Parent;
            var entry = new CatalogEntry(key, body.Label?.Trim() ?? "", body.Active ?? true, body.Sort ?? 0, parent);
            if (Catalogs.Validate(entry) is { } error) return Task.FromResult(Invalid("invalid_" + error));
            if (parent is not null && catalog != "folders") return Task.FromResult(Invalid("invalid_parent"));
            return db.Space(actor.Space, async tx =>
            {
                var before = await tx.Row("SELECT label, active, sort, parent FROM catalog_entry WHERE catalog=@c AND key=@k FOR UPDATE",
                    r => new { label = r.GetString(0), active = r.GetBoolean(1), sort = r.GetInt32(2), parent = r.StringOrNull(3) }, ("c", catalog), ("k", key));
                if (catalog == "folders")
                {
                    // U1: the tree is checked under a lock so two concurrent changes cannot form a cycle.
                    await tx.Exec("SELECT pg_advisory_xact_lock(hashtext('folders:' || @s))", ("s", actor.Space.ToString()));
                    var tree = await FolderTree(tx);
                    tree[key] = null;
                    if (Folders.CheckParent(key, parent, tree) is { } invalid) return Invalid(invalid);
                }
                await tx.Exec("INSERT INTO catalog_entry(space,catalog,key,label,active,sort,parent) VALUES (@s,@c,@k,@l,@a,@o,@p) " +
                              "ON CONFLICT (space,catalog,key) DO UPDATE SET label=@l, active=@a, sort=@o, parent=@p, updated_at=now()",
                    ("s", actor.Space), ("c", catalog), ("k", key), ("l", entry.Label), ("a", entry.Active), ("o", entry.Sort), ("p", parent));
                await tx.Audit(actor.Space, actor.Account, before is null ? "catalog.created" : "catalog.updated", $"{catalog}:{key}",
                    new { before, after = entry });
                return Results.Ok(entry);
            });
        }).Require(Permission.CatalogsWrite);
    }

    static void MapParameters(RouteGroupBuilder s)
    {
        s.MapGet("/parameters", (HttpContext http, Db db) => db.Space(http.Actor().Space, async tx =>
        {
            var revisions = await tx.Rows(
                "SELECT p.number, p.state, p.settings::text, p.based_on, a.email, p.created_at, b.email, p.published_at FROM parameter_revision p " +
                "LEFT JOIN account a ON a.id=p.created_by LEFT JOIN account b ON b.id=p.published_by ORDER BY p.number DESC",
                r => new
                {
                    number = r.GetInt32(0), state = r.GetString(1), settings = JsonNode.Parse(r.GetString(2)),
                    basedOn = r.IsDBNull(3) ? (int?)null : r.GetInt32(3), createdBy = r.StringOrNull(4), createdAt = r.Time(5),
                    publishedBy = r.StringOrNull(6), publishedAt = r.TimeOrNull(7),
                });
            var published = revisions.FirstOrDefault(r => r.state == "published");
            return Results.Ok(new
            {
                definitions = Parameters.Definitions.Select(d => new
                {
                    d.Key, d.Title, d.Effect, kind = d.Kind.ToString().ToLowerInvariant(), d.Default,
                    min = d.Kind is ParameterKind.Integer or ParameterKind.Number ? d.Min : (double?)null,
                    max = d.Kind is ParameterKind.Integer or ParameterKind.Number ? d.Max : (double?)null,
                    d.Choices, maxLength = d.Kind == ParameterKind.Text ? d.MaxLength : (int?)null,
                }),
                active = new { number = published?.number ?? 0, settings = published?.settings ?? Parameters.Defaults() },
                draft = revisions.FirstOrDefault(r => r.state == "draft"),
                history = revisions.Where(r => r.state != "draft"),
            });
        })).Require(Permission.ParametersRead);

        s.MapPut("/parameters/draft", (HttpContext http, Db db, DraftRequest body) =>
        {
            var actor = http.Actor();
            var (settings, errors) = Parameters.Validate(body.Settings);
            if (errors.Count > 0) return Task.FromResult(Invalid("invalid_parameters", errors));
            return db.Space(actor.Space, async tx =>
            {
                await tx.Exec("SELECT pg_advisory_xact_lock(hashtext('parameters:' || @s))", ("s", actor.Space.ToString()));
                var active = await ActiveNumber(tx);
                if (body.BasedOn != active) return Conflict("stale_revision");
                var draft = await tx.Row("SELECT number FROM parameter_revision WHERE state='draft'", r => r.GetInt32(0));
                int number;
                if (draft != 0)
                {
                    number = draft;
                    await tx.Exec("UPDATE parameter_revision SET settings=@v::jsonb, based_on=@b, created_by=@a, created_at=now() WHERE number=@n",
                        ("v", settings.ToJsonString()), ("b", active), ("a", actor.Account), ("n", number));
                }
                else
                {
                    number = await NextNumber(tx);
                    await tx.Exec("INSERT INTO parameter_revision(space,number,state,settings,based_on,created_by) VALUES (@s,@n,'draft',@v::jsonb,@b,@a)",
                        ("s", actor.Space), ("n", number), ("v", settings.ToJsonString()), ("b", active), ("a", actor.Account));
                }
                await tx.Audit(actor.Space, actor.Account, "parameters.draft_saved", $"parameters:{number}", new { basedOn = active, settings });
                return Results.Ok(new { number, basedOn = active, settings });
            });
        }).Require(Permission.ParametersWrite);

        s.MapPost("/parameters/publish", (HttpContext http, Db db, PublishRequest body) =>
        {
            var actor = http.Actor();
            return db.Space(actor.Space, async tx =>
            {
                await tx.Exec("SELECT pg_advisory_xact_lock(hashtext('parameters:' || @s))", ("s", actor.Space.ToString()));
                var draft = await tx.Row("SELECT number, based_on, settings::text FROM parameter_revision WHERE state='draft'",
                    r => (Number: r.GetInt32(0), BasedOn: r.GetInt32(1), Settings: r.GetString(2)));
                if (draft.Number == 0 || draft.Number != body.Draft) return Conflict("no_such_draft");
                var active = await ActiveNumber(tx);
                if (draft.BasedOn != active) return Conflict("stale_revision");
                // Re-validate at publish time: definitions may have changed since the draft was saved.
                var (_, errors) = Parameters.Validate(JsonNode.Parse(draft.Settings)!.AsObject());
                if (errors.Count > 0) return Invalid("invalid_parameters", errors);
                await tx.Exec("UPDATE parameter_revision SET state='retired' WHERE state='published'");
                await tx.Exec("UPDATE parameter_revision SET state='published', published_by=@a, published_at=now() WHERE number=@n",
                    ("a", actor.Account), ("n", draft.Number));
                await tx.Audit(actor.Space, actor.Account, "parameters.published", $"parameters:{draft.Number}", new { previous = active });
                return Results.Ok(new { number = draft.Number, previous = active });
            });
        }).Require(Permission.ParametersPublish);

        s.MapPost("/parameters/rollback", (HttpContext http, Db db, RollbackRequest body) =>
        {
            var actor = http.Actor();
            return db.Space(actor.Space, async tx =>
            {
                await tx.Exec("SELECT pg_advisory_xact_lock(hashtext('parameters:' || @s))", ("s", actor.Space.ToString()));
                var active = await ActiveNumber(tx);
                if (body.Current != active) return Conflict("stale_revision");
                string? settings = body.To == 0
                    ? Parameters.Defaults().ToJsonString()
                    : await tx.Row("SELECT settings::text FROM parameter_revision WHERE number=@n AND state<>'draft'", r => r.GetString(0), ("n", body.To));
                if (settings is null || body.To == active) return NotFound();
                var number = await NextNumber(tx);
                await tx.Exec("UPDATE parameter_revision SET state='retired' WHERE state='published'");
                await tx.Exec("INSERT INTO parameter_revision(space,number,state,settings,based_on,created_by,published_by,published_at) " +
                              "VALUES (@s,@n,'published',@v::jsonb,@b,@a,@a,now())",
                    ("s", actor.Space), ("n", number), ("v", settings), ("b", body.To), ("a", actor.Account));
                await tx.Audit(actor.Space, actor.Account, "parameters.rolled_back", $"parameters:{number}", new { previous = active, restored = body.To });
                return Results.Ok(new { number, restored = body.To });
            });
        }).Require(Permission.ParametersPublish);
    }

    static async Task<int> ActiveNumber(Tx tx) =>
        await tx.Row("SELECT number FROM parameter_revision WHERE state='published'", r => r.GetInt32(0));

    static async Task<int> NextNumber(Tx tx) =>
        await tx.Row("SELECT coalesce(max(number),0)+1 FROM parameter_revision", r => r.GetInt32(0));

    /// <summary>Settings in force for the space, as stored by the last publish.</summary>
    public static async Task<(int Number, JsonObject Settings)> ActiveSettings(Tx tx)
    {
        var row = await tx.Row("SELECT number, settings::text FROM parameter_revision WHERE state='published'",
            r => (r.GetInt32(0), r.GetString(1)));
        return row.Item2 is null ? (0, Parameters.Defaults()) : (row.Item1, Parameters.Validate(JsonNode.Parse(row.Item2)!.AsObject()).Settings);
    }

    static void MapLibrary(RouteGroupBuilder s)
    {
        MapUploads(s);
        MapTrash(s);

        // Rows show the active (ready) revision and the state of the latest one, so an import in
        // progress or failed is visible. Documents whose only version was rejected are hidden.
        // U1: `folder` filters by a folder key (with `deep=true`, its whole subtree) or `_none` for
        // documents outside every folder.
        s.MapGet("/documents", (HttpContext http, Db db, string? source, string? tag, string? folder, bool? deep) =>
        {
            if (source is not null && source != "library" && !Guid.TryParse(source, out _)) return Task.FromResult(Invalid("invalid_source"));
            return db.Space(http.Actor().Space, async tx =>
            {
            var folders = await FolderFilter(tx, folder, deep);
            return Results.Ok(await tx.Rows(
            "SELECT d.id, d.title, d.active_version, av.label, av.created_at, " +
            "(SELECT count(*)::int FROM document_version x WHERE x.space=d.space AND x.doc=d.id AND x.state<>'rejected'), " +
            "lv.id, lv.label, lv.state, lv.created_at, lj.id, lj.state, lj.last_error, coalesce(av.format, lv.format), lv.format, " +
            OriginColumns + ", d.folder, (SELECT coalesce(array_agg(t.tag ORDER BY t.tag), '{}') FROM document_tag t WHERE t.space=d.space AND t.doc=d.id) " +
            "FROM document d LEFT JOIN document_version av ON av.space=d.space AND av.doc=d.id AND av.id=d.active_version " +
            "LEFT JOIN LATERAL (SELECT id, label, state, created_at, format FROM document_version x WHERE x.space=d.space AND x.doc=d.id " +
            "AND x.state<>'rejected' ORDER BY x.created_at DESC, x.id LIMIT 1) lv ON true " +
            "LEFT JOIN LATERAL (SELECT id, state, last_error FROM ingestion_job j WHERE j.space=d.space AND j.doc=d.id AND j.version=lv.id " +
            "ORDER BY j.created_at DESC LIMIT 1) lj ON true " + OriginJoin + " WHERE lv.id IS NOT NULL AND d.deleted_at IS NULL " + OriginFilter +
            "AND (@tag::text IS NULL OR EXISTS (SELECT 1 FROM document_tag t WHERE t.space=d.space AND t.doc=d.id AND t.tag=@tag::text)) " +
            "AND (NOT @unfiled OR d.folder IS NULL) AND (@folders::text[] IS NULL OR d.folder = ANY(@folders::text[])) ORDER BY d.title, d.id",
            r => new
            {
                id = r.GetGuid(0), title = r.GetString(1), activeVersion = r.GuidOrNull(2), label = r.StringOrNull(3),
                updatedAt = r.TimeOrNull(4) ?? r.TimeOrNull(9), versions = r.GetInt32(5), source = r.StringOrNull(OriginAt + 2) ?? "Biblioteca propia",
                format = r.GetString(13), origin = Origin(r, OriginAt),
                folder = r.StringOrNull(OriginAt + OriginColumnsCount), tags = r.GetFieldValue<string[]>(OriginAt + OriginColumnsCount + 1),
                latest = new
                {
                    version = r.GetGuid(6), label = r.StringOrNull(7), state = r.GetString(8),
                    job = r.GuidOrNull(10), jobState = r.StringOrNull(11), error = r.StringOrNull(12), format = r.GetString(14),
                },
            }, ("src", source), ("tag", tag), ("unfiled", folder == Folders.Unfiled), ("folders", folders)));
            });
        })
            .Require(Permission.DocumentsRead);

        // Retrieval runs only after the permission filter, inside an RLS transaction for this space,
        // and the SQL names the space again. Three independent layers keep fragments in their space.
        // H3: exact vector search with the configured model (chosen in evals/h3/umbrales.json), at
        // most two fragments per page so one page cannot fill the evidence budget.
        s.MapGet("/search", (HttpContext http, Db db, EmbedderSet embedders, string? q, string? source) =>
            Search(db, embedders, http.Actor().Space, q, source, http.RequestAborted)).Require(Permission.DocumentsRead);

        s.MapGet("/citations/{fragment:guid}", (HttpContext http, Db db, Guid fragment, Guid document, Guid version) =>
            db.Space(http.Actor().Space, async tx =>
            {
                var row = await tx.Row(
                    "SELECT f.space, f.doc, f.version, f.id, f.page, f.location::text, f.body, d.title, v.label, v.format, " + OriginColumns + ", " +
                    "(SELECT (i.result->'provenance')::text FROM source_import i WHERE i.space=f.space AND i.doc=f.doc AND i.version=f.version " +
                    "ORDER BY i.created_at LIMIT 1) FROM fragment f " +
                    "JOIN document d ON d.space=f.space AND d.id=f.doc JOIN document_version v ON v.space=f.space AND v.doc=f.doc AND v.id=f.version " +
                    OriginJoin + " WHERE f.space=@s AND f.doc=@d AND f.version=@v AND f.id=@f AND d.deleted_at IS NULL",
                    r => new
                    {
                        citation = Citation(r.GetGuid(0), r.GetGuid(1), r.GetGuid(2), r.GetGuid(3), r.GetInt32(4), r.GetString(5)),
                        pageSize = JsonNode.Parse(r.GetString(5))!["pageSize"], text = r.GetString(6), title = r.GetString(7),
                        label = r.StringOrNull(8), format = r.GetString(9), origin = Origin(r, 10),
                        // Provenance of the cited version (null for the own library).
                        provenance = r.StringOrNull(OriginColumnsCount + 10) is { } p ? JsonNode.Parse(p) : null,
                        file = $"/api/app/spaces/{r.GetGuid(0)}/documents/{r.GetGuid(1)}/versions/{r.GetGuid(2)}/file",
                        // What a person opens to see the region: the PDF, the DOCX rendition or the image page.
                        // A sheet has no view; its cells travel in the citation.
                        view = r.GetString(9) == "xlsx" ? null
                            : $"/api/app/spaces/{r.GetGuid(0)}/documents/{r.GetGuid(1)}/versions/{r.GetGuid(2)}/view?page={r.GetInt32(4)}",
                    },
                    ("s", http.Actor().Space), ("d", document), ("v", version), ("f", fragment));
                return row is null ? NotFound() : Results.Ok(row);
            })).Require(Permission.DocumentsRead);

        s.MapGet("/documents/{document:guid}/versions/{version:guid}/file",
            (HttpContext http, Db db, FolioOptions options, Guid document, Guid version) =>
            db.Space(http.Actor().Space, async tx =>
            {
                var row = await tx.Row(
                    "SELECT object_key, sha256, format, content_type, filename FROM document_version WHERE space=@s AND doc=@d AND id=@v AND state='ready' " + NotInTrash,
                    r => (Key: r.GetString(0), Sha: r.GetString(1), Format: r.GetString(2), Type: r.StringOrNull(3), Name: r.StringOrNull(4)),
                    ("s", http.Actor().Space), ("d", document), ("v", version));
                if (row.Key is null) return NotFound();
                if (Served(options, row.Key) is not { } path) return NotFound();
                Private(http, row.Sha);
                // Only PDF opens inline. Office files and images are downloaded; their view is /view.
                if (row.Format == "pdf") return Results.File(path, Uploads.PdfType, enableRangeProcessing: true);
                return Results.File(path, row.Type ?? "application/octet-stream", DownloadName(row.Name, row.Key), enableRangeProcessing: true);
            })).Require(Permission.DocumentsRead);

        // The fixed view a citation opens: the original PDF, the stored DOCX rendition (never
        // re-rendered) or one upright PNG per image page. Spreadsheets have none.
        s.MapGet("/documents/{document:guid}/versions/{version:guid}/view",
            (HttpContext http, Db db, FolioOptions options, Guid document, Guid version, int? page) =>
            db.Space(http.Actor().Space, async tx =>
            {
                var row = await tx.Row(
                    "SELECT object_key, sha256, format, view_key, view_sha256, coalesce(pages,0) FROM document_version " +
                    "WHERE space=@s AND doc=@d AND id=@v AND state='ready' " + NotInTrash,
                    r => (Key: r.GetString(0), Sha: r.GetString(1), Format: r.GetString(2), View: r.StringOrNull(3),
                          ViewSha: r.StringOrNull(4), Pages: r.GetInt32(5)),
                    ("s", http.Actor().Space), ("d", document), ("v", version));
                if (row.Key is null) return NotFound();
                switch (row.Format)
                {
                    case "pdf" when Served(options, row.Key) is { } pdf:
                        Private(http, row.Sha);
                        return Results.File(pdf, Uploads.PdfType, enableRangeProcessing: true);
                    case "docx" when row.View is not null && Served(options, row.View) is { } rendition:
                        Private(http, row.ViewSha!);
                        return Results.File(rendition, Uploads.PdfType, enableRangeProcessing: true);
                    case "image" when row.View is not null:
                        var n = page ?? 1;
                        if (n < 1 || n > row.Pages) return NotFound();
                        if (Served(options, $"{row.View}{n}.png") is not { } png) return NotFound();
                        Private(http, $"{row.ViewSha}-{n}");
                        return Results.File(png, "image/png");
                    default:
                        return NotFound();
                }
            })).Require(Permission.DocumentsRead);
    }

    /// <summary>Files of a document in the trash are not served (the document is hidden, not gone).</summary>
    const string NotInTrash = "AND NOT EXISTS (SELECT 1 FROM document t WHERE t.space=@s AND t.id=@d AND t.deleted_at IS NOT NULL)";

    // Origin of a document: the source item and connection it was imported from, or the own library.
    const string OriginColumns = "si.connection, sc.provider, sc.alias, sc.state, si.availability, si.link, si.last_imported_at, si.external_id";
    const int OriginColumnsCount = 8;
    const int OriginAt = 15;
    const string OriginJoin = "LEFT JOIN source_item si ON si.space=d.space AND si.doc=d.id " +
                              "LEFT JOIN source_connection sc ON sc.space=si.space AND sc.id=si.connection ";
    const string OriginFilter = "AND (@src::text IS NULL OR (@src::text='library' AND si.doc IS NULL) OR si.connection::text=@src::text) ";

    static DocumentOrigin Origin(Npgsql.NpgsqlDataReader r, int at) => r.IsDBNull(at)
        ? new DocumentOrigin("library", null, null, "Biblioteca propia", null, null, null, null, null)
        : new DocumentOrigin(r.GetString(at + 1), r.GetGuid(at), r.GetString(at + 1), r.GetString(at + 2), r.GetString(at + 3),
            r.GetString(at + 4), r.StringOrNull(at + 5), r.TimeOrNull(at + 6), r.GetString(at + 7));

    /// <summary>Full path of a stored object if it is inside the objects folder and exists.</summary>
    static string? Served(FolioOptions options, string key)
    {
        var path = Path.GetFullPath(Path.Combine(options.Objects, key));
        return path.StartsWith(options.Objects + Path.DirectorySeparatorChar) && File.Exists(path) ? path : null;
    }

    static void Private(HttpContext http, string etag)
    {
        http.Response.Headers.CacheControl = "private, no-store";
        http.Response.Headers.XContentTypeOptions = "nosniff";
        http.Response.Headers.ContentSecurityPolicy = "sandbox";
        http.Response.Headers.ETag = $"\"{etag}\"";
    }

    /// <summary>Download name from the uploaded name, limited to safe characters; the key's extension otherwise.</summary>
    static string DownloadName(string? filename, string key)
    {
        var extension = Path.GetExtension(key);
        var name = new string((filename ?? "").Where(c => char.IsLetterOrDigit(c) || c is ' ' or '-' or '_' or '.').ToArray()).Trim();
        return name.Length is > 0 and <= 120 && name.EndsWith(extension, StringComparison.OrdinalIgnoreCase) ? name : "documento" + extension;
    }

    /// <summary>Library search, shared by the web route and the external API (/api/v1/search).</summary>
    /// <summary>Search of the app and of /api/v1 (kind api.search), timed into the space's operation metrics (O2).</summary>
    internal static Task<IResult> Search(Db db, EmbedderSet embedders, Guid space, string? q, string? source, CancellationToken aborted, string kind = "search") =>
        OperationStats.Timed(db, space, kind, aborted, found => SearchCore(db, embedders, space, q, source, aborted, found));

    static async Task<IResult> SearchCore(Db db, EmbedderSet embedders, Guid space, string? q, string? source, CancellationToken aborted, Action<bool> found)
    {
        if (q is null || q.Trim().Length is 0 or > 500) return Invalid("invalid_query");
        if (source is not null && source != "library" && !Guid.TryParse(source, out _)) return Invalid("invalid_source");
        var model = await ActiveModel(db, embedders, space);
        if (embedders.Get(model) is not { } embedder) return Results.Json(new { error = "index_model_unavailable", model }, statusCode: 503);
        var tokens = LexicalHashEmbedder.Tokens(q);
        float[] embedded;
        try
        {
            embedded = tokens.Count == 0 ? [] : await embedder.EmbedQueryAsync(q, aborted);
        }
        catch (Exception e) when (e is HttpRequestException or TaskCanceledException && !aborted.IsCancellationRequested)
        {
            return Results.Json(new { error = "embedder_unavailable" }, statusCode: 503);
        }
        return await db.Space(space, async tx =>
        {
            var (revision, settings) = await ActiveSettings(tx);
            var topK = (int)Parameters.Number(settings["retrieval.topK"]!);
            var minSimilarity = EmbedderSet.EffectiveFloor(Parameters.Number(settings["retrieval.minSimilarity"]!), model);
            var vector = "[" + string.Join(",", embedded.Select(v => v.ToString("F6", System.Globalization.CultureInfo.InvariantCulture))) + "]";
            if (tokens.Count > 0) await tx.Exec(VectorQuery.Session);
            // R3: served by the model's HNSW index (VectorQuery, infra/018.sql).
            var hits = tokens.Count == 0 ? [] : await tx.Rows(
                "SELECT c.space, c.doc, c.version, c.id, c.page, c.location, c.body, d.title, v.label, 1 - c.distance, " +
                OriginColumns + " FROM (" + VectorQuery.Nearest(embedder.Name, embedded.Length, visibleFilter: VectorQuery.OriginFilter) + ") c " +
                "JOIN document d ON d.space=c.space AND d.id=c.doc " +
                "JOIN document_version v ON v.space=c.space AND v.doc=c.doc AND v.id=c.version " + OriginJoin +
                " ORDER BY c.distance, c.id",
                r => new
                {
                    page = (r.GetGuid(1), r.GetGuid(2), r.GetInt32(4)),
                    hit = new
                    {
                        citation = Citation(r.GetGuid(0), r.GetGuid(1), r.GetGuid(2), r.GetGuid(3), r.GetInt32(4), r.GetString(5)),
                        text = r.GetString(6), title = r.GetString(7), label = r.StringOrNull(8), similarity = Math.Round(r.GetDouble(9), 4),
                        origin = Origin(r, 10),
                    },
                },
                ("q", vector), ("s", space), ("k", topK * 3), ("src", source));
            var results = hits.Where(h => h.hit.similarity >= minSimilarity)
                .GroupBy(h => h.page).SelectMany(g => g.Take(2)).Select(h => h.hit)
                .OrderByDescending(h => h.similarity).Take(topK).ToList();
            found(results.Count > 0);
            return Results.Ok(new
            {
                query = q, scope = source is null ? "space" : "source", source,
                parameters = new { revision, topK, minSimilarity, embedder = embedder.Name, method = "vector" },
                insufficient = results.Count == 0, results,
            });
        });
    }

    /// <summary>
    /// R1: the model a space answers with (index_state), or the instance default for a space
    /// that has no index yet. Questions must be embedded with the same model as its fragments.
    /// </summary>
    internal static async Task<string> ActiveModel(Db db, EmbedderSet embedders, Guid space) =>
        await db.Space(space, tx => tx.Row("SELECT model FROM index_state WHERE space=@s", r => r.GetString(0), ("s", space)))
        ?? embedders.Default.Name;

    /// <summary>
    /// Citation contract (contracts/citation.json): space, document, version, fragment, page and
    /// region, plus the anchors a format adds (unit, source block, sheet and range, OCR).
    /// </summary>
    static object Citation(Guid space, Guid doc, Guid version, Guid fragment, int page, string location)
    {
        var loc = JsonNode.Parse(location)!.AsObject();
        var region = loc["region"]!.AsArray().Select(n => n!.GetValue<double>()).ToArray();
        var citation = new JsonObject
        {
            ["workspace"] = space.ToString(), ["document"] = doc.ToString(), ["version"] = version.ToString(),
            ["fragment"] = fragment.ToString(), ["page"] = page, ["region"] = new JsonArray([.. region.Select(v => (JsonNode)v)]),
        };
        foreach (var key in CitationAnchors)
            if (loc[key] is { } value) citation[key] = value.DeepClone();
        return citation;
    }

    static readonly string[] CitationAnchors = ["unit", "source", "kind", "sheet", "range", "cells", "formulas", "table", "ocr", "confidence", "continues", "repeats", "image", "approximate"];
}

/// <summary>
/// Where a document comes from. Connection state and item availability tell whether the original is
/// still reachable; the copy in the library stays usable either way.
/// </summary>
sealed record DocumentOrigin(string Kind, Guid? Connection, string? Provider, string Name, string? ConnectionState,
    string? Availability, string? Link, DateTimeOffset? ImportedAt, string? Item);

record RoleRequest(string? Role);
record InviteRequest(string? Email, string? Role, double? Days);
record CatalogRequest(string? Label, bool? Active, int? Sort, string? Parent);
record DraftRequest(int BasedOn, JsonObject? Settings);
record PublishRequest(int Draft);
record RollbackRequest(int To, int Current);
