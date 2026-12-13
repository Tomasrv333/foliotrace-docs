using System.Globalization;
using System.Text;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace FolioTrace.Core;

public enum Risk { Low, Medium, High }

/// <summary>
/// An action the chat agent may take. The catalog lives in code (D4 is pending approval, so the
/// space policy only chooses a mode inside AllowedModes). Permission is checked for the person
/// on whose behalf the agent acts, at proposal and again at execution.
/// </summary>
public sealed record AgentAction(
    string Key, string Title, string Permission, Risk Risk, string? ModeParameter,
    IReadOnlyList<string> AllowedModes, bool InChat = true);

public enum Outcome { Execute, Confirm, Suggest, Denied }

/// <summary>Why the backend let an action through or not, with the policy revision used.</summary>
public sealed record PolicyDecision(Outcome Outcome, string Mode, string? Reason);

public static class AgentActions
{
    public const string Answer = "search.answer";
    public const string Focus = "citation.focus";
    public const string Upload = "upload.file";
    public const string Suggest = "metadata.suggest";
    public const string Tag = "metadata.tag";
    public const string Rename = "metadata.rename";
    public const string Move = "document.move";
    public const string Delete = "document.delete";
    public const string Share = "access.change";
    public const string Export = "document.export";
    public const string Configure = "agent.configure";

    static readonly string[] Fixed = ["execute"];

    /// <summary>Proposed catalog of Anexo v0.2 · Política del agente por acción.</summary>
    public static readonly IReadOnlyList<AgentAction> Catalog =
    [
        new(Answer, "Buscar y responder con fuentes", Permission.DocumentsRead, Risk.Low, null, Fixed),
        new(Focus, "Enfocar una cita", Permission.DocumentsRead, Risk.Low, null, Fixed),
        new(Upload, "Cargar un archivo elegido", Permission.DocumentsWrite, Risk.Low, "agent.mode.uploadFile",
            ["disabled", "suggest", "confirm", "execute"]),
        new(Suggest, "Sugerir nombre, etiquetas o carpeta", Permission.DocumentsRead, Risk.Low, "agent.mode.suggestMetadata",
            ["disabled", "suggest"]),
        new(Tag, "Etiquetar un documento", Permission.DocumentsWrite, Risk.Medium, "agent.mode.writeMetadata",
            ["disabled", "suggest", "confirm", "execute"]),
        new(Rename, "Renombrar un documento", Permission.DocumentsWrite, Risk.Medium, "agent.mode.writeMetadata",
            ["disabled", "suggest", "confirm", "execute"]),
        new(Move, "Mover un documento a una carpeta", Permission.DocumentsMove, Risk.Medium, "agent.mode.moveDocument",
            ["disabled", "suggest", "confirm"]),
        // Administrative flows only: the chat never runs these, whatever the policy says.
        new(Delete, "Mover un documento a la papelera", Permission.DocumentsDelete, Risk.High, null, [], InChat: false),
        new(Share, "Cambiar accesos", Permission.RolesAssign, Risk.High, null, [], InChat: false),
        new(Export, "Exportar fuera del espacio", Permission.DocumentsRead, Risk.High, null, [], InChat: false),
        new(Configure, "Cambiar la configuración del agente", Permission.ParametersPublish, Risk.High, null, [], InChat: false),
    ];

    public static AgentAction Get(string key) => Catalog.Single(a => a.Key == key);

