using FolioTrace.Core;
using Microsoft.AspNetCore.Authentication;
using Microsoft.AspNetCore.Authentication.OpenIdConnect;
using Microsoft.IdentityModel.Protocols.OpenIdConnect;
using Microsoft.AspNetCore.DataProtection;
using Npgsql;

// H5: container health probe without curl in the runtime image (apps/api/Dockerfile).
if (args is ["--healthcheck"])
{
    using var probe = new HttpClient { Timeout = TimeSpan.FromSeconds(3) };
    var port = Environment.GetEnvironmentVariable("ASPNETCORE_HTTP_PORTS")?.Split(';')[0] ?? "8080";
    try { return (await probe.GetAsync($"http://127.0.0.1:{port}/health")).IsSuccessStatusCode ? 0 : 1; }
    catch (HttpRequestException) { return 1; }
    catch (TaskCanceledException) { return 1; }
}

var builder = WebApplication.CreateBuilder(args);
var config = builder.Configuration;
var options = new FolioOptions(
    new Uri(config["Folio:PublicOrigin"] ?? "http://127.0.0.1:3000"),
    Path.GetFullPath(config["Folio:Objects"] ?? "/var/lib/foliotrace/objects"),
    TimeSpan.FromHours(config.GetValue("Folio:SessionHours", 12)),
    builder.Environment.IsDevelopment(),
    // D1 is open: the enabled extensions are a setting (default: all of Uploads.Known).
    Uploads.Enabled(config["Folio:Formats"]));

// H5: the API connects as folio_api (infra/009.sql), a login without ownership, DDL or
// superuser rights. Outside Development it refuses to start as an owner or superuser.
var connection = config.GetConnectionString("Folio") ?? new NpgsqlConnectionStringBuilder
{
    Host = config["Folio:DbHost"] ?? "127.0.0.1",
    Port = config.GetValue("Folio:DbPort", 5432),
    Database = "folio",
    Username = config["Folio:DbUser"] ?? "postgres",
    Password = config["Folio:DbPassword"] ?? config["POSTGRES_PASSWORD"],
    ApplicationName = "foliotrace-api",
    // No Kerberos: the runtime image has no GSSAPI library and FolioTrace uses passwords.
    GssEncryptionMode = GssEncryptionMode.Disable,
}.ConnectionString;

// Logs: no request URLs (queries carry questions and ids), JSON lines outside Development.
builder.Logging.AddFilter("Microsoft.AspNetCore", LogLevel.Warning);
if (config.GetValue("Folio:Telemetry:JsonLogs", !builder.Environment.IsDevelopment()))
{
    builder.Logging.ClearProviders();
    builder.Logging.AddJsonConsole(o => o.UseUtcTimestamp = true);
}

builder.Services.AddSingleton(options);
builder.Services.AddSingleton<IClock, SystemClock>();
// H3: a real embedding model when Folio:Embedder:Url and :Model are set (the worker needs the
// same model in FOLIO_EMBED_URL/FOLIO_EMBED_MODEL); otherwise the deterministic lexical double.
var embedUrl = config["Folio:Embedder:Url"];
var embedModel = config["Folio:Embedder:Model"];
var embedTimeout = TimeSpan.FromSeconds(config.GetValue("Folio:Embedder:TimeoutSeconds", 30));
HttpEmbedder Remote(EmbeddingModel model, string url) =>
    new(new HttpClient { BaseAddress = new Uri(url.TrimEnd('/') + "/"), Timeout = embedTimeout }, model);
IEmbedder primaryEmbedder;
if (!string.IsNullOrEmpty(embedUrl) && !string.IsNullOrEmpty(embedModel))
{
    if (!EmbeddingModels.Known.TryGetValue(embedModel, out var model))
        throw new InvalidOperationException($"Unknown embedding model {embedModel}");
    primaryEmbedder = Remote(model, embedUrl);
    Parameters.Calibrate("retrieval.minSimilarity", System.Text.Json.Nodes.JsonValue.Create(model.MinSimilarity));
}
else primaryEmbedder = new LexicalHashEmbedder();
// R1: other models a space may be on, or may be reindexed to (Folio:Embedder:Others, model=url;...).
var embedders = new EmbedderSet(primaryEmbedder,
    EmbeddingModels.ParseOthers(config["Folio:Embedder:Others"]).Select(o => (IEmbedder)Remote(o.Model, o.Url)));
