using System.Diagnostics.Metrics;
using System.Text;
using FolioTrace.Core;

sealed record RequiredScope(string Name);

/// <summary>A service identity authenticated by a bearer token of the external API.</summary>
sealed record ServiceCaller(Guid Space, Guid Client, IReadOnlyList<string> Scopes);

/// <summary>Settings of the external API (Folio:Api:*).</summary>
sealed record ApiOptions(string Audience, TimeSpan TokenLifetime, int RequestsPerMinute, int TokensPerMinute, TimeSpan RotationGrace)
{
    public static ApiOptions From(IConfiguration config) => new(
        config["Folio:Api:Audience"] ?? "foliotrace-api-v1",
        TimeSpan.FromMinutes(config.GetValue("Folio:Api:TokenMinutes", 10)),
        config.GetValue("Folio:Api:RequestsPerMinute", 120),
        config.GetValue("Folio:Api:TokensPerMinute", 10),
        TimeSpan.FromHours(config.GetValue("Folio:Api:RotationGraceHours", 24.0)));
}

/// <summary>
/// H5 external API. A service client (one space, scopes, rotated secret) obtains a short-lived
/// opaque bearer token with OAuth 2.0 client credentials and reads /api/v1. Cookies are never
/// accepted here, so browser sessions cannot be replayed against it. Every query runs in the
/// client's space through Db.Space (RLS), like the web routes. Error codes are stable strings.
/// </summary>
static class ServiceEndpoints
{
    static readonly Meter Meter = new("FolioTrace");
    static readonly Counter<long> TokenRequests = Meter.CreateCounter<long>("folio.api.v1.tokens", description: "Token requests by outcome");
    static readonly Counter<long> Calls = Meter.CreateCounter<long>("folio.api.v1.requests", description: "External API requests by route and status");

    static IResult Error(int status, string error, string? description = null) =>
        Results.Json(new { error, error_description = description }, statusCode: status);

    public static void Map(WebApplication app)
    {
        var v1 = app.MapGroup("/api/v1");
        v1.MapPost("/oauth/token", Token).DisableAntiforgery();

        v1.MapGet("/documents", (HttpContext http, Db db, int? limit, string? cursor) =>
        {
            var caller = http.Caller();
            if (!Cursor.TryDecode(cursor, out var after)) return Task.FromResult(Error(400, "invalid_cursor"));
            var take = Math.Clamp(limit ?? 50, 1, 200);
            return db.Space(caller.Space, async tx =>
            {
                var rows = await tx.Rows(DocumentSql + " AND (@after::uuid IS NULL OR d.id > @after::uuid) ORDER BY d.id LIMIT @l",
                    Document, ("s", caller.Space), ("after", after), ("l", take + 1));
                var page = rows.Take(take).ToList();
                return Results.Ok(new { items = page, nextCursor = rows.Count > take ? Cursor.Encode(page[^1].Id) : null });
            });
        }).RequireScope(ServiceScopes.DocumentsRead);

        v1.MapGet("/documents/{document:guid}", (HttpContext http, Db db, Guid document) =>
        {
            var caller = http.Caller();
            return db.Space(caller.Space, async tx =>
            {
                var doc = await tx.Row(DocumentSql + " AND d.id=@d", Document, ("s", caller.Space), ("d", document));
                if (doc is null) return Error(404, "not_found");
                var versions = await tx.Rows(
                    "SELECT id, label, format, created_at, sha256, size FROM document_version WHERE space=@s AND doc=@d AND state='ready' " +
                    "ORDER BY created_at DESC, id",
                    r => new
                    {
                        id = r.GetGuid(0), label = r.StringOrNull(1), format = r.StringOrNull(2), createdAt = r.Time(3),
                        sha256 = r.GetString(4).Trim(), size = r.IsDBNull(5) ? (long?)null : r.GetInt64(5),
                    },
                    ("s", caller.Space), ("d", document));
                return Results.Ok(new { document = doc, versions });
            });
        }).RequireScope(ServiceScopes.DocumentsRead);

        v1.MapPost("/search", (HttpContext http, Db db, EmbedderSet embedders, SearchRequest? body) =>
            body is null ? Task.FromResult(Error(400, "invalid_request"))
            : SpaceEndpoints.Search(db, embedders, http.Caller().Space, body.Query, body.Source, http.RequestAborted, "api.search"))
            .RequireScope(ServiceScopes.SearchQuery);

        // Unknown /api/v1 paths answer with the same error shape.
        v1.MapFallback(() => Error(404, "not_found"));

        var open = ((IEndpointRouteBuilder)app).DataSources.SelectMany(s => s.Endpoints).OfType<RouteEndpoint>()
            .Where(e => e.RoutePattern.RawText!.StartsWith("/api/v1/") && !e.RoutePattern.RawText.StartsWith("/api/v1/oauth/")
                && !e.RoutePattern.RawText.Contains("{*") && e.Metadata.GetMetadata<RequiredScope>() is null)
            .Select(e => e.RoutePattern.RawText).ToList();
        if (open.Count > 0) throw new InvalidOperationException("External routes without scope: " + string.Join(", ", open));
    }

