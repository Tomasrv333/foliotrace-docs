namespace FolioTrace.Core;

/// <summary>A fragment that the vector search returned, in ranking order, before any filter.</summary>
public sealed record Candidate(Guid Document, Guid Version, Guid Fragment, int Page, string Title, string Text, double Similarity);

/// <summary>
/// Where a candidate ended up: offered to the generator with its evidence number, or left out
/// because it was under the similarity floor, because its page already gave two fragments, or
/// because topK fragments were already offered.
/// </summary>
public sealed record TraceEntry(int Rank, Candidate Candidate, int? N, string Reason);

/// <summary>
/// R2: retrieval traces and feedback. The selection is the one H3/H4 used (floor, two fragments
/// per page, topK by similarity); the trace only records why each candidate was or was not
/// offered, so what the person sees is exactly what the generator received.
/// </summary>
public static class Traces
{
    public const string Offered = "offered";
    public const string BelowFloor = "below_floor";
    public const string PageCap = "page_cap";
    public const string OverTopK = "over_top_k";
    public const int PerPage = 2;

    public static (IReadOnlyList<Evidence> Evidence, IReadOnlyList<TraceEntry> Trace) Select(
        IReadOnlyList<Candidate> ranked, double floor, int topK)
    {
        var above = ranked.Where(c => c.Similarity >= floor).ToList();
        var capped = above.GroupBy(c => (c.Document, c.Version, c.Page)).SelectMany(g => g.Take(PerPage)).ToList();
        var chosen = capped.OrderByDescending(c => c.Similarity).Take(topK).ToList();
        var evidence = chosen
            .Select((c, i) => new Evidence(i + 1, c.Document, c.Version, c.Fragment, c.Page, c.Title, c.Text, Math.Round(c.Similarity, 4)))
            .ToList();
        var numbers = chosen.Select((c, i) => (c.Fragment, N: i + 1)).ToDictionary(x => x.Fragment, x => x.N);
        var kept = capped.Select(c => c.Fragment).ToHashSet();
        var trace = ranked.Select((c, i) => numbers.TryGetValue(c.Fragment, out var n)
                ? new TraceEntry(i + 1, c, n, Offered)
                : new TraceEntry(i + 1, c, null, c.Similarity < floor ? BelowFloor : kept.Contains(c.Fragment) ? OverTopK : PageCap))
            .ToList();
        return (evidence, trace);
    }
}

/// <summary>Verdicts on answers and how a marked answer becomes an evaluation case.</summary>
public static class Feedback
{
    public const string Correct = "correct";
    public const string Incorrect = "incorrect";
    public const int MaxNote = 1000;
    public const int MaxExpected = 2000;

    /// <summary>Returns an error code, or null when the verdict can be stored.</summary>
    public static string? Validate(string? verdict, string? note, string? expected, string messageState, string? outcome)
    {
        if (verdict is not (Correct or Incorrect)) return "invalid_verdict";
        if ((note ?? "").Length > MaxNote || (expected ?? "").Length > MaxExpected) return "invalid_feedback";
        // Only answers to questions have something to evaluate: not actions, failures or revoked runs.
        if (messageState != "completed" || outcome is not ("answered" or "insufficient")) return "not_evaluable";
        return null;
    }

    /// <summary>
    /// The kind of case for the evaluation set. A correct abstention is a question without evidence
    /// (like the "sin evidencia" questions of evals/h3); a wrong abstention means the answer was in
    /// the documents and the retrieval or the generator missed it.
    /// </summary>
    public static string Kind(string verdict, string outcome) => (verdict, outcome) switch
    {
        (Correct, "answered") => "respondida",
        (Correct, _) => "sin_evidencia",
        (_, "answered") => "respuesta_incorrecta",
        _ => "abstencion_indebida",
    };

    /// <summary>What a replay of the case must observe to count as passing.</summary>
    public static string Expectation(string kind) => kind switch
    {
        "respondida" => "answer_citing_same_documents",
        "sin_evidencia" => "abstain",
        "abstencion_indebida" => "answer",
        _ => "different_answer",
    };
}
