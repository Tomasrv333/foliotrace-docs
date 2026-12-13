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

    /// <summary>
    /// Every extension FolioTrace can ingest since H2.2, with its format and content type. D1 (exact
    /// Excel and image extensions) is open, so the instance enables a subset with Folio:Formats.
    /// </summary>
    public static readonly IReadOnlyDictionary<string, FileFormat> Known = new Dictionary<string, FileFormat>
    {
        [".pdf"] = new("pdf", PdfType),
        [".docx"] = new("docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"),
        [".xlsx"] = new("xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"),
        [".png"] = new("image", "image/png"),
        [".jpg"] = new("image", "image/jpeg"),
        [".jpeg"] = new("image", "image/jpeg"),
        [".tif"] = new("image", "image/tiff"),
        [".tiff"] = new("image", "image/tiff"),
    };

    /// <summary>Extensions enabled by a comma-separated setting; empty or null enables all known ones.</summary>
    public static IReadOnlySet<string> Enabled(string? configured)
    {
        if (string.IsNullOrWhiteSpace(configured)) return Known.Keys.ToHashSet();
        return configured.Split(',', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries)
            .Select(e => (e.StartsWith('.') ? e : "." + e).ToLowerInvariant())
            .Where(Known.ContainsKey).ToHashSet();
    }

    public static string Extension(string filename)
    {
        var dot = filename.LastIndexOf('.');
        return dot < 0 ? "" : filename[dot..].Trim().ToLowerInvariant();
    }

    /// <summary>Validates what the client declares before any byte is accepted. Returns an error code or null.</summary>
    public static string? Validate(string? filename, long? size, string? contentType, long maxBytes, IReadOnlySet<string>? enabled = null)
    {
        if (filename is null || filename.Trim().Length is 0 or > 255 || filename.Any(char.IsControl)
            || filename.Contains('/') || filename.Contains('\\'))
            return "invalid_filename";
        var extension = Extension(filename.Trim());
        if (!Known.TryGetValue(extension, out var format) || !(enabled ?? Known.Keys.ToHashSet()).Contains(extension))
            return "unsupported_format";
        // Browsers send an empty or generic type for some files; a different specific type is refused.
        if (contentType is { Length: > 0 } && contentType != "application/octet-stream"
            && !string.Equals(contentType, format.ContentType, StringComparison.OrdinalIgnoreCase))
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

    static ReadOnlySpan<byte> Png => [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A];
    static ReadOnlySpan<byte> Jpeg => [0xFF, 0xD8, 0xFF];

    /// <summary>
    /// Signature of the format behind an extension. DOCX and XLSX are ZIP packages; the worker then
    /// checks their main part, so a spreadsheet renamed .docx still fails there.
    /// </summary>
    public static bool LooksLike(string extension, ReadOnlySpan<byte> head) => extension switch
    {
        ".pdf" => LooksLikePdf(head),
        ".docx" or ".xlsx" => head.StartsWith("PK\u0003\u0004"u8),
        ".png" => head.StartsWith(Png),
        ".jpg" or ".jpeg" => head.StartsWith(Jpeg),
        ".tif" or ".tiff" => head.StartsWith("II*\u0000"u8) || head.StartsWith("MM\u0000*"u8),
        _ => false,
    };

    /// <summary>Document title from the file name, without extension. Never used as a storage key.</summary>
    public static string Title(string filename, string? requested)
    {
        if (requested?.Trim() is { Length: > 0 and <= 200 } title) return title;
        var name = filename.Trim();
        var dot = name.LastIndexOf('.');
        name = dot > 0 ? name[..dot] : name;
        return name.Length > 200 ? name[..200] : name;
    }

    /// <summary>
    /// Object keys are derived from ids and the accepted extension only, so user input never reaches
    /// a path. The worker reads the format from this extension.
    /// </summary>
    public static string ObjectKey(Guid space, Guid document, Guid version, string extension = ".pdf") =>
        Known.ContainsKey(extension) ? $"{space}/{document}/{version}{extension}"
        : throw new ArgumentException("unknown extension", nameof(extension));

    public static string Label(int existingVersions) => $"v{existingVersions + 1}";

    public static long MaxBytes(double uploadMb) => (long)(uploadMb * MegaByte);
}

public sealed record FileFormat(string Kind, string ContentType);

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
