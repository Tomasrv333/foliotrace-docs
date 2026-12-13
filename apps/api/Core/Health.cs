namespace FolioTrace.Core;

public interface IClock
{
    DateTimeOffset UtcNow { get; }
}

public record Health(string Status, DateTimeOffset CheckedAt);

public class CheckHealth(IClock clock)
{
    public Health Execute() => new("ok", clock.UtcNow);
}