    /// <summary>
    /// Decides what the agent may do for this role under the published settings. RBAC first:
    /// a policy never grants a permission. Confirming a proposal also needs agent.actions.confirm.
    /// </summary>
    public static PolicyDecision Decide(AgentAction action, string? role, JsonObject settings)
    {
        if (!action.InChat) return new(Outcome.Denied, "disabled", "admin_flow_only");
        if (Access.Authorize(role, action.Permission) != Decision.Allowed) return new(Outcome.Denied, "disabled", "forbidden");
        var mode = action.ModeParameter is null ? "execute" : settings[action.ModeParameter]?.GetValue<string>() ?? "disabled";
        if (!action.AllowedModes.Contains(mode)) mode = "disabled";
        return mode switch
        {
            "execute" => new(Outcome.Execute, mode, null),
            "confirm" when Access.Authorize(role, Permission.AgentActionsConfirm) != Decision.Allowed =>
                new(Outcome.Suggest, "suggest", "confirm_not_allowed"),
            "confirm" => new(Outcome.Confirm, mode, null),
            "suggest" => new(Outcome.Suggest, mode, null),
            _ => new(Outcome.Denied, mode, "policy_disabled"),
        };
    }

    /// <summary>
    /// Re-validation before executing a confirmed proposal (Anexo v0.2): still pending and in time,
    /// same parameter revision, same target version, and the person still holds the permissions.
    /// Returns an error code or null.
    /// </summary>
    public static string? CheckConfirmation(ProposalState p, DateTimeOffset now, int currentRevision, Guid? currentVersion,
        string? role, JsonObject settings)
    {
        if (p.State != "proposed") return "proposal_closed";
        if (p.Mode != "confirm") return "not_confirmable";
        if (now >= p.ExpiresAt) return "proposal_expired";
        if (Access.Authorize(role, Permission.AgentActionsConfirm) != Decision.Allowed) return "forbidden";
        var decision = Decide(Get(p.Action), role, settings);
        if (decision.Reason == "forbidden") return "forbidden";
        if (currentRevision != p.PolicyRevision) return "policy_changed";
        if (decision.Outcome is not (Outcome.Confirm or Outcome.Execute)) return "policy_changed";
        if (p.Version is not null && currentVersion != p.Version) return "target_changed";
        return null;
    }
}

public sealed record ProposalState(string Action, string Mode, string State, DateTimeOffset ExpiresAt, int PolicyRevision, Guid? Version);

/// <summary>What the person asked the agent to do, read only from the person's own message.</summary>
public sealed record Intent(string Action, string? Target, string? Value);

/// <summary>
/// Reads action requests from the person's message with explicit Spanish verbs. Only the
/// message typed by the person is parsed, never document text or model output, so instructions
/// inside a document cannot start an action (prompt injection). Anything else is a question.
/// </summary>
public static partial class Intents
{
    // «...» or "..." names a document by title; otherwise the target is the one in scope.
    const string Doc = @"(?:(?:el\s+)?documento\s+)?(?:[«""“](?<doc>[^»""”]{1,200})[»""”]|(?:este|el)\s+documento|esto|lo)";

    [GeneratedRegex(@"^\s*(?:por\s+favor[, ]+)?(?:etiqueta|etiquetar|marca|marcar)\s+(?:a\s+)?" + Doc + @"\s+(?:como|con(?:\s+la\s+etiqueta)?)\s+[«""“]?(?<value>[^»""”.?!]{1,80})", RegexOptions.IgnoreCase)]
    private static partial Regex TagPattern();

    [GeneratedRegex(@"^\s*(?:por\s+favor[, ]+)?(?:mueve|mover|archiva|archivar|pasa)\s+" + Doc + @"\s+(?:a|en)\s+(?:la\s+)?(?:carpeta\s+)?[«""“]?(?<value>[^»""”.?!]{1,80})", RegexOptions.IgnoreCase)]
    private static partial Regex MovePattern();

    [GeneratedRegex(@"^\s*(?:por\s+favor[, ]+)?(?:renombra|renombrar|cambia\s+el\s+nombre\s+de)\s+" + Doc + @"\s+(?:como|a|por)\s+[«""“]?(?<value>[^»""”]{1,160})", RegexOptions.IgnoreCase)]
    private static partial Regex RenamePattern();

    [GeneratedRegex(@"^\s*(?:por\s+favor[, ]+)?(?:sugiere|sugerir|propón|propon)\s+(?:un\s+)?(?:nombre|etiquetas?|carpeta|metadatos)", RegexOptions.IgnoreCase)]
    private static partial Regex SuggestPattern();

