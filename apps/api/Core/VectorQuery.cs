using System.Text.RegularExpressions;

namespace FolioTrace.Core;

/// <summary>
/// R3: the nearest fragments of a space for one embedding model, written so PostgreSQL can serve
/// it with that model's partial HNSW index (infra/018.sql) instead of scanning every fragment.
///
/// Three things make the index usable, and docs/adr/018-hnsw-por-modelo.md measures each one:
/// the order is exactly the indexed expression (embedding::vector(dims), with no tie-breaker),
/// the model is a literal (it proves the partial index predicate WHERE model = '...'), and the
/// visibility checks (active ready version, not in the trash, origin) are a scalar subquery the
/// planner keeps as a filter on the index scan instead of turning it into a join it starts from.
/// With hnsw.iterative_scan the index keeps scanning when that filter rejects candidates.
///
/// Callers order the outer query by distance and then fragment id, so ties stay deterministic.
/// A narrow scope (a list of documents) uses the exact distance: few fragments, no index needed.
/// </summary>
public static partial class VectorQuery
{
    /// <summary>Candidates the HNSW search keeps per query (pgvector default 40). 100 is the R3 measure.</summary>
    public const int EfSearch = 100;

    /// <summary>Transaction settings for a search; run before <see cref="Nearest"/>.</summary>
    public static readonly string Session =
        $"SET LOCAL hnsw.ef_search = {EfSearch}; SET LOCAL hnsw.iterative_scan = relaxed_order";

    [GeneratedRegex("^[A-Za-z0-9._-]{1,120}$")]
    private static partial Regex SafeModel();

    /// <summary>The index name infra/018.sql gives a model (fragment_hnsw_ + 16 hex of md5(model:dims)).</summary>
    public static string IndexName(string model, int dims)
    {
        var hash = System.Security.Cryptography.MD5.HashData(System.Text.Encoding.UTF8.GetBytes($"{model}:{dims}"));
        return "fragment_hnsw_" + Convert.ToHexStringLower(hash)[..16];
    }

    /// <summary>The expression the index of a model is built on.</summary>
    public static string Distance(int dims, bool exact) =>
        exact ? "f.embedding <=> @q::vector" : $"f.embedding::vector({dims}) <=> @q::vector({dims})";

    /// <summary>
    /// Columns: space, doc, version, id, page, location (text), body, distance. Parameters:
    /// @s (space), @q (query vector as text), @k (limit) and whatever the filters use.
    /// <paramref name="fragmentFilter"/> is ANDed on fragment f; <paramref name="visibleFilter"/>
    /// inside the visibility subquery, where document d, document_version v and source_item si are in scope.
    /// </summary>
    public static string Nearest(string model, int dims, bool exact = false, string fragmentFilter = "", string visibleFilter = "")
    {
        if (!SafeModel().IsMatch(model)) throw new ArgumentException($"Unsafe embedding model name {model}");
        if (dims is < 1 or > 16000) throw new ArgumentOutOfRangeException(nameof(dims));
        var distance = Distance(dims, exact);
        return
            $"SELECT f.space, f.doc, f.version, f.id, f.page, f.location::text AS location, f.body, {distance} AS distance " +
            $"FROM fragment f WHERE f.space=@s AND f.model='{model}' {fragmentFilter} " +
            "AND (SELECT true FROM document d " +
            "JOIN document_version v ON v.space=d.space AND v.doc=d.id AND v.id=d.active_version " +
            "LEFT JOIN source_item si ON si.space=d.space AND si.doc=d.id " +
            "WHERE d.space=f.space AND d.id=f.doc AND d.active_version=f.version AND v.state='ready' AND d.deleted_at IS NULL " +
            $"{visibleFilter} LIMIT 1) " +
            $"ORDER BY {distance} LIMIT @k";
    }

    /// <summary>Origin filter (@src: null, "library" or a connection id) for <see cref="Nearest"/>'s visibleFilter.</summary>
    public const string OriginFilter =
        "AND (@src::text IS NULL OR (@src::text='library' AND si.doc IS NULL) OR si.connection::text=@src::text)";
}
