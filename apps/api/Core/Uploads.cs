namespace FolioTrace.Core;

/// <summary>
/// Rules of the own library upload (H2.1). The Host adapter stores bytes and rows; these
/// decisions stay here so they can be tested without a database or file system.
/// </summary>
public static class Uploads
{
    public const string PdfType = "application/pdf";
    public const long MegaByte = 1024 * 1024;
    public static readonly TimeSpan Lifetime = TimeSpan.FromHours(1);

    /// <summary>Formats accepted in H2.1. H2.2 adds DOCX, XLSX and images.</summary>
    public static readonly IReadOnlyDictionary<string, string> Extensions = new Dictionary<string, string>
    {
        [".pdf"] = PdfType,
    };

    /// <summary>Validates what the client declares before any byte is accepted. Returns an error code or null.</summary>
    public static string? Validate(string? filename, long? size, string? contentType, long maxBytes)
    {
        if (filename is null || filename.Trim().Length is 0 or > 255 || filename.Any(char.IsControl)
            || filename.Contains('/') || filename.Contains('\\'))
            return "invalid_filename";
        var dot = filename.LastIndexOf('.');
        var extension = dot < 0 ? "" : filename[dot..].ToLowerInvariant();
        if (!Extensions.TryGetValue(extension, out var expected)) return "unsupported_format";
        if (contentType is { Length: > 0 } && !string.Equals(contentType, expected, StringComparison.OrdinalIgnoreCase))
            return "unsupported_format";
        if (size is null or <= 0) return "invalid_size";
        if (size > maxBytes) return "too_large";
        return null;
    }

    /// <summary>Signature check on the stored bytes: the name and declared type are not trusted.</summary>
    public static bool LooksLikePdf(ReadOnlySpan<byte> head)
    {
        // Readers accept the header within the first 1024 bytes.
        ReadOnlySpan<byte> magic = "%PDF-"u8;
        var window = head[..Math.Min(head.Length, 1024)];
        return window.IndexOf(magic) >= 0;
    }

    /// <summary>Document title from the file name, without extension. Never used as a storage key.</summary>
    public static string Title(string filename, string? requested)
    {
        if (requested?.Trim() is { Length: > 0 and <= 200 } title) return title;
        var name = filename.Trim();
        var dot = name.LastIndexOf('.');
        name = dot > 0 ? name[..dot] : name;
        return name.Length > 200 ? name[..200] : name;
    }

    /// <summary>Object keys are derived from ids only, so user input never reaches a path.</summary>
    public static string ObjectKey(Guid space, Guid document, Guid version) => $"{space}/{document}/{version}.pdf";

    public static string Label(int existingVersions) => $"v{existingVersions + 1}";

    public static long MaxBytes(double uploadMb) => (long)(uploadMb * MegaByte);
}

/// <summary>What completing an upload does with its bytes.</summary>
public enum UploadOutcome { NewDocument, NewVersion, ReuseVersion }

public static class Import
{
    /// <summary>
    /// Same bytes in the same document reuse the live version; other bytes create a version.
    /// An upload without a document creates one: duplicating into another document is explicit.
    /// </summary>
    public static UploadOutcome Decide(Guid? targetDocument, bool sameBytesInTarget) =>
        targetDocument is null ? UploadOutcome.NewDocument
        : sameBytesInTarget ? UploadOutcome.ReuseVersion
        : UploadOutcome.NewVersion;

    /// <summary>Job states that the user may send back to the queue.</summary>
    public static bool CanRetry(string jobState) => jobState is "error";
}
