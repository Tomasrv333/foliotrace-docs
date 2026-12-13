using System.Security.Cryptography;
using System.Text;

namespace FolioTrace.Core;

public static class Tokens
{
    /// <summary>Returns an opaque URL-safe token and the SHA-256 hex that is stored instead.</summary>
    public static (string Token, string Hash) New()
    {
        var token = Convert.ToBase64String(RandomNumberGenerator.GetBytes(32))
            .TrimEnd('=').Replace('+', '-').Replace('/', '_');
        return (token, Hash(token));
    }

    public static string Hash(string token) =>
        Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(token)));
}

public enum InvitationStatus { Valid, Unknown, Expired, Used, Revoked, WrongRecipient, UnverifiedEmail }

public record InvitationState(string Email, DateTimeOffset ExpiresAt, DateTimeOffset? AcceptedAt, DateTimeOffset? RevokedAt);

public static class Invitations
{
    public static readonly TimeSpan DefaultLifetime = TimeSpan.FromDays(7);
    public static readonly TimeSpan MaxLifetime = TimeSpan.FromDays(30);

    public static string NormalizeEmail(string email) => email.Trim().ToLowerInvariant();

    public static bool LooksLikeEmail(string? email) =>
        email is { Length: > 3 and <= 254 } && email.IndexOf('@') is > 0 and var at && at < email.Length - 1
        && !email.Any(char.IsWhiteSpace);

    /// <summary>
    /// An invitation is single use, expires, can be revoked and is bound to the recipient's
    /// verified email. The caller accepts it and creates the membership in one transaction.
    /// </summary>
    public static InvitationStatus Check(InvitationState? invitation, DateTimeOffset now, string email, bool emailVerified)
    {
        if (invitation is null) return InvitationStatus.Unknown;
        if (invitation.RevokedAt is not null) return InvitationStatus.Revoked;
        if (invitation.AcceptedAt is not null) return InvitationStatus.Used;
        if (invitation.ExpiresAt <= now) return InvitationStatus.Expired;
        if (!emailVerified) return InvitationStatus.UnverifiedEmail;
        return NormalizeEmail(email) == NormalizeEmail(invitation.Email)
            ? InvitationStatus.Valid
            : InvitationStatus.WrongRecipient;
    }
}
