using System.Text.Json;
using FolioTrace.Core;

/// <summary>
/// Operator command. Access is by invitation only, including the first owner of a space:
///   dotnet run --project apps/api/Host -- invite --space-name "Estudio Norte" --email ana@norte.example --role owner
///   dotnet run --project apps/api/Host -- invite --space 3f… --email bruno@norte.example --role reader
/// Prints JSON with the space id and the single-use invitation URL.
/// </summary>
static class Cli
{
    public static async Task Invite(IServiceProvider services, string[] args)
    {
        string? Arg(string name)
        {
            var i = Array.IndexOf(args, "--" + name);
            return i >= 0 && i + 1 < args.Length ? args[i + 1] : null;
        }
        var email = Arg("email");
        var role = Arg("role") ?? Roles.Reader;
        var days = double.Parse(Arg("days") ?? Invitations.DefaultLifetime.TotalDays.ToString(System.Globalization.CultureInfo.InvariantCulture),
            System.Globalization.CultureInfo.InvariantCulture);
        if (!Invitations.LooksLikeEmail(email) || !Roles.Exists(role) || (Arg("space") is null == (Arg("space-name") is null)))
            throw new ArgumentException("Usage: invite (--space ID | --space-name NAME) --email EMAIL [--role owner|admin|editor|reader] [--days N]");
        var options = services.GetRequiredService<FolioOptions>();
        var clock = services.GetRequiredService<IClock>();
        var result = await services.GetRequiredService<Db>().Global(async tx =>
        {
            var space = Arg("space") is { } id ? Guid.Parse(id) : Guid.NewGuid();
            if (Arg("space-name") is { } name)
            {
                await tx.Exec("INSERT INTO workspace(id,name) VALUES (@i,@n)", ("i", space), ("n", name));
                await tx.Audit(space, null, "space.created", $"space:{space}", new { name });
            }
            else if (await tx.Row("SELECT 1 FROM workspace WHERE id=@i", r => r.GetInt32(0), ("i", space)) == 0)
                throw new ArgumentException("Unknown space " + space);
            var (token, hash) = Tokens.New();
            var invitation = Guid.NewGuid();
            var expires = clock.UtcNow.AddDays(days);
            await tx.Exec("INSERT INTO invitation(space,id,token_sha256,email,role,expires_at) VALUES (@s,@i,@h,@e,@r,@x)",
                ("s", space), ("i", invitation), ("h", hash), ("e", Invitations.NormalizeEmail(email!)), ("r", role), ("x", expires));
            await tx.Audit(space, null, "invitation.created", $"invitation:{invitation}", new { email, role, expiresAt = expires, by = "cli" });
            return new { space, invitation, email, role, expiresAt = expires, token, url = $"{options.Origin}/invitacion#{token}" };
        });
        Console.WriteLine(JsonSerializer.Serialize(result, JsonSerializerOptions.Web));
    }
}
