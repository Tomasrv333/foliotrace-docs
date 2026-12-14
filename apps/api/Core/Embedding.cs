using System.Globalization;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;

namespace FolioTrace.Core;

public interface IEmbedder
{
    string Name { get; }
    int Dims { get; }
    /// <summary>Vector of a fragment (document side).</summary>
    float[] Embed(string text);
    /// <summary>Vector of a question. Real models use a query prompt that differs from fragments.</summary>
    Task<float[]> EmbedQueryAsync(string text, CancellationToken ct = default);
}

/// <summary>
/// An embedding model served over HTTP and its calibration. Prompts must match
/// workers/ingestion/folio/embed.py (MODELS) so questions and fragments live in the same space.
/// MinSimilarity is the vector floor frozen on evals/h3/ajuste.json (evals/h3/umbrales.json);
/// a test fails if either side changes alone.
/// </summary>
public sealed record EmbeddingModel(string Name, string QueryPrompt, string DocumentPrompt, double MinSimilarity);

public static class EmbeddingModels
{
    public static readonly IReadOnlyDictionary<string, EmbeddingModel> Known = new Dictionary<string, EmbeddingModel>
    {
        ["embeddinggemma-300m-q8_0"] = new("embeddinggemma-300m-q8_0",
            "task: search result | query: ", "title: none | text: ", 0.5305),
        ["qwen3-embedding-0.6b-f16"] = new("qwen3-embedding-0.6b-f16",
            "Instruct: Dada una pregunta, recupera el fragmento de documento que la responde\nQuery: ", "", 0.5219),
        ["granite-embedding-multilingual-278m-f16"] = new("granite-embedding-multilingual-278m-f16", "", "", 0.6781),
    };

    /// <summary>
    /// Deterministic doubles, always available (workers/ingestion/folio/embed.py LEXICAL). The
    /// second one lets a model change (R1) be tested end to end without downloading a model.
    /// </summary>
    public static readonly IReadOnlyDictionary<string, int> Lexical = new Dictionary<string, int>
    {
        ["folio-lexical-hash-v1"] = 256,
        ["folio-lexical-hash-v1-512"] = 512,
    };

    /// <summary>"model=url;model=url" (Folio:Embedder:Others). Unknown models are rejected.</summary>
    public static IReadOnlyList<(EmbeddingModel Model, string Url)> ParseOthers(string? value)
    {
        var result = new List<(EmbeddingModel, string)>();
        foreach (var pair in (value ?? "").Split([';', ','], StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries))
        {
            var at = pair.IndexOf('=');
            if (at <= 0 || at == pair.Length - 1) throw new ArgumentException($"Folio:Embedder:Others: expected model=url, got {pair}");
            var name = pair[..at];
            if (!Known.TryGetValue(name, out var model)) throw new ArgumentException($"Unknown embedding model {name}");
            result.Add((model, pair[(at + 1)..]));
        }
        return result;
    }
}

/// <summary>
/// Every model this instance can embed questions with (R1). Each space answers with its own
/// active model (index_state) until a reindex switches it, so the API must reach that model.
/// Default embeds questions in a space that has no index yet; the worker's default must match.
/// </summary>
public sealed class EmbedderSet
{
    readonly Dictionary<string, IEmbedder> byName = [];

    public EmbedderSet(IEmbedder primary, IEnumerable<IEmbedder>? others = null)
    {
        foreach (var (name, dims) in EmbeddingModels.Lexical) byName[name] = new LexicalHashEmbedder(dims, name);
        foreach (var e in others ?? []) byName[e.Name] = e;
        byName[primary.Name] = primary;
        Default = primary;
    }

    public IEmbedder Default { get; }

    public IEmbedder? Get(string? name) => name is not null && byName.TryGetValue(name, out var e) ? e : null;

    public IReadOnlyList<string> Names => [.. byName.Keys.Order(StringComparer.Ordinal)];

    /// <summary>The vector floor calibrated for a model (H3); the parameter's own default for the doubles.</summary>
    public static double Floor(string model) => EmbeddingModels.Known.TryGetValue(model, out var m) ? m.MinSimilarity
        : Parameters.Number(Parameters.Definitions.Single(d => d.Key == "retrieval.minSimilarity").Default);

    /// <summary>
    /// The similarity floor a space applies with its active model. A space that kept the instance
    /// calibration (it never chose another value) follows its model: after a switch to a model
    /// with another calibration, the old floor would let noise in or hide good answers.
    /// A value the space chose itself always wins.
    /// </summary>
    public static double EffectiveFloor(double configured, string model)
    {
        var instance = Parameters.Number(Parameters.Defaults()["retrieval.minSimilarity"]!);
        return Math.Abs(configured - instance) < 1e-9 ? Floor(model) : configured;
    }
}

/// <summary>
/// Port of workers/ingestion/folio/embed.py (folio-lexical-hash-v1). Query vectors must match
/// the worker's fragment vectors exactly, so both implementations are tested on the same input.
/// </summary>
public sealed partial class LexicalHashEmbedder(int dims = 256, string name = "folio-lexical-hash-v1") : IEmbedder
{
    static readonly HashSet<string> Stopwords =
    [
        .. "a al como con cual cuales de del desde donde el en es esta este hay la las lo los me mi para por que quien se su sus tengo un una uno y".Split(' '),
    ];

    public string Name => name;
    public int Dims => dims;

    [GeneratedRegex("[a-z0-9]+")]
    private static partial Regex Word();

    public static List<string> Tokens(string text)
    {
        var decomposed = text.ToLowerInvariant().Normalize(NormalizationForm.FormKD);
        var plain = new StringBuilder();
        foreach (var c in decomposed)
            if (CharUnicodeInfo.GetUnicodeCategory(c) != UnicodeCategory.NonSpacingMark) plain.Append(c);
        var result = new List<string>();
        foreach (Match m in Word().Matches(plain.ToString()))
        {
            var word = m.Value;
            if (Stopwords.Contains(word)) continue;
            if (word.Length > 4 && word.EndsWith('s')) word = word[..^1];
            result.Add(word);
        }
        return result;
    }

    public Task<float[]> EmbedQueryAsync(string text, CancellationToken ct = default) => Task.FromResult(Embed(text));

    public float[] Embed(string text)
    {
        var vector = new double[dims];
        foreach (var token in Tokens(text))
        {
            var digest = SHA256.HashData(Encoding.UTF8.GetBytes(token));
            var slot = (int)(((uint)digest[0] << 24 | (uint)digest[1] << 16 | (uint)digest[2] << 8 | digest[3]) % (uint)dims);
            vector[slot] += digest[4] % 2 == 1 ? 1.0 : -1.0;
        }
        var norm = Math.Sqrt(vector.Sum(v => v * v));
        return vector.Select(v => (float)(norm > 0 ? v / norm : v)).ToArray();
    }
}
