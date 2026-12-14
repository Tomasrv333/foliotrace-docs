using System.Diagnostics;
using System.Diagnostics.Metrics;
using FolioTrace.Core;

/// <summary>
/// O2: operation metrics of a space for its administrators (Operación page): ingestion,
/// searches, chat answers, latency and errors over the last 1, 7 or 30 days. Everything is
/// space-scoped (RLS) and aggregated; no query text, prompt or document content leaves here.
/// The instance-wide view for operators is /metrics (Prometheus) with the Grafana dashboard
/// of deploy/observability.
/// </summary>
static partial class SpaceEndpoints
{
    static void MapOperations(RouteGroupBuilder s)
    {
        s.MapGet("/operations", (HttpContext http, Db db, int? days, string? tz) =>
        {
            var window = days ?? 7;
            if (!Operations.WindowDays.Contains(window)) return Task.FromResult(Invalid("invalid_window", new { allowed = Operations.WindowDays }));
            if (tz is not null && (tz.Length > 64 || tz.Any(c => !(char.IsAsciiLetterOrDigit(c) || c is '/' or '_' or '-' or '+'))))
                return Task.FromResult(Invalid("invalid_timezone"));
            return db.Space(http.Actor().Space, tx => OperationsReport(tx, window, tz ?? "UTC"));
        }).Require(Permission.OperationsRead);
    }

