using System.Text.RegularExpressions;

namespace FolioTrace.Core;

/// <summary>Parent is only used by the folders catalog (U1): a folder may hang from another folder.</summary>
public record CatalogEntry(string Key, string Label, bool Active, int Sort, string? Parent = null);

/// <summary>Catalog names and key rules stay in code; entries are data per space.</summary>
public static partial class Catalogs
{
    public static readonly IReadOnlyDictionary<string, string> Names = new Dictionary<string, string>
    {
        ["tags"] = "Etiquetas",
        ["document-types"] = "Tipos documentales",
        ["folders"] = "Carpetas",
    };

    [GeneratedRegex("^[a-z0-9][a-z0-9-]{0,62}$")]
    private static partial Regex KeyPattern();

    public static bool Exists(string catalog) => Names.ContainsKey(catalog);

    public static string? Validate(CatalogEntry entry)
    {
        if (!KeyPattern().IsMatch(entry.Key)) return "key";
        if (string.IsNullOrWhiteSpace(entry.Label) || entry.Label.Length > 80) return "label";
        return entry.Sort is < 0 or > 9999 ? "sort" : null;
    }
}
