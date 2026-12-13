using System.Net.Http.Json;
using System.Runtime.CompilerServices;
using System.Text.Json.Nodes;
using FolioTrace.Core;

/// <summary>
/// OpenAI-compatible /v1/chat/completions adapter with streaming (the llama.cpp server of
/// infra/embed serving a chat GGUF, or a hosted endpoint). The JSON schema constrains the output
/// (llama.cpp turns it into a grammar); temperature 0 keeps runs repeatable.
/// </summary>
sealed class HttpGenerator(HttpClient http, string model, string? apiKey) : IGenerator
{
    public string Name => model;

    public async IAsyncEnumerable<string> StreamAsync(GenerationRequest request, [EnumeratorCancellation] CancellationToken ct)
    {
        var body = new JsonObject
        {
            ["model"] = model,
            ["stream"] = true,
            ["temperature"] = 0,
            ["max_tokens"] = request.MaxTokens,
            ["messages"] = new JsonArray(
                new JsonObject { ["role"] = "system", ["content"] = request.System },
                new JsonObject { ["role"] = "user", ["content"] = request.User }),
            ["response_format"] = new JsonObject
            {
                ["type"] = "json_schema",
                ["json_schema"] = new JsonObject { ["name"] = "respuesta", ["schema"] = request.Schema.DeepClone() },
            },
            // Qwen3: answer directly, without a hidden reasoning block.
            ["chat_template_kwargs"] = new JsonObject { ["enable_thinking"] = false },
        };
        using var message = new HttpRequestMessage(HttpMethod.Post, "v1/chat/completions") { Content = JsonContent.Create(body) };
        if (!string.IsNullOrEmpty(apiKey)) message.Headers.Authorization = new("Bearer", apiKey);
        using var res = await http.SendAsync(message, HttpCompletionOption.ResponseHeadersRead, ct);
        res.EnsureSuccessStatusCode();
        using var reader = new StreamReader(await res.Content.ReadAsStreamAsync(ct));
        while (await reader.ReadLineAsync(ct) is { } line)
        {
            if (!line.StartsWith("data:")) continue;
            var data = line[5..].Trim();
            if (data == "[DONE]") yield break;
            var delta = JsonNode.Parse(data)?["choices"]?[0]?["delta"]?["content"]?.GetValue<string>();
            if (!string.IsNullOrEmpty(delta)) yield return delta;
        }
    }
}