    static async Task<IResult> OperationsReport(Tx tx, int days, string tz)
    {
        if (await tx.Row("SELECT name FROM pg_timezone_names WHERE name=@z", r => r.GetString(0), ("z", tz)) is null)
            return Invalid("invalid_timezone");
        // Buckets (hours for one day, days otherwise) follow the person's time zone.
        await tx.Exec("SELECT set_config('TimeZone', @z, true)", ("z", tz));
        var step = days == 1 ? "hour" : "day";
        var buckets = await tx.Rows(
            "SELECT generate_series(date_trunc(@st, now() - make_interval(days => @d)), date_trunc(@st, now()), ('1 ' || @st)::interval)",
            r => r.Time(0), ("st", step), ("d", days));
        var from = buckets[0];
        DateTimeOffset Key(DateTimeOffset at) => at.ToUniversalTime();

        // Ingestion: the queue now, and the jobs that finished in the window.
        var queue = await tx.Row(
            "SELECT count(*) FILTER (WHERE state='pending'), count(*) FILTER (WHERE state='processing'), " +
            "extract(epoch FROM now() - min(created_at) FILTER (WHERE state='pending'))::float8 FROM ingestion_job",
            r => new { pending = r.GetInt64(0), processing = r.GetInt64(1), oldestPendingSeconds = r.IsDBNull(2) ? (double?)null : Math.Round(r.GetDouble(2)) });
        var finished = await tx.Row(
            "SELECT count(*) FILTER (WHERE state='done'), count(*) FILTER (WHERE state='error'), count(*) FILTER (WHERE state='revoked'), " +
            "count(*) FILTER (WHERE attempts > 1), " +
            "percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM finished_at - created_at) * 1000) FILTER (WHERE state='done'), " +
            "percentile_cont(0.95) WITHIN GROUP (ORDER BY extract(epoch FROM finished_at - created_at) * 1000) FILTER (WHERE state='done') " +
            "FROM ingestion_job WHERE finished_at >= @f",
            r => new
            {
                done = r.GetInt64(0), error = r.GetInt64(1), revoked = r.GetInt64(2), retried = r.GetInt64(3),
                p50Ms = Ms(r, 4), p95Ms = Ms(r, 5),
            }, ("f", from));
        var ingestionSeries = (await tx.Rows(
            "SELECT date_trunc(@st, finished_at), count(*) FILTER (WHERE state='done'), count(*) FILTER (WHERE state IN ('error','revoked')) " +
            "FROM ingestion_job WHERE finished_at >= @f GROUP BY 1",
            r => (At: Key(r.Time(0)), Done: r.GetInt64(1), Failed: r.GetInt64(2)), ("st", step), ("f", from))).ToDictionary(x => x.At);
        // The latest failures with the document they belong to (documents in the trash are left out).
        var failures = await tx.Rows(
            "SELECT j.id, d.id, d.title, j.state, j.last_error, j.finished_at FROM ingestion_job j " +
            "JOIN document d ON d.space=j.space AND d.id=j.doc WHERE j.state IN ('error','revoked') AND j.finished_at >= @f " +
            "AND d.deleted_at IS NULL ORDER BY j.finished_at DESC LIMIT 5",
            r => new { job = r.GetGuid(0), document = new { id = r.GetGuid(1), title = r.GetString(2) }, state = r.GetString(3), error = r.StringOrNull(4), at = r.Time(5) },
            ("f", from));

        // Chat: assistant answers asked in the window, from the time of the question to the last word.
        var chat = await tx.Row(
            "SELECT count(*), count(*) FILTER (WHERE state='completed'), count(*) FILTER (WHERE state='failed'), " +
            "count(*) FILTER (WHERE state='revoked'), count(*) FILTER (WHERE state IN ('pending','streaming')), " +
            "percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM completed_at - created_at) * 1000) FILTER (WHERE state='completed'), " +
            "percentile_cont(0.95) WITHIN GROUP (ORDER BY extract(epoch FROM completed_at - created_at) * 1000) FILTER (WHERE state='completed'), " +
            "percentile_cont(0.5) WITHIN GROUP (ORDER BY (run->>'firstDeltaMs')::float8) FILTER (WHERE run ? 'firstDeltaMs'), " +
            "percentile_cont(0.95) WITHIN GROUP (ORDER BY (run->>'firstDeltaMs')::float8) FILTER (WHERE run ? 'firstDeltaMs') " +
            "FROM chat_message WHERE role='assistant' AND created_at >= @f",
            r => new
            {
                answers = r.GetInt64(0), completed = r.GetInt64(1), failed = r.GetInt64(2), revoked = r.GetInt64(3), inProgress = r.GetInt64(4),
                p50Ms = Ms(r, 5), p95Ms = Ms(r, 6), firstTextP50Ms = Ms(r, 7), firstTextP95Ms = Ms(r, 8),
            }, ("f", from));
        var outcomes = (await tx.Rows(
            "SELECT coalesce(run->>'outcome', 'none'), count(*) FROM chat_message WHERE role='assistant' AND state='completed' AND created_at >= @f GROUP BY 1",
            r => (Outcome: r.GetString(0), Count: r.GetInt64(1)), ("f", from))).ToDictionary(x => x.Outcome, x => x.Count);
        var chatSeries = (await tx.Rows(
            "SELECT date_trunc(@st, created_at), count(*), count(*) FILTER (WHERE state='failed') FROM chat_message " +
            "WHERE role='assistant' AND created_at >= @f GROUP BY 1",
            r => (At: Key(r.Time(0)), Count: r.GetInt64(1), Failed: r.GetInt64(2)), ("st", step), ("f", from))).ToDictionary(x => x.At);

        // Searches: hourly aggregates of migration 017, folded into the window's buckets.
        var stats = await tx.Rows(
            "SELECT date_trunc(@st, hour), kind, outcome, count, total_ms, buckets FROM operation_stat WHERE hour >= @f",
            r => (At: Key(r.Time(0)), Kind: r.GetString(1), Outcome: r.GetString(2), Count: r.GetInt64(3), Ms: r.GetDouble(4),
                Buckets: r.GetFieldValue<long[]>(5)), ("st", step), ("f", from));
        object Searches(string kind)
        {
            var rows = stats.Where(x => x.Kind == kind).ToList();
            var ok = rows.Where(x => x.Outcome is "results" or "empty").ToList();
            var histogram = new long[Operations.Buckets];
            foreach (var row in ok)
                for (var i = 0; i < histogram.Length && i < row.Buckets.Length; i++) histogram[i] += row.Buckets[i];
            var count = ok.Sum(x => x.Count);
            return new
            {
                count = rows.Sum(x => x.Count),
                outcomes = Operations.SearchOutcomes.ToDictionary(o => o, o => rows.Where(x => x.Outcome == o).Sum(x => x.Count)),
                // Latency of the searches that answered (results or nothing relevant).
                avgMs = count == 0 ? (double?)null : Math.Round(ok.Sum(x => x.Ms) / count, 1),
                p50Ms = Operations.Quantile(histogram, 0.5), p95Ms = Operations.Quantile(histogram, 0.95),
                histogram = new { boundsMs = Operations.BoundsMs, counts = histogram },
            };
        }
        long SearchesAt(DateTimeOffset at, Func<string, bool> outcome) =>
            stats.Where(x => x.At == Key(at) && outcome(x.Outcome)).Sum(x => x.Count);
        static bool Failed(string outcome) => outcome is "error" or "unavailable";

        var series = buckets.Select(at => new
        {
            at,
            ingested = ingestionSeries.GetValueOrDefault(Key(at)).Done,
            ingestionErrors = ingestionSeries.GetValueOrDefault(Key(at)).Failed,
            searches = SearchesAt(at, _ => true),
            searchErrors = SearchesAt(at, Failed),
            answers = chatSeries.GetValueOrDefault(Key(at)).Count,
            answerErrors = chatSeries.GetValueOrDefault(Key(at)).Failed,
        }).ToList();

        return Results.Ok(new
        {
            window = new { days, step, timeZone = tz, from, to = DateTimeOffset.UtcNow },
            ingestion = new { queue, finished, failures },
            search = new { app = Searches("search"), api = Searches("api.search") },
            chat = new { chat!.answers, chat.completed, chat.failed, chat.revoked, chat.inProgress, chat.p50Ms, chat.p95Ms, chat.firstTextP50Ms, chat.firstTextP95Ms, outcomes },
            errors = new
            {
                ingestion = finished!.error + finished.revoked,
                search = stats.Where(x => Failed(x.Outcome)).Sum(x => x.Count),
                chat = chat.failed,
            },
            series,
        });
    }