    const string DocumentSql =
        "SELECT d.id, d.title, d.folder, v.id, v.label, v.format, v.created_at, " +
        "(SELECT count(*)::int FROM document_version x WHERE x.space=d.space AND x.doc=d.id AND x.state='ready'), " +
        "(SELECT coalesce(array_agg(t.tag ORDER BY t.tag), '{}') FROM document_tag t WHERE t.space=d.space AND t.doc=d.id), " +
        "sc.provider, sc.alias FROM document d " +
        "JOIN document_version v ON v.space=d.space AND v.doc=d.id AND v.id=d.active_version AND v.state='ready' " +
        "LEFT JOIN source_item si ON si.space=d.space AND si.doc=d.id " +
        "LEFT JOIN source_connection sc ON sc.space=si.space AND sc.id=si.connection WHERE d.space=@s AND d.deleted_at IS NULL";

    static V1Document Document(Npgsql.NpgsqlDataReader r) => new(
        r.GetGuid(0), r.GetString(1), r.StringOrNull(2),
        new V1Version(r.GetGuid(3), r.StringOrNull(4), r.StringOrNull(5), r.Time(6)), r.GetInt32(7),
        r.GetFieldValue<string[]>(8), r.IsDBNull(9) ? new V1Origin("library", "Biblioteca propia") : new V1Origin(r.GetString(9), r.GetString(10)));

    static async Task<IResult> Token(HttpContext http, Db db, ApiOptions api, Quota quota, IClock clock)
    {
        if (!http.Request.HasFormContentType) { TokenRequests.Add(1, new KeyValuePair<string, object?>("outcome", "invalid_request")); return Error(400, "invalid_request", "form body required"); }
        var form = await http.Request.ReadFormAsync(http.RequestAborted);
        string? id = form["client_id"], secret = form["client_secret"];
        // HTTP Basic (RFC 6749 §2.3.1) is accepted as well as the form fields.
        if (http.Request.Headers.Authorization.ToString() is { } header && header.StartsWith("Basic ", StringComparison.OrdinalIgnoreCase))
        {
            try
            {
                var pair = Encoding.UTF8.GetString(Convert.FromBase64String(header[6..].Trim()));
                var i = pair.IndexOf(':');
                if (i > 0) (id, secret) = (Uri.UnescapeDataString(pair[..i]), Uri.UnescapeDataString(pair[(i + 1)..]));
            }
            catch (FormatException) { }
        }
        IResult Fail(int status, string error, string? description = null)
        {
            TokenRequests.Add(1, new KeyValuePair<string, object?>("outcome", error));
            if (status == 401) http.Response.Headers.WWWAuthenticate = "Basic realm=\"foliotrace\"";
            return Error(status, error, description);
        }
        if (form["grant_type"] != "client_credentials") return Fail(400, "unsupported_grant_type");
        if (!Guid.TryParse(id, out var client) || secret is not { Length: > 0 and < 200 }) return Fail(401, "invalid_client");
        if (!quota.TryTake("token:" + client, api.TokensPerMinute, out var wait))
        {
            http.Response.Headers.RetryAfter = wait.ToString();
            return Fail(429, "rate_limited");
        }
        if (form["audience"].ToString() is { Length: > 0 } audience && audience != api.Audience) return Fail(400, "invalid_target");
        var row = await db.Global(tx => tx.Row(
            "SELECT space, scopes, secret_sha256, previous_secret_sha256, previous_expires_at FROM service_client WHERE id=@c AND revoked_at IS NULL",
            r => new { Space = r.GetGuid(0), Scopes = r.GetFieldValue<string[]>(1), Current = r.GetString(2), Previous = r.StringOrNull(3), PreviousExpires = r.TimeOrNull(4) },
            ("c", client)));
        // Hash even for an unknown client so the response time does not reveal which ids exist.
        var presented = FolioTrace.Core.Tokens.Hash(secret);
        if (row is null || !ServiceClients.SecretMatches(presented, row.Current, row.Previous, row.PreviousExpires, clock.UtcNow))
            return Fail(401, "invalid_client");
        if (ServiceScopes.ForToken(form["scope"], row.Scopes) is not { } scopes) return Fail(400, "invalid_scope");
        var (token, hash) = FolioTrace.Core.Tokens.New();
        var expires = clock.UtcNow + api.TokenLifetime;
        await db.Space(row.Space, async tx =>
        {
            // Expired tokens of this client are removed as new ones are issued.
            await tx.Exec("DELETE FROM service_token WHERE client=@c AND expires_at < now()", ("c", client));
            await tx.Exec("INSERT INTO service_token(token_sha256,space,client,scopes,audience,expires_at) VALUES (@h,@s,@c,@sc,@a,@e)",
                ("h", hash), ("s", row.Space), ("c", client), ("sc", scopes), ("a", api.Audience), ("e", expires));
            await tx.Exec("UPDATE service_client SET last_used_at=now() WHERE id=@c", ("c", client));
            return 0;
        });
        TokenRequests.Add(1, new KeyValuePair<string, object?>("outcome", "issued"));
        http.Response.Headers.CacheControl = "no-store";
        return Results.Ok(new
        {
            access_token = token, token_type = "Bearer", expires_in = (int)api.TokenLifetime.TotalSeconds,
            scope = string.Join(' ', scopes), audience = api.Audience,
        });
    }

