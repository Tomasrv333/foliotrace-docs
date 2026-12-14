using System.Security.Cryptography;
using System.Text;

namespace FolioTrace.Core;

/// <summary>
/// F3: the keys that seal connector credentials. The primary key seals everything new; previous keys
/// only open what is still sealed with them until the background resealing moves it to the primary.
/// A key is named by the first 12 hex characters of its SHA-256 (stored as source_credential.key_id),
/// which identifies it without revealing it.
/// </summary>
public sealed class SourceKeyring
{
    readonly Dictionary<string, byte[]> keys;

    SourceKeyring(byte[] primary, IEnumerable<byte[]> previous)
    {
        PrimaryId = IdOf(primary);
        keys = new() { [PrimaryId] = primary };
        foreach (var k in previous) keys.TryAdd(IdOf(k), k);
        PreviousIds = keys.Keys.Where(id => id != PrimaryId).Order(StringComparer.Ordinal).ToArray();
    }

    public string PrimaryId { get; }
    public IReadOnlyList<string> PreviousIds { get; }
    public bool Knows(string? id) => id is not null && keys.ContainsKey(id);

    public static string IdOf(byte[] key) => Convert.ToHexStringLower(SHA256.HashData(key))[..12];

    /// <summary>
    /// Folio:Sources:Key (primary) and Folio:Sources:PreviousKeys (base64 keys separated by commas,
    /// semicolons or spaces). No primary means no keyring; previous keys without a primary are an error.
    /// </summary>
    public static SourceKeyring? From(string? primary, string? previous)
    {
        var others = (previous ?? "").Split([',', ';', ' ', '\n', '\r', '\t'], StringSplitOptions.RemoveEmptyEntries)
            .Select(k => Parse(k, "Folio:Sources:PreviousKeys")).ToArray();
        if (string.IsNullOrWhiteSpace(primary))
            return others.Length == 0 ? null
                : throw new InvalidOperationException("Folio:Sources:PreviousKeys needs Folio:Sources:Key (the new primary key)");
        return new SourceKeyring(Parse(primary.Trim(), "Folio:Sources:Key"), others);
    }

    static byte[] Parse(string value, string name)
    {
        byte[] key;
        try { key = Convert.FromBase64String(value); }
        catch (FormatException) { throw new InvalidOperationException($"{name} must be 32 bytes in base64"); }
        return key.Length == 32 ? key : throw new InvalidOperationException($"{name} must be 32 bytes in base64");
    }

    /// <summary>Seals with the primary key and returns the key id to store next to the blob.</summary>
    public (byte[] Sealed, string KeyId) Seal(Guid space, Guid connection, string plaintext) =>
        (SecretBox.Seal(keys[PrimaryId], space, connection, plaintext), PrimaryId);

    /// <summary>Opens with the key the blob names. An unknown key or a wrong blob throws CryptographicException.</summary>
    public string Open(string keyId, Guid space, Guid connection, byte[] sealedBytes) =>
        keys.TryGetValue(keyId, out var key)
            ? SecretBox.Open(key, space, connection, sealedBytes)
            : throw new UnknownSourceKeyException(keyId);

    /// <summary>Moves a blob to the primary key. Null when it already is there.</summary>
    public (byte[] Sealed, string KeyId)? Reseal(string keyId, Guid space, Guid connection, byte[] sealedBytes) =>
        keyId == PrimaryId ? null : Seal(space, connection, Open(keyId, space, connection, sealedBytes));
}

public sealed class UnknownSourceKeyException(string keyId) : CryptographicException("unknown sources key " + keyId)
{
    public string KeyId { get; } = keyId;
}

/// <summary>
/// Seals connector credentials with AES-256-GCM. The connection is the associated data, so a sealed
/// blob copied to another connection or space does not open.
/// </summary>
public static class SecretBox
{
    public static byte[] Seal(byte[] key, Guid space, Guid connection, string plaintext)
    {
        var nonce = RandomNumberGenerator.GetBytes(12);
        var data = Encoding.UTF8.GetBytes(plaintext);
        var cipher = new byte[data.Length];
        var tag = new byte[16];
        using var aes = new AesGcm(key, 16);
        aes.Encrypt(nonce, data, cipher, tag, Aad(space, connection));
        return [.. nonce, .. tag, .. cipher];
    }

    public static string Open(byte[] key, Guid space, Guid connection, byte[] sealedBytes)
    {
        if (sealedBytes.Length < 28) throw new CryptographicException("sealed blob too short");
        var nonce = sealedBytes.AsSpan(0, 12);
        var tag = sealedBytes.AsSpan(12, 16);
        var cipher = sealedBytes.AsSpan(28);
        var data = new byte[cipher.Length];
        using var aes = new AesGcm(key, 16);
        aes.Decrypt(nonce, cipher, tag, data, Aad(space, connection));
        return Encoding.UTF8.GetString(data);
    }

    static byte[] Aad(Guid space, Guid connection) => Encoding.ASCII.GetBytes($"folio.source/{space}/{connection}");
}