    static double? Ms(Npgsql.NpgsqlDataReader r, int i) => r.IsDBNull(i) ? null : Math.Round(r.GetDouble(i), 1);
}

/// <summary>
/// Records each search in the space's hourly aggregate (operation_stat) and in the FolioTrace
/// meter for /metrics. A failure to record never fails the search; it is counted instead.
/// </summary>
static class OperationStats
{
    static readonly Meter Meter = new("FolioTrace");
    static readonly Counter<long> Requests = Meter.CreateCounter<long>("folio.search.requests", description: "Searches by kind and outcome");
    static readonly Histogram<double> Duration = Meter.CreateHistogram<double>("folio.search.duration", "ms", "Search time by kind");
    static readonly Counter<long> WriteErrors = Meter.CreateCounter<long>("folio.operation_stats.write_errors", description: "Search aggregates that could not be stored");

    public static async Task<IResult> Timed(Db db, Guid space, string kind, CancellationToken aborted, Func<Action<bool>, Task<IResult>> search)
    {
        var clock = Stopwatch.StartNew();
        var insufficient = false;
        var status = 500;
        try
        {
            var result = await search(found => insufficient = !found);
            status = result is IStatusCodeHttpResult { StatusCode: { } code } ? code : 200;
            return result;
        }
        finally
        {
            // A search the caller abandoned says nothing about the service.
            if (!aborted.IsCancellationRequested)
                await Record(db, space, kind, Operations.SearchOutcome(status, insufficient), clock.Elapsed.TotalMilliseconds);
        }
    }

    public static async Task Record(Db db, Guid space, string kind, string outcome, double ms)
    {
        Requests.Add(1, new("kind", kind), new("outcome", outcome));
        if (outcome is "results" or "empty") Duration.Record(ms, new KeyValuePair<string, object?>("kind", kind));
        var bucket = Operations.Bucket(ms);
        var initial = new long[Operations.Buckets];
        initial[bucket] = 1;
        try
        {
            await db.Space(space, tx => tx.Exec(
                "INSERT INTO operation_stat AS o(space,hour,kind,outcome,count,total_ms,buckets) " +
                "VALUES (@s, date_trunc('hour', now(), 'UTC'), @k, @o, 1, @ms, @b) ON CONFLICT (space,hour,kind,outcome) " +
                "DO UPDATE SET count=o.count+1, total_ms=o.total_ms+EXCLUDED.total_ms, buckets[@i]=o.buckets[@i]+1",
                ("s", space), ("k", kind), ("o", outcome), ("ms", ms), ("b", initial), ("i", bucket + 1)));
        }
        catch (Exception)
        {
            WriteErrors.Add(1);
        }
    }
}