builder.Services.AddSingleton(primaryEmbedder);
builder.Services.AddSingleton(embedders);
// H4: a generation model behind the same port (llama.cpp locally or a hosted OpenAI-compatible
// endpoint). Without one the chat answers with the retrieved fragments (extractive).
var generateUrl = config["Folio:Generator:Url"];
var generateModel = config["Folio:Generator:Model"];
builder.Services.AddSingleton(new GeneratorSlot(string.IsNullOrEmpty(generateUrl) || string.IsNullOrEmpty(generateModel) ? null
    : new HttpGenerator(new HttpClient
    {
        BaseAddress = new Uri(generateUrl.TrimEnd('/') + "/"),
        Timeout = TimeSpan.FromSeconds(config.GetValue("Folio:Generator:TimeoutSeconds", 180)),
    }, generateModel, config["Folio:Generator:ApiKey"])));
builder.Services.AddSingleton<ChatRunner>();
builder.Services.AddSingleton(NpgsqlDataSource.Create(connection));
builder.Services.AddSingleton<Db>();
builder.Services.AddSingleton<Sessions>();
builder.Services.AddTransient<CheckHealth>();
// H2.3 sources: operator roots, Drive client and the key that seals connector credentials.
builder.Services.AddSingleton(SourceOptions.From(config));
builder.Services.AddHttpClient("sources", c => c.Timeout = TimeSpan.FromSeconds(config.GetValue("Folio:Sources:TimeoutSeconds", 30)));
builder.Services.AddSingleton<IDocumentSource, DriveSource>();
builder.Services.AddSingleton<IDocumentSource, LocalFolderSource>();
builder.Services.AddSingleton<SourceAdapters>();
builder.Services.AddSingleton<DriveOAuth>();
// F3: background resealing of source credentials after a key rotation.
builder.Services.AddSingleton<SourceKeyRotation>();
builder.Services.AddHostedService<SourceKeyRotationService>();
// H5: sign-in state cookies are protected with keys that must survive restarts (deploy mounts a volume).
if (config["Folio:DataProtectionKeys"] is { Length: > 0 } keys)
    builder.Services.AddDataProtection().SetApplicationName("foliotrace").PersistKeysToFileSystem(new DirectoryInfo(keys));
// H5: external API, telemetry and retention.
builder.Services.AddSingleton(ApiOptions.From(config));
builder.Services.AddSingleton<Quota>();
builder.Services.AddSingleton<Telemetry>();
builder.Services.AddSingleton<Retention>();
builder.Services.AddHostedService<RetentionService>();
// O2: instance-wide ingestion gauges for /metrics.
builder.Services.AddHostedService<IngestionGauges>();

var oidc = config.GetSection("Folio:Oidc");
var oidcEnabled = !string.IsNullOrEmpty(oidc["ClientId"]);
var auth = builder.Services.AddAuthentication(SessionAuthentication.Name)
    .AddScheme<AuthenticationSchemeOptions, SessionAuthentication>(SessionAuthentication.Name, null);
if (oidcEnabled)
{
    // The external cookie is never issued: OnTicketReceived replaces it with a server session.
    auth.AddCookie("external");
    auth.AddOpenIdConnect(Identity.Provider, o => Identity.Configure(o, oidc, options));
}
builder.Services.AddAuthorization();

if (args is [("invite" or "service-client" or "retention" or "db-check" or "sources-keys" or "sources-reseal") and var command, ..])
{
    await Cli.Run(command, builder.Build().Services, args[1..]);
    return 0;
}

var app = builder.Build();
app.Services.GetRequiredService<Telemetry>();
await DbCheck.EnsureLeastPrivilege(app.Services.GetRequiredService<NpgsqlDataSource>(), config, builder.Environment.IsDevelopment());
// The browser reaches the API through the web origin; build callback URLs from that origin only.
app.Use((context, next) =>
{
    if (context.Request.Path.StartsWithSegments("/api/app/auth"))
    {
        context.Request.Scheme = options.PublicOrigin.Scheme;
        context.Request.Host = new HostString(options.PublicOrigin.Authority);
    }
    return next(context);
});
// Writes from the browser must come from the web origin (cookies are SameSite=Lax as a second layer).
app.Use((context, next) =>
{
    if (context.Request.Path.StartsWithSegments("/api/app") && !HttpMethods.IsGet(context.Request.Method)
        && !HttpMethods.IsHead(context.Request.Method)
        && context.Request.Headers.Origin.ToString() != options.Origin)
    {
        context.Response.StatusCode = 403;
        return context.Response.WriteAsJsonAsync(new { error = "origin" });
    }
    return next(context);
});
app.UseAuthentication();
app.UseAuthorization();

