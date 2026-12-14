using System.Diagnostics.Metrics;
using FolioTrace.Core;

/// <summary>
/// H5 retention (D6 proposal, configurable per space in Parámetros). Conversations without
/// activity for retention.chatDays are deleted with their messages, events, citations and
/// proposals; 0 keeps them. Each purge is audited with its count, never with the content.
/// Versions stay while their document exists. Documents in the trash longer than
/// retention.trashDays are purged with their versions, fragments, citations and objects.
/// Hourly search aggregates (operation_stat, O2) older than Operations.KeepDays are deleted.
/// Runs every Folio:Retention:IntervalMinutes
/// (default 60; 0 disables it) and on demand with the operator command `retention`.
/// </summary>
sealed class Retention(Db db, FolioOptions options, ILogger<Retention> log)
{
    static readonly Meter Meter = new("FolioTrace");
    static readonly Counter<long> Purged = Meter.CreateCounter<long>("folio.retention.conversations_purged", description: "Conversations deleted by retention");
    static readonly Counter<long> TrashPurged = Meter.CreateCounter<long>("folio.retention.documents_purged", description: "Documents purged from the trash by retention");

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
            var trash = await PurgeTrash(space, ct);
            // O2: hourly search aggregates are kept for Operations.KeepDays.
            await db.Space(space, tx => tx.Exec("DELETE FROM operation_stat WHERE hour < now() - make_interval(days => @d)", ("d", Operations.KeepDays)));
            report.Add(new { space, chatDays = outcome.Item1, conversationsPurged = outcome.Item2, trashDays = trash.Days, documentsPurged = trash.Purged.Count });
        }
        return report;
    }

    /// <summary>
    /// Purges the space's documents whose time in the trash ran out. Rows locked by a person
    /// restoring or purging right now are skipped (SKIP LOCKED) and seen on the next sweep.
    /// </summary>
    async Task<(int Days, List<SpaceEndpoints.PurgedDocument> Purged)> PurgeTrash(Guid space, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        var result = await db.Space(space, async tx =>
        {
            var (revision, settings) = await SpaceEndpoints.ActiveSettings(tx);
            var days = (int)Parameters.Number(settings["retention.trashDays"]!);
            var due = await tx.Rows(
                "SELECT id, title FROM document WHERE deleted_at IS NOT NULL AND deleted_at <= now() - make_interval(days => @d) " +
                "ORDER BY deleted_at FOR UPDATE SKIP LOCKED", r => (Id: r.GetGuid(0), Title: r.GetString(1)), ("d", days));
            var purged = new List<SpaceEndpoints.PurgedDocument>();
            foreach (var doc in due)
            {
                if (await SpaceEndpoints.PurgeDocument(tx, space, doc.Id) is not { } done) continue;
                purged.Add(done);
                await tx.Audit(space, null, "document.purged", $"document:{doc.Id}",
                    new { title = doc.Title, done.Versions, done.Fragments, done.Citations, by = "retention", days, revision });
            }
            if (purged.Count > 0)
                await tx.Audit(space, null, "retention.documents_purged", $"space:{space}", new { count = purged.Count, days, revision });
            return (days, purged);
        });
        foreach (var done in result.Item2) SpaceEndpoints.DeleteObjects(options, space, done);
        if (result.Item2.Count > 0)
        {
            TrashPurged.Add(result.Item2.Count);
            log.LogInformation("retention: {Count} documents purged from the trash after {Days} days", result.Item2.Count, result.Item1);
        }
        return result;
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
