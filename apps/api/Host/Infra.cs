using System.Security.Claims;
using System.Text.Encodings.Web;
using System.Text.Json;
using FolioTrace.Core;
using Microsoft.AspNetCore.Authentication;
using Microsoft.Extensions.Options;
using Npgsql;
using NpgsqlTypes;

/// <summary>Settings read from configuration (environment variables use the Folio__ prefix).</summary>
sealed record FolioOptions(Uri PublicOrigin, string Objects, TimeSpan SessionLifetime, bool Development, IReadOnlySet<string> Formats)
{
    public string Origin => PublicOrigin.GetLeftPart(UriPartial.Authority);
}

/// <summary>
/// PostgreSQL adapter. Space-scoped work runs as the folio_app role with folio.space set for
/// the transaction, so row level security filters every table even if a query forgets the space.
/// </summary>
sealed class Db(NpgsqlDataSource source)
{
    public async Task<T> Global<T>(Func<Tx, Task<T>> work)
    {
        await using var conn = await source.OpenConnectionAsync();
        await using var tx = await conn.BeginTransactionAsync();
        var result = await work(new Tx(conn, tx));
        await tx.CommitAsync();
        return result;
    }

    public async Task<T> Space<T>(Guid space, Func<Tx, Task<T>> work)
    {
        await using var conn = await source.OpenConnectionAsync();
        await using var tx = await conn.BeginTransactionAsync();
        var t = new Tx(conn, tx);
        await t.Exec("SET LOCAL ROLE folio_app");
        await t.Exec("SELECT set_config('folio.space', @s, true)", ("s", space.ToString()));
        var result = await work(t);
        await tx.CommitAsync();
        return result;
    }
}

sealed class Tx(NpgsqlConnection conn, NpgsqlTransaction tx)
{
    NpgsqlCommand Command(string sql, (string, object?)[] args)
    {
        var cmd = new NpgsqlCommand(sql, conn, tx);
        foreach (var (name, value) in args)
            cmd.Parameters.Add(value switch
            {
                JsonDocument or System.Text.Json.Nodes.JsonNode => new NpgsqlParameter(name, NpgsqlDbType.Jsonb) { Value = value.ToString()! },
                null => new NpgsqlParameter(name, DBNull.Value),
                _ => new NpgsqlParameter(name, value),
            });
        return cmd;
    }

    public async Task<int> Exec(string sql, params (string, object?)[] args)
    {
        await using var cmd = Command(sql, args);
        return await cmd.ExecuteNonQueryAsync();
    }

    public async Task<List<T>> Rows<T>(string sql, Func<NpgsqlDataReader, T> map, params (string, object?)[] args)
    {
        await using var cmd = Command(sql, args);
        await using var reader = await cmd.ExecuteReaderAsync();
        var list = new List<T>();
        while (await reader.ReadAsync()) list.Add(map(reader));
        return list;
    }

    public async Task<T?> Row<T>(string sql, Func<NpgsqlDataReader, T> map, params (string, object?)[] args) =>
        (await Rows(sql, map, args)).FirstOrDefault();

    /// <summary>Administrative changes are recorded in the same transaction that makes them.</summary>
    public Task Audit(Guid space, Guid? actor, string action, string target, object? detail = null) =>
        Exec("INSERT INTO audit_event(space,actor,action,target,detail) VALUES (@s,@a,@x,@t,@d::jsonb)",
            ("s", space), ("a", actor), ("x", action), ("t", target),
            ("d", JsonSerializer.Serialize(detail ?? new { }, JsonSerializerOptions.Web)));
}

static class Reader
{
    public static Guid? GuidOrNull(this NpgsqlDataReader r, int i) => r.IsDBNull(i) ? null : r.GetGuid(i);
    public static string? StringOrNull(this NpgsqlDataReader r, int i) => r.IsDBNull(i) ? null : r.GetString(i);
    public static DateTimeOffset? TimeOrNull(this NpgsqlDataReader r, int i) =>
        r.IsDBNull(i) ? null : r.GetFieldValue<DateTimeOffset>(i);
    public static DateTimeOffset Time(this NpgsqlDataReader r, int i) => r.GetFieldValue<DateTimeOffset>(i);
}