app.MapGet("/health", (CheckHealth query) => query.Execute());
Telemetry.Map(app);
ServiceEndpoints.Map(app);
var api = app.MapGroup("/api/app");
Identity.Map(api, oidcEnabled);
SpaceEndpoints.MapDriveCallback(api);
SpaceEndpoints.Map(api.MapGroup("/spaces/{space:guid}").RequireAuthorization());
SpaceEndpoints.AssertProtected(app);
// The worker re-authorizes imports against this table before publishing them.
await RolePermissions.Sync(app.Services.GetRequiredService<Db>());
app.Run();
return 0;

sealed class SystemClock : IClock
{
    public DateTimeOffset UtcNow => DateTimeOffset.UtcNow;
}

static class Identity
{
    public const string Provider = "google";
    public const string CallbackPath = "/api/app/auth/callback";

    public static void Configure(OpenIdConnectOptions o, IConfigurationSection oidc, FolioOptions options)
    {
        o.Authority = oidc["Authority"] ?? "https://accounts.google.com";
        o.ClientId = oidc["ClientId"];
        o.ClientSecret = oidc["ClientSecret"];
        o.ResponseType = OpenIdConnectResponseType.Code;
        o.ResponseMode = OpenIdConnectResponseMode.Query;
        o.UsePkce = true;
        o.CallbackPath = CallbackPath;
        o.SignInScheme = "external";
        o.Scope.Clear();
        foreach (var scope in new[] { "openid", "email", "profile" }) o.Scope.Add(scope);
        o.MapInboundClaims = false;
        o.GetClaimsFromUserInfoEndpoint = false;
        o.SaveTokens = false;
        o.RequireHttpsMetadata = !options.Development;
        if (o.Authority.StartsWith("https://accounts.google.com"))
            o.TokenValidationParameters.ValidIssuers = ["https://accounts.google.com", "accounts.google.com"];
        // Query response mode returns by top-level GET, so Lax correlation cookies are sent back.
        foreach (var cookie in new[] { o.CorrelationCookie, o.NonceCookie })
        {
            cookie.SameSite = SameSiteMode.Lax;
            cookie.SecurePolicy = options.Development ? CookieSecurePolicy.SameAsRequest : CookieSecurePolicy.Always;
        }
        o.Events.OnRedirectToIdentityProvider = context =>
        {
            if (context.Properties.Items.TryGetValue("login_hint", out var hint) && hint is { Length: > 0 })
                context.ProtocolMessage.LoginHint = hint;
            return Task.CompletedTask;
        };
        o.Events.OnTicketReceived = async context =>
        {
            var user = context.Principal!;
            var issuer = user.FindFirst("iss")?.Value ?? user.FindFirst("sub")?.Issuer;
            var subject = user.FindFirst("sub")?.Value;
            var email = user.FindFirst("email")?.Value;
            context.HandleResponse();
            if (issuer is null || subject is null || email is null)
            {
                context.Response.Redirect("/ingresar?error=identidad");
                return;
            }
            var verified = user.FindFirst("email_verified")?.Value is "true" or "True";
            var services = context.HttpContext.RequestServices;
            var sessions = services.GetRequiredService<Sessions>();
            var old = context.Request.Cookies[Sessions.Cookie];
            var token = await services.GetRequiredService<Db>().Global(async tx =>
            {
                var account = await tx.Row(
                    "INSERT INTO account(id,issuer,subject,email,email_verified,name,last_login_at) " +
                    "VALUES (@id,@i,@s,@e,@v,@n,now()) ON CONFLICT (issuer,subject) DO UPDATE SET " +
                    "email=EXCLUDED.email, email_verified=EXCLUDED.email_verified, name=EXCLUDED.name, last_login_at=now() RETURNING id",
                    r => r.GetGuid(0), ("id", Guid.NewGuid()), ("i", issuer), ("s", subject),
                    ("e", Invitations.NormalizeEmail(email)), ("v", verified), ("n", user.FindFirst("name")?.Value));
                if (old is { Length: > 0 }) await Sessions.Revoke(tx, old);
                return await sessions.Create(tx, account);
            });
            sessions.Write(context.Response, token);
            context.Response.Redirect(SafeReturn(context.ReturnUri));
        };
        o.Events.OnRemoteFailure = context =>
        {
            context.HandleResponse();
            context.Response.Redirect("/ingresar?error=login");
            return Task.CompletedTask;
        };
    }

