using System.Globalization;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;

namespace FolioTrace.Core;

public interface IEmbedder
{
    string Name { get; }
    int Dims { get; }
    float[] Embed(string text);
}

/// <summary>
/// Port of workers/ingestion/folio/embed.py (folio-lexical-hash-v1). Query vectors must match
/// the worker's fragment vectors exactly, so both implementations are tested on the same input.
/// </summary>
public sealed partial class LexicalHashEmbedder(int dims = 256) : IEmbedder
{
    static readonly HashSet<string> Stopwords =
    [
        .. "a al como con cual cuales de del desde donde el en es esta este hay la las lo los me mi para por que quien se su sus tengo un una uno y".Split(' '),
    ];

    public string Name => "folio-lexical-hash-v1";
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
