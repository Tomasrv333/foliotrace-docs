using System.Collections.Concurrent;
using System.Diagnostics.Metrics;
using System.Globalization;
using System.Text;

/// <summary>
/// H5 telemetry without extra dependencies. A MeterListener aggregates the platform meters
/// (ASP.NET Core requests by route template, Kestrel, Npgsql, .NET runtime) and FolioTrace's own,
/// and /metrics serves them in the Prometheus text format to a scraper holding
/// Folio:Telemetry:MetricsToken. Without that token the endpoint does not exist (404).
/// Tags carry route templates, methods, status codes and outcomes, never paths with ids,
/// queries, emails, prompts or document text.
/// </summary>
sealed class Telemetry : IDisposable
{
    static readonly string[] Meters =
    [
        "FolioTrace", "Microsoft.AspNetCore.Hosting", "Microsoft.AspNetCore.Server.Kestrel",
        "Microsoft.AspNetCore.Routing", "Npgsql", "System.Runtime",
    ];
    // Seconds; also used for millisecond histograms scaled by their unit.
    static readonly double[] Bounds = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60];

    readonly MeterListener listener = new();
    readonly ConcurrentDictionary<(string Name, string Tags), Series> series = new();

    sealed class Series(string kind, string unit, string description)
    {
        public readonly string Kind = kind, Unit = unit, Description = description;
        public double Value;            // counter sum or last gauge value
        public long Count;              // histogram
        public double Sum;
        public readonly long[] Buckets = new long[Bounds.Length];
    }

    public Telemetry()
    {
        listener.InstrumentPublished = (instrument, l) =>
        {
            if (Meters.Contains(instrument.Meter.Name)) l.EnableMeasurementEvents(instrument);
        };
        listener.SetMeasurementEventCallback<long>((i, v, tags, _) => Record(i, v, tags));
        listener.SetMeasurementEventCallback<int>((i, v, tags, _) => Record(i, v, tags));
        listener.SetMeasurementEventCallback<double>((i, v, tags, _) => Record(i, v, tags));
        listener.SetMeasurementEventCallback<float>((i, v, tags, _) => Record(i, v, tags));
        listener.Start();
    }

    void Record(Instrument instrument, double value, ReadOnlySpan<KeyValuePair<string, object?>> tags)
    {
        var kind = instrument switch
        {
            Histogram<long> or Histogram<double> or Histogram<int> or Histogram<float> => "histogram",
            ObservableGauge<long> or ObservableGauge<double> or ObservableGauge<int> or ObservableGauge<float>
                or ObservableUpDownCounter<long> or ObservableUpDownCounter<double> or ObservableUpDownCounter<int> => "gauge",
            UpDownCounter<long> or UpDownCounter<double> or UpDownCounter<int> => "updown",
            ObservableCounter<long> or ObservableCounter<double> or ObservableCounter<int> => "observed",
            _ => "counter",
        };
        var labels = new StringBuilder();
        foreach (var tag in tags)
        {
            if (labels.Length > 0) labels.Append(',');
            labels.Append(Sanitize(tag.Key)).Append("=\"")
                .Append(Convert.ToString(tag.Value, CultureInfo.InvariantCulture)?.Replace("\\", "\\\\").Replace("\"", "\\\"").Replace("\n", " "))
                .Append('"');
        }
        var s = series.GetOrAdd((instrument.Name, labels.ToString()), _ => new Series(kind, instrument.Unit ?? "", instrument.Description ?? ""));
        lock (s)
        {
            switch (kind)
            {
                case "histogram":
                    s.Count++;
                    s.Sum += value;
                    var seconds = s.Unit == "ms" ? value / 1000 : value;
                    for (var b = 0; b < Bounds.Length; b++) if (seconds <= Bounds[b]) s.Buckets[b]++;
                    break;
                case "counter" or "updown": s.Value += value; break;
                default: s.Value = value; break; // observed values are totals or current levels
            }
        }
    }

    static string Sanitize(string name)
    {
        var sb = new StringBuilder(name.Length);
        foreach (var c in name) sb.Append(char.IsAsciiLetterOrDigit(c) ? c : '_');
        return sb.ToString();
    }

    /// <summary>Prometheus text exposition (version 0.0.4).</summary>
    public string Scrape()
    {
        listener.RecordObservableInstruments();
        var text = new StringBuilder();
        foreach (var group in series.OrderBy(p => p.Key.Name).ThenBy(p => p.Key.Tags).GroupBy(p => p.Key.Name))
        {
            var first = group.First().Value;
            var name = Sanitize(group.Key);
            var type = first.Kind switch { "histogram" => "histogram", "counter" or "observed" => "counter", _ => "gauge" };
            if (type == "counter" && !name.EndsWith("_total")) name += "_total";
            if (first.Description.Length > 0) text.Append("# HELP ").Append(name).Append(' ').Append(first.Description.Replace("\n", " ")).Append('\n');
            text.Append("# TYPE ").Append(name).Append(' ').Append(type).Append('\n');
            foreach (var (key, s) in group)
            {
                lock (s)
                {
                    string With(string extra) => "{" + string.Join(",", new[] { key.Tags, extra }.Where(x => x.Length > 0)) + "}";
                    if (type != "histogram")
                    {
                        text.Append(name).Append(With("")).Append(' ').Append(s.Value.ToString(CultureInfo.InvariantCulture)).Append('\n');
                        continue;
                    }
                    var scale = s.Unit == "ms" ? 1000 : 1;
                    for (var b = 0; b < Bounds.Length; b++)
                        text.Append(name).Append("_bucket").Append(With($"le=\"{(Bounds[b] * scale).ToString(CultureInfo.InvariantCulture)}\""))
                            .Append(' ').Append(s.Buckets[b]).Append('\n');
                    text.Append(name).Append("_bucket").Append(With("le=\"+Inf\"")).Append(' ').Append(s.Count).Append('\n');
                    text.Append(name).Append("_sum").Append(With("")).Append(' ').Append(s.Sum.ToString(CultureInfo.InvariantCulture)).Append('\n');
                    text.Append(name).Append("_count").Append(With("")).Append(' ').Append(s.Count).Append('\n');
                }
            }
        }
        return text.ToString();
    }

    public static void Map(WebApplication app)
    {
        var token = app.Configuration["Folio:Telemetry:MetricsToken"];
        if (string.IsNullOrEmpty(token)) return;
        var expected = Encoding.UTF8.GetBytes("Bearer " + token);
        app.MapGet("/metrics", (HttpContext http, Telemetry telemetry) =>
        {
            var presented = Encoding.UTF8.GetBytes(http.Request.Headers.Authorization.ToString());
            if (!System.Security.Cryptography.CryptographicOperations.FixedTimeEquals(presented, expected))
                return Results.Json(new { error = "unauthenticated" }, statusCode: 401);
            return Results.Text(telemetry.Scrape(), "text/plain; version=0.0.4; charset=utf-8");
        });
    }

    public void Dispose() => listener.Dispose();
}
