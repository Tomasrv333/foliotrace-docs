namespace FolioTrace.Core;

/// <summary>
/// O2: operation metrics of a space (Operación page). Searches are added up per hour in fixed
/// latency buckets, so percentiles are estimated from the bucket counts; ingestion and chat
/// percentiles come exact from their own tables.
/// </summary>
public static class Operations
{
    /// <summary>Upper bounds of the latency buckets in milliseconds; one more bucket counts the rest.</summary>
    public static readonly IReadOnlyList<double> BoundsMs = [50, 100, 250, 500, 1000, 2500, 5000, 10000, 30000];

    public static int Buckets => BoundsMs.Count + 1;

    public static readonly IReadOnlyList<int> WindowDays = [1, 7, 30];

    /// <summary>Days of hourly search aggregates kept; older rows are deleted by retention.</summary>
    public const int KeepDays = 90;

    public static readonly IReadOnlyList<string> SearchOutcomes = ["results", "empty", "invalid", "unavailable", "error"];

    /// <summary>Zero-based bucket of a duration.</summary>
    public static int Bucket(double ms)
    {
        for (var i = 0; i < BoundsMs.Count; i++) if (ms <= BoundsMs[i]) return i;
        return BoundsMs.Count;
    }

    /// <summary>
    /// Quantile estimated from bucket counts by linear interpolation inside the bucket, as
    /// Prometheus' histogram_quantile does. The overflow bucket answers with the last bound.
    /// Null when nothing was counted.
    /// </summary>
    public static double? Quantile(IReadOnlyList<long> buckets, double q)
    {
        if (buckets.Count != Buckets) throw new ArgumentException("bucket count", nameof(buckets));
        var total = buckets.Sum();
        if (total == 0) return null;
        var rank = q * total;
        long seen = 0;
        for (var i = 0; i < buckets.Count; i++)
        {
            if (buckets[i] == 0) { continue; }
            if (seen + buckets[i] >= rank)
            {
                if (i == BoundsMs.Count) return BoundsMs[^1];
                var lower = i == 0 ? 0 : BoundsMs[i - 1];
                return Math.Round(lower + (BoundsMs[i] - lower) * ((rank - seen) / buckets[i]), 1);
            }
            seen += buckets[i];
        }
        return BoundsMs[^1];
    }

    /// <summary>Outcome of a search from its HTTP status and whether it found anything.</summary>
    public static string SearchOutcome(int status, bool insufficient) => status switch
    {
        200 => insufficient ? "empty" : "results",
        400 or 422 => "invalid",
        503 => "unavailable",
        _ => "error",
    };
}