    static ServiceCaller Caller(this HttpContext http) => (ServiceCaller)http.Items[typeof(ServiceCaller)]!;

    /// <summary>
    /// Bearer token check for an external route: the token exists, has not expired, its client is
    /// not revoked, its audience is this API and it carries the scope. Then the client's quota.
    /// </summary>
    static RouteHandlerBuilder RequireScope(this RouteHandlerBuilder route, string scope) => route
        .WithMetadata(new RequiredScope(scope))
        .AddEndpointFilter(async (context, next) =>
        {
            var http = context.HttpContext;
            var route = (http.GetEndpoint() as RouteEndpoint)?.RoutePattern.RawText ?? "?";
            IResult Deny(int status, string error)
            {
                if (status == 401) http.Response.Headers.WWWAuthenticate = $"Bearer error=\"{error}\"";
                if (status == 403) http.Response.Headers.WWWAuthenticate = $"Bearer error=\"insufficient_scope\", scope=\"{scope}\"";
                Calls.Add(1, new("route", route), new("status", status));
                return Error(status, error);
            }
            var header = http.Request.Headers.Authorization.ToString();
            if (!header.StartsWith("Bearer ", StringComparison.OrdinalIgnoreCase) || header.Length > 300) return Deny(401, "invalid_token");
            var services = http.RequestServices;
            var api = services.GetRequiredService<ApiOptions>();
            var token = await services.GetRequiredService<Db>().Global(tx => tx.Row(
                "SELECT t.space, t.client, t.scopes FROM service_token t JOIN service_client c ON c.space=t.space AND c.id=t.client " +
                "WHERE t.token_sha256=@h AND t.expires_at > now() AND t.audience=@a AND c.revoked_at IS NULL",
                r => new ServiceCaller(r.GetGuid(0), r.GetGuid(1), r.GetFieldValue<string[]>(2)),
                ("h", FolioTrace.Core.Tokens.Hash(header[7..].Trim())), ("a", api.Audience)));
            if (token is null) return Deny(401, "invalid_token");
            if (!token.Scopes.Contains(scope)) return Deny(403, "insufficient_scope");
            if (!services.GetRequiredService<Quota>().TryTake("client:" + token.Client, api.RequestsPerMinute, out var wait))
            {
                http.Response.Headers.RetryAfter = wait.ToString();
                return Deny(429, "rate_limited");
            }
            http.Items[typeof(ServiceCaller)] = token;
            var result = await next(context);
            Calls.Add(1, new("route", route), new("status", result is IStatusCodeHttpResult { StatusCode: { } code } ? code : 200));
            return result;
        });

