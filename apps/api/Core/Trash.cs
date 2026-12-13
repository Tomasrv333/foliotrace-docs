namespace FolioTrace.Core;

/// <summary>
/// Papelera. Retirar un documento no borra nada: lo oculta de la biblioteca, la búsqueda, el chat
/// y la API externa. Se restaura mientras no venza retention.trashDays, contado desde que se
/// retiró con el valor publicado en el momento de la purga (un cambio del parámetro se aplica a
/// lo que ya está en la papelera).
/// </summary>
public static class Trash
{
    public static DateTimeOffset PurgeAt(DateTimeOffset deletedAt, int days) => deletedAt.AddDays(days);

    public static bool Due(DateTimeOffset deletedAt, int days, DateTimeOffset now) => now >= PurgeAt(deletedAt, days);

    /// <summary>Días completos que faltan para la purga; 0 el último día.</summary>
    public static int DaysLeft(DateTimeOffset deletedAt, int days, DateTimeOffset now) =>
        Math.Max(0, (int)Math.Floor((PurgeAt(deletedAt, days) - now).TotalDays));

    /// <summary>Retirar exige que el documento exista y no esté ya en la papelera; restaurar, lo contrario.</summary>
    public static string? CheckMove(bool exists, bool inTrash) => !exists ? "not_found" : inTrash ? "already_in_trash" : null;

    public static string? CheckRestore(bool exists, bool inTrash) => !exists ? "not_found" : !inTrash ? "not_in_trash" : null;

    /// <summary>
    /// Un documento con una ingesta en curso (lease vigente) no se purga en esta pasada: el worker
    /// podría estar publicando fragmentos. La siguiente pasada lo encuentra libre.
    /// </summary>
    public static bool CanPurge(bool ingestionLeased) => !ingestionLeased;
}
