namespace FolioTrace.Core;

/// <summary>
/// Scopes of the external API (/api/v1). A service identity holds scopes, never a role, and
/// belongs to exactly one space. D6 proposes two consumers: an intranet or ERP that lists
/// documents (documents.read) and a question bot that searches with citations (search.query).
/// </summary>
public static class ServiceScopes
{
    public const string DocumentsRead = "documents.read";
    public const string SearchQuery = "search.query";

    public static readonly IReadOnlyList<string> All = [DocumentsRead, SearchQuery];

    /// <summary>Validates the scopes asked for a new client. Returns them sorted and distinct, or null.</summary>
    public static string[]? ForClient(IEnumerable<string?>? requested)
    {
        var list = requested?.ToList();
        if (list is null || list.Count == 0 || list.Any(s => s is null || !All.Contains(s))) return null;
        return [.. list.Distinct().Order(StringComparer.Ordinal)!];
    }

    /// <summary>
    /// The scopes of a token: what the client asked for (space separated, RFC 6749 §3.3) within
    /// what it was granted. Without a request the token carries every granted scope.
    /// Returns null when a requested scope is unknown or not granted (invalid_scope).
    /// </summary>
    public static string[]? ForToken(string? requested, IReadOnlyCollection<string> granted)
    {
        if (string.IsNullOrWhiteSpace(requested)) return [.. granted.Order(StringComparer.Ordinal)];
        var asked = requested.Split(' ', StringSplitOptions.RemoveEmptyEntries).Distinct().ToList();
        if (asked.Any(s => !granted.Contains(s))) return null;
        return [.. asked.Order(StringComparer.Ordinal)];
    }
}

/// <summary>Validation of service clients and their credentials.</summary>
public static class ServiceClients
{
    public const int MaxNameLength = 80;
    public static readonly TimeSpan MaxRotationGrace = TimeSpan.FromDays(7);

    public static bool ValidName(string? name) =>
        name is not null && name.Trim().Length is > 0 and <= MaxNameLength && !name.Any(char.IsControl);

    /// <summary>
    /// A secret is accepted if it matches the current hash, or the previous one while its grace
    /// period lasts. Both comparisons run so timing does not reveal which one matched.
    /// </summary>
    public static bool SecretMatches(string presentedHash, string currentHash, string? previousHash,
        DateTimeOffset? previousExpires, DateTimeOffset now)
    {
        static bool Same(string a, string? b) => b is not null && a.Length == b.Length &&
            System.Security.Cryptography.CryptographicOperations.FixedTimeEquals(
                System.Text.Encoding.ASCII.GetBytes(a), System.Text.Encoding.ASCII.GetBytes(b));
        var current = Same(presentedHash, currentHash);
        var previous = Same(presentedHash, previousHash) && previousExpires > now;
        return current | previous;
    }
}

/// <summary>
/// Requests per client and fixed one-minute window. In memory, per API instance: a deployment
/// with several instances divides the limit by their number (documented in the runbook).
/// </summary>
public sealed class Quota(IClock clock)
{
    readonly Dictionary<string, (long Window, int Count)> windows = [];

    /// <summary>Takes one request. On refusal returns the seconds until the window resets.</summary>
    public bool TryTake(string key, int perMinute, out int retryAfterSeconds)
    {
        var now = clock.UtcNow.ToUnixTimeSeconds();
        var window = now / 60;
        lock (windows)
        {
            if (windows.Count > 10_000)
                foreach (var stale in windows.Where(w => w.Value.Window < window).Select(w => w.Key).ToList()) windows.Remove(stale);
            var (w, count) = windows.GetValueOrDefault(key);
            if (w != window) count = 0;
            if (count >= perMinute)
            {
                retryAfterSeconds = (int)((window + 1) * 60 - now);
                return false;
            }
            windows[key] = (window, count + 1);
            retryAfterSeconds = 0;
            return true;
        }
    }
}

/// <summary>Opaque cursor of the external API: the last id of the previous page.</summary>
public static class Cursor
{
    public static string Encode(Guid last) =>
        Convert.ToBase64String(last.ToByteArray()).TrimEnd('=').Replace('+', '-').Replace('/', '_');

    public static bool TryDecode(string? cursor, out Guid? after)
    {
        after = null;
        if (string.IsNullOrEmpty(cursor)) return true;
        if (cursor.Length != 22) return false;
        try
        {
            var bytes = Convert.FromBase64String(cursor.Replace('-', '+').Replace('_', '/') + "==");
            after = new Guid(bytes);
            return true;
        }
        catch (FormatException) { return false; }
    }
}