/// <summary>Server-side sessions. The cookie holds an opaque token; the database keeps its hash.</summary>
sealed class Sessions(Db db, FolioOptions options, IClock clock)
{
    public const string Cookie = "folio_session";

    public async Task<string> Create(Tx tx, Guid account)
    {
        var (token, hash) = Tokens.New();
        await tx.Exec("INSERT INTO app_session(token_sha256,account,expires_at) VALUES (@h,@a,@e)",
            ("h", hash), ("a", account), ("e", clock.UtcNow + options.SessionLifetime));
        return token;
    }

    public void Write(HttpResponse response, string token) =>
        response.Cookies.Append(Cookie, token, CookieOptions(response.HttpContext.Request, clock.UtcNow + options.SessionLifetime));

    public void Clear(HttpResponse response) => response.Cookies.Delete(Cookie, CookieOptions(response.HttpContext.Request, null));

    CookieOptions CookieOptions(HttpRequest request, DateTimeOffset? expires) => new()
    {
        HttpOnly = true,
        SameSite = SameSiteMode.Lax,
        Secure = !options.Development || request.IsHttps || options.PublicOrigin.Scheme == "https",
        Path = "/",
        Expires = expires,
        IsEssential = true,
    };

    public Task<Principal?> Find(string token) => db.Global(tx => tx.Row(
        "SELECT a.id, a.email, a.email_verified, a.name FROM app_session s JOIN account a ON a.id=s.account " +
        "WHERE s.token_sha256=@h AND s.revoked_at IS NULL AND s.expires_at > now()",
        r => new Principal(r.GetGuid(0), r.GetString(1), r.GetBoolean(2), r.StringOrNull(3)),
        ("h", Tokens.Hash(token))));

    public static Task Revoke(Tx tx, string token) =>
        tx.Exec("UPDATE app_session SET revoked_at=now() WHERE token_sha256=@h AND revoked_at IS NULL", ("h", Tokens.Hash(token)));
}

sealed record Principal(Guid Account, string Email, bool EmailVerified, string? Name)
{
    public static Principal From(ClaimsPrincipal user) => new(
        Guid.Parse(user.FindFirstValue("account")!), user.FindFirstValue("email")!,
        user.FindFirstValue("email_verified") == "true", user.FindFirstValue("name"));
}

sealed class SessionAuthentication(
    IOptionsMonitor<AuthenticationSchemeOptions> options, ILoggerFactory logger, UrlEncoder encoder, Sessions sessions)
    : AuthenticationHandler<AuthenticationSchemeOptions>(options, logger, encoder)
{
    public const string Name = "folio";

    protected override async Task<AuthenticateResult> HandleAuthenticateAsync()
    {
        if (Request.Cookies[Sessions.Cookie] is not { Length: > 0 } token) return AuthenticateResult.NoResult();
        if (await sessions.Find(token) is not { } p) return AuthenticateResult.Fail("session");
        Claim[] claims =
        [
            new("account", p.Account.ToString()), new("email", p.Email),
            new("email_verified", p.EmailVerified ? "true" : "false"), new("name", p.Name ?? ""),
        ];
        return AuthenticateResult.Success(new AuthenticationTicket(new ClaimsPrincipal(new ClaimsIdentity(claims, Name)), Name));
    }

    protected override Task HandleChallengeAsync(AuthenticationProperties properties)
    {
        Response.StatusCode = 401;
        return Response.WriteAsJsonAsync(new { error = "unauthenticated" });
    }

    protected override Task HandleForbiddenAsync(AuthenticationProperties properties)
    {
        Response.StatusCode = 403;
        return Response.WriteAsJsonAsync(new { error = "forbidden" });
    }
}
