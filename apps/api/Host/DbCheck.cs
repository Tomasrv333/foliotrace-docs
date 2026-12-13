using Npgsql;

/// <summary>
/// H5: what the API's database login may do. Outside Development the API refuses to start as a
/// superuser or as the owner of any table (set Folio:DbUser=folio_api, see infra/009.sql), unless
/// the operator sets Folio:AllowOwnerConnection=true on purpose.
/// </summary>
static class DbCheck
{
    public sealed record Privileges(string User, bool Superuser, bool BypassRls, bool CreateRole, bool CreateDb,
        int OwnedTables, bool CreateInSchema);

    public static async Task<Privileges> Describe(NpgsqlDataSource source)
    {
        await using var cmd = source.CreateCommand(
            "SELECT current_user, r.rolsuper, r.rolbypassrls, r.rolcreaterole, r.rolcreatedb, " +
            "(SELECT count(*)::int FROM pg_tables WHERE schemaname='public' AND tableowner=current_user), " +
            "has_schema_privilege('public','CREATE') FROM pg_roles r WHERE r.rolname=current_user");
        await using var r = await cmd.ExecuteReaderAsync();
        await r.ReadAsync();
        return new(r.GetString(0), r.GetBoolean(1), r.GetBoolean(2), r.GetBoolean(3), r.GetBoolean(4), r.GetInt32(5), r.GetBoolean(6));
    }

    public static async Task EnsureLeastPrivilege(NpgsqlDataSource source, IConfiguration config, bool development)
    {
        if (development || config.GetValue("Folio:AllowOwnerConnection", false)) return;
        var p = await Describe(source);
        if (p.Superuser || p.OwnedTables > 0 || p.CreateRole || p.CreateDb || p.CreateInSchema)
            throw new InvalidOperationException(
                $"The API must not connect as an owner or superuser ({p.User}). Use folio_api (infra/009.sql) or set Folio:AllowOwnerConnection=true.");
    }
}
