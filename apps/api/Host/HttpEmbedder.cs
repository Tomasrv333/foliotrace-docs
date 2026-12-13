using System.Net.Http.Json;
using System.Text.Json.Nodes;
using FolioTrace.Core;

/// <summary>
/// OpenAI-compatible /v1/embeddings adapter (the llama.cpp server of infra/embed or a hosted
/// provider). Questions carry the model's query prompt; vectors are L2-normalized like the
/// worker's, so cosine in pgvector compares the same quantities.
/// </summary>
sealed class HttpEmbedder(HttpClient http, EmbeddingModel model) : IEmbedder
{
    int dims;

    public string Name => model.Name;
    public int Dims => dims;
    public EmbeddingModel Model => model;

    public float[] Embed(string text) => Post(model.DocumentPrompt + text, default).GetAwaiter().GetResult();

    public Task<float[]> EmbedQueryAsync(string text, CancellationToken ct = default) => Post(model.QueryPrompt + text, ct);

    async Task<float[]> Post(string input, CancellationToken ct)
    {
        using var res = await http.PostAsJsonAsync("v1/embeddings", new { input = new[] { input }, model = model.Name }, ct);
        res.EnsureSuccessStatusCode();
        var body = await res.Content.ReadFromJsonAsync<JsonObject>(ct);
        var values = body!["data"]![0]!["embedding"]!.AsArray().Select(v => v!.GetValue<double>()).ToArray();
        var norm = Math.Sqrt(values.Sum(v => v * v));
        dims = values.Length;
        return values.Select(v => (float)(norm > 0 ? v / norm : v)).ToArray();
    }
}