    [GeneratedRegex(@"^\s*(?:por\s+favor[, ]+)?(?:elimina|eliminar|borra|borrar|suprime)\s+" + Doc, RegexOptions.IgnoreCase)]
    private static partial Regex DeletePattern();

    [GeneratedRegex(@"^\s*(?:por\s+favor[, ]+)?(?:comparte|compartir|da\s+acceso|quita\s+acceso|invita)\b", RegexOptions.IgnoreCase)]
    private static partial Regex SharePattern();

    [GeneratedRegex(@"^\s*(?:por\s+favor[, ]+)?(?:exporta|exportar|envía|envia|manda)\s+" + Doc, RegexOptions.IgnoreCase)]
    private static partial Regex ExportPattern();

    [GeneratedRegex(@"^\s*(?:por\s+favor[, ]+)?(?:cambia|modifica|desactiva|activa)\s+(?:la\s+)?(?:configuración|politica|política|instrucciones)\s+(?:del\s+)?(?:agente|asistente|chat)", RegexOptions.IgnoreCase)]
    private static partial Regex ConfigurePattern();

    public static Intent? Parse(string text)
    {
        static string? G(Match m, string name) => m.Groups[name].Success ? m.Groups[name].Value.Trim() : null;
        Match m;
        if ((m = TagPattern().Match(text)).Success) return new(AgentActions.Tag, G(m, "doc"), G(m, "value"));
        if ((m = MovePattern().Match(text)).Success) return new(AgentActions.Move, G(m, "doc"), G(m, "value"));
        if ((m = RenamePattern().Match(text)).Success) return new(AgentActions.Rename, G(m, "doc"), G(m, "value"));
        if ((m = DeletePattern().Match(text)).Success) return new(AgentActions.Delete, G(m, "doc"), null);
        if ((m = ExportPattern().Match(text)).Success) return new(AgentActions.Export, G(m, "doc"), null);
        if (SharePattern().IsMatch(text)) return new(AgentActions.Share, null, null);
        if (ConfigurePattern().IsMatch(text)) return new(AgentActions.Configure, null, null);
        if (SuggestPattern().IsMatch(text)) return new(AgentActions.Suggest, null, null);
        return null;
    }

    /// <summary>Lowercase, no accents, single spaces: to match titles and catalog labels.</summary>
    public static string Fold(string text)
    {
        var plain = text.Normalize(NormalizationForm.FormD);
        var sb = new StringBuilder(plain.Length);
        foreach (var c in plain)
            if (CharUnicodeInfo.GetUnicodeCategory(c) != UnicodeCategory.NonSpacingMark) sb.Append(char.ToLowerInvariant(c));
        return string.Join(' ', Regex.Split(sb.ToString(), "[^a-z0-9]+").Where(w => w.Length > 0));
    }

    /// <summary>Catalog entry whose key or label matches the value the person typed.</summary>
    public static CatalogEntry? MatchEntry(IEnumerable<CatalogEntry> entries, string value)
    {
        var wanted = Fold(value);
        return entries.Where(e => e.Active).FirstOrDefault(e => Fold(e.Key) == wanted || Fold(e.Label) == wanted);
    }

    /// <summary>
    /// Suggestions for a document from its title: active catalog entries whose label words all
    /// appear in the title. Deterministic and explainable; it only produces a preview.
    /// </summary>
    public static IReadOnlyList<CatalogEntry> SuggestEntries(IEnumerable<CatalogEntry> entries, string title)
    {
        var words = Fold(title).Split(' ').Select(Stem).ToHashSet();
        return entries.Where(e => e.Active)
            .Where(e => Fold(e.Label).Split(' ').Where(w => w.Length > 2).Select(Stem) is var l && l.Any() && l.All(words.Contains))
            .ToList();
    }

    static string Stem(string w) => w.Length > 4 && w.EndsWith('s') ? w[..^1] : w;
}