/// <summary>
/// Instance-wide ingestion gauges for /metrics: jobs by state, age of the oldest queued job and
/// time to ready of the last hour. Refreshed in the background only when a scraper is configured.
/// </summary>
sealed class IngestionGauges : BackgroundService
{
    static readonly Meter Meter = new("FolioTrace");
    readonly Db db;
    readonly IConfiguration config;
    readonly ILogger<IngestionGauges> log;
    volatile Snapshot current = new([], null, null, null);

    sealed record Snapshot(IReadOnlyList<(string State, long Count)> Jobs, double? OldestPending, double? P50, double? P95);

    public IngestionGauges(Db db, IConfiguration config, ILogger<IngestionGauges> log)
    {
        (this.db, this.config, this.log) = (db, config, log);
        Meter.CreateObservableGauge("folio.ingestion.jobs",
            () => current.Jobs.Select(j => new Measurement<long>(j.Count, new KeyValuePair<string, object?>("state", j.State))),
            description: "Ingestion jobs by state, all spaces");
        Meter.CreateObservableGauge("folio.ingestion.oldest_pending", () => Values(current.OldestPending), "s",
            "Age of the oldest queued ingestion job");
        Meter.CreateObservableGauge("folio.ingestion.ready_p50", () => Values(current.P50), "s",
            "Median time from upload to ready of the jobs finished in the last hour");
        Meter.CreateObservableGauge("folio.ingestion.ready_p95", () => Values(current.P95), "s",
            "95th percentile of time from upload to ready of the jobs finished in the last hour");
    }

    static IEnumerable<Measurement<double>> Values(double? value) => value is { } v ? [new(v)] : [];

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        if (string.IsNullOrEmpty(config["Folio:Telemetry:MetricsToken"])) return;
        var every = TimeSpan.FromSeconds(Math.Max(5, config.GetValue("Folio:Telemetry:IngestionGaugeSeconds", 15.0)));
        while (!stoppingToken.IsCancellationRequested)
        {
            try
            {
                current = await db.Global(async tx =>
                {
                    var jobs = await tx.Rows("SELECT s.state, count(j.*) FROM unnest(ARRAY['pending','processing','done','error','revoked']) AS s(state) " +
                        "LEFT JOIN ingestion_job j ON j.state=s.state GROUP BY s.state ORDER BY s.state",
                        r => (r.GetString(0), r.GetInt64(1)));
                    var times = await tx.Row(
                        "SELECT (SELECT extract(epoch FROM now() - min(created_at))::float8 FROM ingestion_job WHERE state='pending'), " +
                        "percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM finished_at - created_at)), " +
                        "percentile_cont(0.95) WITHIN GROUP (ORDER BY extract(epoch FROM finished_at - created_at)) " +
                        "FROM ingestion_job WHERE state='done' AND finished_at >= now() - interval '1 hour'",
                        r => (Oldest: r.IsDBNull(0) ? (double?)null : r.GetDouble(0), P50: r.IsDBNull(1) ? (double?)null : r.GetDouble(1),
                            P95: r.IsDBNull(2) ? (double?)null : r.GetDouble(2)));
                    return new Snapshot(jobs, times.Oldest, times.P50, times.P95);
                });
                await Task.Delay(every, stoppingToken);
            }
            catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested) { return; }
            catch (Exception e)
            {
                log.LogWarning("ingestion gauges failed: {Error}", e.GetType().Name);
                try { await Task.Delay(every, stoppingToken); } catch (OperationCanceledException) { return; }
            }
        }
    }
}
