using FolioTrace.Core;

var builder = WebApplication.CreateBuilder(args);
builder.Services.AddSingleton<IClock, SystemClock>();
builder.Services.AddTransient<CheckHealth>();
var app = builder.Build();
app.MapGet("/health", (CheckHealth query) => query.Execute());
app.Run();

sealed class SystemClock : IClock
{
    public DateTimeOffset UtcNow => DateTimeOffset.UtcNow;
}