    /// <summary>Administration of service clients inside a space (integrations.manage, owners).</summary>
    public static void MapClients(RouteGroupBuilder s, Func<RouteHandlerBuilder, string, RouteHandlerBuilder> require, Func<HttpContext, Actor> actorOf)
    {
        require(s.MapGet("/service-clients", (HttpContext http, Db db) => db.Space(actorOf(http).Space, async tx => Results.Ok(await tx.Rows(
            "SELECT id, name, scopes, created_at, rotated_at, previous_expires_at, last_used_at, revoked_at FROM service_client ORDER BY created_at, id",
            r => new
            {
                id = r.GetGuid(0), clientId = r.GetGuid(0), name = r.GetString(1), scopes = r.GetFieldValue<string[]>(2), createdAt = r.Time(3),
                rotatedAt = r.TimeOrNull(4), previousValidUntil = r.TimeOrNull(5), lastUsedAt = r.TimeOrNull(6), revokedAt = r.TimeOrNull(7),
                state = r.IsDBNull(7) ? "active" : "revoked",
            })))), Permission.IntegrationsManage);

        require(s.MapPost("/service-clients", (HttpContext http, Db db, ServiceClientRequest body) =>
        {
            var actor = actorOf(http);
            if (!ServiceClients.ValidName(body.Name)) return Task.FromResult(Error(422, "invalid_name"));
            if (ServiceScopes.ForClient(body.Scopes) is not { } scopes) return Task.FromResult(Error(422, "invalid_scope"));
            return db.Space(actor.Space, async tx => Results.Json(await Create(tx, actor.Space, actor.Account, body.Name!.Trim(), scopes), statusCode: 201));
        }), Permission.IntegrationsManage);

        require(s.MapPost("/service-clients/{client:guid}/rotate", (HttpContext http, Db db, ApiOptions api, IClock clock, Guid client, RotateRequest? body) =>
        {
            var actor = actorOf(http);
            var grace = body?.GraceHours is { } h ? TimeSpan.FromHours(h) : api.RotationGrace;
            if (grace < TimeSpan.Zero || grace > ServiceClients.MaxRotationGrace) return Task.FromResult(Error(422, "invalid_grace"));
            return db.Space(actor.Space, async tx =>
            {
                var (secret, hash) = NewSecret();
                var validUntil = clock.UtcNow + grace;
                var updated = await tx.Exec(
                    "UPDATE service_client SET previous_secret_sha256=CASE WHEN @g THEN secret_sha256 END, previous_expires_at=CASE WHEN @g THEN @e::timestamptz END, " +
                    "secret_sha256=@h, rotated_at=now() WHERE id=@c AND revoked_at IS NULL",
                    ("g", grace > TimeSpan.Zero), ("e", validUntil), ("h", hash), ("c", client));
                if (updated == 0) return Error(404, "not_found");
                await tx.Audit(actor.Space, actor.Account, "service_client.rotated", $"service_client:{client}",
                    new { previousValidUntil = grace > TimeSpan.Zero ? validUntil : (DateTimeOffset?)null });
                return Results.Ok(new { id = client, clientId = client, clientSecret = secret, previousValidUntil = grace > TimeSpan.Zero ? validUntil : (DateTimeOffset?)null });
            });
        }), Permission.IntegrationsManage);

        require(s.MapPost("/service-clients/{client:guid}/revoke", (HttpContext http, Db db, Guid client) =>
        {
            var actor = actorOf(http);
            return db.Space(actor.Space, async tx =>
            {
                var updated = await tx.Exec("UPDATE service_client SET revoked_at=now(), previous_secret_sha256=NULL, previous_expires_at=NULL " +
                    "WHERE id=@c AND revoked_at IS NULL", ("c", client));
                if (updated == 0) return Error(404, "not_found");
                var tokens = await tx.Exec("DELETE FROM service_token WHERE client=@c", ("c", client));
                await tx.Audit(actor.Space, actor.Account, "service_client.revoked", $"service_client:{client}", new { tokens });
                return Results.NoContent();
            });
        }), Permission.IntegrationsManage);
    }

    static (string Secret, string Hash) NewSecret()
    {
        var (token, _) = FolioTrace.Core.Tokens.New();
        var secret = "fts_" + token;
        return (secret, FolioTrace.Core.Tokens.Hash(secret));
    }

    /// <summary>Creates a client in the current space transaction. The secret is returned once.</summary>
    public static async Task<object> Create(Tx tx, Guid space, Guid? by, string name, string[] scopes)
    {
        var id = Guid.NewGuid();
        var (secret, hash) = NewSecret();
        await tx.Exec("INSERT INTO service_client(space,id,name,scopes,secret_sha256,created_by) VALUES (@s,@i,@n,@sc,@h,@b)",
            ("s", space), ("i", id), ("n", name), ("sc", scopes), ("h", hash), ("b", by));
        await tx.Audit(space, by, "service_client.created", $"service_client:{id}", new { name, scopes, by = by is null ? "cli" : null });
        return new { id, clientId = id, clientSecret = secret, name, scopes };
    }
}

record SearchRequest(string? Query, string? Source);
record ServiceClientRequest(string? Name, string?[]? Scopes);
record RotateRequest(double? GraceHours);
record V1Version(Guid Id, string? Label, string? Format, DateTimeOffset CreatedAt);
record V1Origin(string Kind, string Name);
record V1Document(Guid Id, string Title, string? Folder, V1Version ActiveVersion, int Versions, string[] Tags, V1Origin Origin);