    static string SafeReturn(string? url) =>
        url is { Length: > 0 } && url[0] == '/' && !url.StartsWith("//") && !url.StartsWith("/\\") ? url : "/";

    public static void Map(RouteGroupBuilder api, bool oidcEnabled)
    {
        api.MapGet("/auth/login", (string? returnUrl, string? login_hint) =>
        {
            if (!oidcEnabled) return Results.Json(new { error = "oidc_not_configured" }, statusCode: 503);
            var properties = new AuthenticationProperties { RedirectUri = SafeReturn(returnUrl) };
            if (login_hint is { Length: > 0 and < 255 }) properties.Items["login_hint"] = login_hint;
            return Results.Challenge(properties, [Provider]);
        });

        api.MapPost("/auth/logout", async (HttpContext http, Db db, Sessions sessions) =>
        {
            if (http.Request.Cookies[Sessions.Cookie] is { Length: > 0 } token)
                await db.Global(async tx => { await Sessions.Revoke(tx, token); return 0; });
            sessions.Clear(http.Response);
            return Results.NoContent();
        });

        api.MapGet("/me", async (HttpContext http, Db db) =>
        {
            var me = Principal.From(http.User);
            var spaces = await db.Global(tx => tx.Rows(
                "SELECT w.id, w.name, m.role FROM membership m JOIN workspace w ON w.id=m.space WHERE m.account=@a ORDER BY w.name",
                r => new { id = r.GetGuid(0), name = r.GetString(1), role = r.GetString(2), permissions = Roles.PermissionsOf(r.GetString(2)) },
                ("a", me.Account)));
            return Results.Ok(new { account = new { id = me.Account, me.Email, me.Name }, spaces });
        }).RequireAuthorization();

        api.MapPost("/invitations/accept", async (HttpContext http, Db db, Sessions sessions, IClock clock, AcceptRequest body) =>
        {
            var me = Principal.From(http.User);
            if (body.Token is not { Length: > 0 and < 200 }) return Results.Json(new { error = "invitation_invalid" }, statusCode: 404);
            var old = http.Request.Cookies[Sessions.Cookie]!;
            var outcome = await db.Global<(InvitationStatus, Guid, string?, string?)>(async tx =>
            {
                var row = await tx.Row(
                    "SELECT space, id, email, role, expires_at, accepted_at, revoked_at FROM invitation WHERE token_sha256=@h FOR UPDATE",
                    r => (Space: r.GetGuid(0), Id: r.GetGuid(1), Role: r.GetString(3),
                        State: new InvitationState(r.GetString(2), r.Time(4), r.TimeOrNull(5), r.TimeOrNull(6))),
                    ("h", Tokens.Hash(body.Token)));
                var status = Invitations.Check(row.State, clock.UtcNow, me.Email, me.EmailVerified);
                if (status != InvitationStatus.Valid) return (status, Guid.Empty, null, null);
                await tx.Exec("UPDATE invitation SET accepted_by=@a, accepted_at=now() WHERE space=@s AND id=@i",
                    ("a", me.Account), ("s", row.Space), ("i", row.Id));
                var inserted = await tx.Exec(
                    "INSERT INTO membership(space,account,role) VALUES (@s,@a,@r) ON CONFLICT DO NOTHING",
                    ("s", row.Space), ("a", me.Account), ("r", row.Role));
                await tx.Audit(row.Space, me.Account, "invitation.accepted", $"invitation:{row.Id}",
                    new { role = row.Role, alreadyMember = inserted == 0 });
                // Rotate the session when privileges change.
                await Sessions.Revoke(tx, old);
                var token = await sessions.Create(tx, me.Account);
                return (status, row.Space, row.Role, token);
            });
            var (result, space, role, newToken) = outcome;
            if (result != InvitationStatus.Valid)
                return result switch
                {
                    InvitationStatus.Unknown => Results.Json(new { error = "invitation_invalid" }, statusCode: 404),
                    InvitationStatus.WrongRecipient or InvitationStatus.UnverifiedEmail =>
                        Results.Json(new { error = "invitation_" + result.ToString().ToLowerInvariant() }, statusCode: 403),
                    _ => Results.Json(new { error = "invitation_" + result.ToString().ToLowerInvariant() }, statusCode: 410),
                };
            sessions.Write(http.Response, newToken!);
            return Results.Ok(new { space, role });
        }).RequireAuthorization();
    }
}

record AcceptRequest(string? Token);
