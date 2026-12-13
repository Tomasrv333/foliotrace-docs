using System.Diagnostics.Metrics;
using FolioTrace.Core;

/// <summary>
/// H5 retention (D6 proposal, configurable per space in Parámetros). Conversations without
/// activity for retention.chatDays are deleted with their messages, events, citations and
/// proposals; 0 keeps them. Each purge is audited with its count, never with the content.
/// Versions stay while their document exists. Runs every Folio:Retention:IntervalMinutes
/// (default 60; 0 disables it) and on demand with the operator command `retention`.
/// </summary>
sealed class Retention(Db db, ILogger<Retention> log)
{
    static readonly Meter Meter = new("FolioTrace");
    static readonly Counter<long> Purged = Meter.CreateCounter<long>("folio.retention.conversations_purged", description: "Conversations deleted by retention");

    public async Task<IReadOnlyList<object>> Sweep(CancellationToken ct = default)
    {
        var spaces = await db.Global(tx => tx.Rows("SELECT id FROM workspace ORDER BY id", r => r.GetGuid(0)));
        var report = new List<object>();
        foreach (var space in spaces)
        {
            ct.ThrowIfCancellationRequested();
            var outcome = await db.Space(space, async tx =>
            {
                var (revision, settings) = await SpaceEndpoints.ActiveSettings(tx);
                var days = (int)Parameters.Number(settings["retention.chatDays"]!);
                if (days == 0) return (days, 0);
                var deleted = await tx.Exec("DELETE FROM conversation WHERE updated_at < now() - make_interval(days => @d)", ("d", days));
                if (deleted > 0)
                    await tx.Audit(space, null, "retention.conversations_purged", $"space:{space}", new { count = deleted, days, revision });
                return (days, deleted);
            });
            if (outcome.Item2 > 0)
            {
                Purged.Add(outcome.Item2);
                log.LogInformation("retention: {Count} conversations purged after {Days} days", outcome.Item2, outcome.Item1);
            }
            report.Add(new { space, chatDays = outcome.Item1, conversationsPurged = outcome.Item2 });
        }
        return report;
    }
}

sealed class RetentionService(Retention retention, IConfiguration config, ILogger<RetentionService> log) : BackgroundService
{
    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        var minutes = config.GetValue("Folio:Retention:IntervalMinutes", 60.0);
        if (minutes <= 0) return;
        // First sweep shortly after start, then on the interval.
        var delay = TimeSpan.FromMinutes(Math.Min(minutes, 1));
        while (!stoppingToken.IsCancellationRequested)
        {
            try
            {
                await Task.Delay(delay, stoppingToken);
                await retention.Sweep(stoppingToken);
            }
            catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested) { return; }
            catch (Exception e) { log.LogWarning("retention sweep failed: {Error}", e.GetType().Name); }
            delay = TimeSpan.FromMinutes(minutes);
        }
    }
}
