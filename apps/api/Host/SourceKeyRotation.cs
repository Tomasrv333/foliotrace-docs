using System.Diagnostics.Metrics;
using System.Security.Cryptography;
using FolioTrace.Core;

/// <summary>
/// F3: rotation of Folio:Sources:Key. The operator sets a new primary key and moves the old one to
/// Folio:Sources:PreviousKeys; this sweep reseals every credential still sealed with a previous key
/// with the primary one, space by space, auditing each connection with the key ids (never the keys).
/// Credentials sealed with a key the instance no longer has are counted as unreadable and left as
/// they are, so putting the key back recovers them. Runs every Folio:Sources:ResealIntervalMinutes
/// (default 60, first sweep shortly after start; 0 disables it) and on demand with `sources-reseal`.
/// `sources-keys` reports how many credentials each key still seals, to know when a previous key
/// can be removed.
/// </summary>
sealed class SourceKeyRotation(Db db, SourceOptions so, ILogger<SourceKeyRotation> log)
{
    static readonly Meter Meter = new("FolioTrace");
    static readonly Counter<long> Resealed = Meter.CreateCounter<long>("folio.sources.credentials_resealed", description: "Source credentials resealed with the primary key");

    public sealed record SpaceResult(Guid Space, int Resealed, int Unreadable, int Remaining);

    public async Task<object> Sweep(CancellationToken ct = default)
    {
        if (so.Keys is not { } keys) return new { configured = false, spaces = Array.Empty<SpaceResult>() };
        var spaces = await db.Global(tx => tx.Rows("SELECT id FROM workspace ORDER BY id", r => r.GetGuid(0)));
        var results = new List<SpaceResult>();
        foreach (var space in spaces)
        {
            ct.ThrowIfCancellationRequested();
            var result = await ResealSpace(keys, space);
            if (result.Resealed + result.Unreadable + result.Remaining > 0) results.Add(result);
        }
        var resealed = results.Sum(r => r.Resealed);
        var unreadable = results.Sum(r => r.Unreadable);
        if (resealed > 0)
        {
            Resealed.Add(resealed);
            log.LogInformation("sources: {Count} credentials resealed with key {KeyId}", resealed, keys.PrimaryId);
        }
        if (unreadable > 0)
            log.LogWarning("sources: {Count} credentials are sealed with a key that is not configured", unreadable);
        return new { configured = true, primary = keys.PrimaryId, resealed, unreadable, remaining = results.Sum(r => r.Remaining), spaces = results };
    }

    async Task<SpaceResult> ResealSpace(SourceKeyring keys, Guid space) => await db.Space(space, async tx =>
    {
        // Rows being refreshed or authorized right now are skipped and seen on the next sweep.
        var pending = await tx.Rows(
            "SELECT connection, key_id, sealed FROM source_credential WHERE key_id<>@p ORDER BY connection FOR UPDATE SKIP LOCKED",
            r => (Connection: r.GetGuid(0), KeyId: r.GetString(1), Sealed: (byte[])r[2]), ("p", keys.PrimaryId));
        int resealed = 0, unreadable = 0;
        foreach (var row in pending)
        {
            (byte[] Sealed, string KeyId)? moved;
            try { moved = keys.Reseal(row.KeyId, space, row.Connection, row.Sealed); }
            catch (CryptographicException) { unreadable++; continue; }
            if (moved is not { } m) continue;
            await tx.Exec("UPDATE source_credential SET sealed=@b, key_id=@k WHERE connection=@c AND key_id=@old",
                ("b", m.Sealed), ("k", m.KeyId), ("c", row.Connection), ("old", row.KeyId));
            await tx.Audit(space, null, "source.credential_resealed", $"source:{row.Connection}", new { fromKey = row.KeyId, toKey = m.KeyId });
            resealed++;
        }
        var remaining = await tx.Row("SELECT count(*)::int FROM source_credential WHERE key_id<>@p", r => r.GetInt32(0), ("p", keys.PrimaryId));
        return new SpaceResult(space, resealed, unreadable, remaining);
    });

    /// <summary>Credentials per key id across spaces, and whether each key is configured.</summary>
    public async Task<object> Status()
    {
        var spaces = await db.Global(tx => tx.Rows("SELECT id FROM workspace ORDER BY id", r => r.GetGuid(0)));
        var counts = new SortedDictionary<string, int>(StringComparer.Ordinal);
        foreach (var space in spaces)
            foreach (var (keyId, count) in await db.Space(space, tx => tx.Rows(
                         "SELECT key_id, count(*)::int FROM source_credential GROUP BY key_id", r => (r.GetString(0), r.GetInt32(1)))))
                counts[keyId] = counts.GetValueOrDefault(keyId) + count;
        var keys = so.Keys;
        if (keys is not null)
            foreach (var id in keys.PreviousIds.Prepend(keys.PrimaryId)) counts.TryAdd(id, 0);
        var list = counts.Select(c => new
        {
            keyId = c.Key, credentials = c.Value,
            role = c.Key == keys?.PrimaryId ? "primary" : keys?.Knows(c.Key) == true ? "previous" : "missing",
        }).ToArray();
        return new
        {
            primary = keys?.PrimaryId,
            previous = keys?.PreviousIds ?? [],
            keys = list,
            // Previous keys can be removed once nothing is sealed with them any more.
            previousRemovable = keys is not null && list.Where(k => k.role == "previous").All(k => k.credentials == 0),
            unreadable = list.Where(k => k.role == "missing").Sum(k => k.credentials),
        };
    }
}

sealed class SourceKeyRotationService(SourceKeyRotation rotation, SourceOptions so, IConfiguration config, ILogger<SourceKeyRotationService> log) : BackgroundService
{
    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        var minutes = config.GetValue("Folio:Sources:ResealIntervalMinutes", 60.0);
        if (minutes <= 0 || so.Keys is null) return;
        var delay = TimeSpan.FromSeconds(Math.Min(minutes * 60, 30));
        while (!stoppingToken.IsCancellationRequested)
        {
            try
            {
                await Task.Delay(delay, stoppingToken);
                await rotation.Sweep(stoppingToken);
            }
            catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested) { return; }
            catch (Exception e) { log.LogWarning("sources reseal failed: {Error}", e.GetType().Name); }
            delay = TimeSpan.FromMinutes(minutes);
        }
    }
}
