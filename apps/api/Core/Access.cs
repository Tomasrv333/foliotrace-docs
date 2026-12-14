namespace FolioTrace.Core;

/// <summary>Permissions checked by the API on every space-scoped operation.</summary>
public static class Permission
{
    public const string MembersRead = "members.read";
    public const string MembersInvite = "members.invite";
    public const string MembersRemove = "members.remove";
    public const string RolesAssign = "roles.assign";
    public const string CatalogsRead = "catalogs.read";
    public const string CatalogsWrite = "catalogs.write";
    public const string ParametersRead = "parameters.read";
    public const string ParametersWrite = "parameters.write";
    public const string ParametersPublish = "parameters.publish";
    public const string DocumentsRead = "documents.read";
    public const string DocumentsWrite = "documents.write";
    public const string DocumentsMove = "documents.move";
    // Papelera: retirar y restaurar documentos, ver la papelera y vaciarla (borrado definitivo).
    public const string DocumentsDelete = "documents.delete";
    public const string TrashRead = "trash.read";
    public const string TrashPurge = "trash.purge";
    public const string SourcesRead = "sources.read";
    public const string SourcesImport = "sources.import";
    public const string SourcesManage = "sources.manage";
    public const string AgentActionsConfirm = "agent.actions.confirm";
    public const string AuditRead = "audit.read";
    // H5: service identities (M2M) for the external API.
    public const string IntegrationsManage = "integrations.manage";
    // R1: prepare, activate or roll back the space's embedding index.
    public const string IndexManage = "index.manage";
    // R2: evaluation cases built from the answers that members marked correct or incorrect.
    public const string EvalsRead = "evals.read";
    // O2: the space's operation metrics (ingestion, searches, chat, latency, errors).
    public const string OperationsRead = "operations.read";

    public static readonly IReadOnlyList<string> All =
    [
        MembersRead, MembersInvite, MembersRemove, RolesAssign, CatalogsRead, CatalogsWrite,
        ParametersRead, ParametersWrite, ParametersPublish, DocumentsRead, DocumentsWrite, DocumentsMove, DocumentsDelete, TrashRead, TrashPurge,
        SourcesRead, SourcesImport, SourcesManage, AgentActionsConfirm, AuditRead, IntegrationsManage, IndexManage, EvalsRead, OperationsRead,
    ];
}

/// <summary>
/// Initial role templates. A membership stores the role key; permissions are resolved here
/// on every request, so a role change or removal takes effect on the next call.
/// Custom roles can later be stored as rows that expand to the same permission strings.
/// </summary>
public static class Roles
{
    public const string Owner = "owner";
    public const string Admin = "admin";
    public const string Editor = "editor";
    public const string Reader = "reader";

    public static readonly IReadOnlyList<string> All = [Owner, Admin, Editor, Reader];

    static readonly Dictionary<string, HashSet<string>> Templates = new()
    {
        [Owner] = [.. Permission.All],
        [Admin] =
        [
            Permission.MembersRead, Permission.CatalogsRead, Permission.CatalogsWrite,
            Permission.ParametersRead, Permission.ParametersWrite, Permission.ParametersPublish,
            Permission.DocumentsRead, Permission.SourcesRead, Permission.SourcesManage, Permission.AuditRead,
            Permission.IndexManage, Permission.OperationsRead,
            Permission.TrashRead,
            Permission.EvalsRead,
        ],
        [Editor] =
        [
            Permission.CatalogsRead, Permission.DocumentsRead, Permission.DocumentsWrite,
            Permission.DocumentsMove, Permission.SourcesRead, Permission.SourcesImport,
            Permission.AgentActionsConfirm, Permission.DocumentsDelete, Permission.TrashRead,
        ],
        [Reader] = [Permission.CatalogsRead, Permission.DocumentsRead, Permission.SourcesRead],
    };

    public static bool Exists(string? role) => role is not null && Templates.ContainsKey(role);

    public static IReadOnlyCollection<string> PermissionsOf(string? role) =>
        role is not null && Templates.TryGetValue(role, out var set) ? set : [];
}

public enum Decision { Allowed, NotMember, Forbidden }

/// <summary>Deny by default. A caller without membership must not learn that the space exists.</summary>
public static class Access
{
    public static Decision Authorize(string? role, string permission) =>
        role is null ? Decision.NotMember
        : Roles.PermissionsOf(role).Contains(permission) ? Decision.Allowed
        : Decision.Forbidden;

    /// <summary>Validates a role change or removal. Returns an error code or null.</summary>
    public static string? CheckMembershipChange(string currentRole, string? newRole, int owners)
    {
        if (newRole is not null && !Roles.Exists(newRole)) return "invalid_role";
        var losesOwner = currentRole == Roles.Owner && newRole != Roles.Owner;
        return losesOwner && owners <= 1 ? "last_owner" : null;
    }
}
