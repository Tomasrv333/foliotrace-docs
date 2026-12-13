namespace FolioTrace.Core;

/// <summary>
/// U1: folders form a tree inside the space's `folders` catalog. A folder may name a parent in the
/// same catalog; the API checks every change here before writing it.
/// </summary>
public static class Folders
{
    /// <summary>Deepest level a folder may sit at (a root folder is level 1).</summary>
    public const int MaxDepth = 6;

    /// <summary>Documents moved by one request at most.</summary>
    public const int MaxMove = 100;

    /// <summary>Query value of the library filter for documents without folder. Not a valid catalog key.</summary>
    public const string Unfiled = "_none";

    /// <summary>
    /// Validates giving <paramref name="key"/> the parent <paramref name="parent"/>, given every
    /// folder of the space as key → parent. Returns an error code or null.
    /// </summary>
    public static string? CheckParent(string key, string? parent, IReadOnlyDictionary<string, string?> tree)
    {
        if (parent is null) return Depth(key, null, tree) > MaxDepth ? "folder_too_deep" : null;
        if (parent == key) return "folder_cycle";
        if (!tree.ContainsKey(parent)) return "unknown_parent";
        // Walking up from the new parent must never reach the folder itself.
        var seen = new HashSet<string>();
        for (var at = parent; at is not null; at = tree.GetValueOrDefault(at))
        {
            if (at == key) return "folder_cycle";
            if (!seen.Add(at)) return "folder_cycle";
        }
        return Depth(key, parent, tree) > MaxDepth ? "folder_too_deep" : null;
    }

    /// <summary>
    /// Depth of the deepest folder under <paramref name="key"/> once it hangs from
    /// <paramref name="parent"/>: the level of the parent plus the height of the subtree.
    /// </summary>
    static int Depth(string key, string? parent, IReadOnlyDictionary<string, string?> tree)
    {
        var level = 0;
        for (var at = parent; at is not null && level <= MaxDepth; at = tree.GetValueOrDefault(at)) level++;
        return level + Height(key, tree, 0);
    }

    static int Height(string key, IReadOnlyDictionary<string, string?> tree, int guard)
    {
        if (guard > MaxDepth) return guard;
        var children = tree.Where(e => e.Value == key && e.Key != key).Select(e => e.Key).ToList();
        return 1 + (children.Count == 0 ? 0 : children.Max(c => Height(c, tree, guard + 1)));
    }

    /// <summary>Key and every descendant, for the deep filter and the subtree count.</summary>
    public static HashSet<string> Subtree(string key, IReadOnlyDictionary<string, string?> tree)
    {
        var result = new HashSet<string> { key };
        var queue = new Queue<string>([key]);
        while (queue.TryDequeue(out var at))
            foreach (var child in tree.Where(e => e.Value == at).Select(e => e.Key))
                if (result.Add(child)) queue.Enqueue(child);
        return result;
    }
}
