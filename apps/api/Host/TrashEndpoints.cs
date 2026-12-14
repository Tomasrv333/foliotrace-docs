using FolioTrace.Core;

/// <summary>
/// Papelera. DELETE /documents/{id} retira un documento: deja de aparecer en la biblioteca, la
/// búsqueda, el chat, las citas, los archivos y la API externa, pero nada se borra. Quien tiene
/// documents.delete lo restaura; trash.purge lo borra antes de tiempo; la retención lo purga al
/// vencer retention.trashDays. Todo pasa por Db.Space (RLS) y queda auditado sin contenido.
/// </summary>
static partial class SpaceEndpoints
{
    static IResult InTrash() => Conflict("document_in_trash");

    static void MapTrash(RouteGroupBuilder s)
    {
        s.MapDelete("/documents/{document:guid}", (HttpContext http, Db db, Guid document) =>
        {
            var actor = http.Actor();
            return db.Space(actor.Space, async tx =>
            {
                var row = await tx.Row("SELECT title, deleted_at IS NOT NULL FROM document WHERE id=@d FOR UPDATE",
                    r => (Title: r.GetString(0), InTrash: r.GetBoolean(1)), ("d", document));
                switch (Trash.CheckMove(row.Title is not null, row.InTrash))
                {
                    case "not_found": return NotFound();
                    case { } error: return Conflict(error);
                }
                var (revision, settings) = await ActiveSettings(tx);
                var days = (int)Parameters.Number(settings["retention.trashDays"]!);
                var deletedAt = await tx.Row(
                    "UPDATE document SET deleted_at=now(), deleted_by=@a WHERE id=@d RETURNING deleted_at",
                    r => r.Time(0), ("a", actor.Account), ("d", document));
                // An agent proposal about this document can no longer be confirmed.
                await tx.Exec("UPDATE action_proposal SET state='stale', decided_at=now() WHERE doc=@d AND state='proposed'", ("d", document));
                // Uploads in flight into this document would add a revision to something in the trash.
                await tx.Exec("UPDATE upload_session SET state='expired' WHERE doc=@d AND state='open'", ("d", document));
                var purgeAt = Trash.PurgeAt(deletedAt, days);
                await tx.Audit(actor.Space, actor.Account, "document.trashed", $"document:{document}",
                    new { title = row.Title, trashDays = days, purgeAt, revision });
                return Results.Ok(new { document, title = row.Title, deletedAt, purgeAt, trashDays = days });
            });
        }).Require(Permission.DocumentsDelete);

        s.MapGet("/trash", (HttpContext http, Db db, IClock clock) => db.Space(http.Actor().Space, async tx =>
        {
            var (_, settings) = await ActiveSettings(tx);
            var days = (int)Parameters.Number(settings["retention.trashDays"]!);
            var now = clock.UtcNow;
            var items = await tx.Rows(
                "SELECT d.id, d.title, d.deleted_at, a.email, d.folder, " +
                "(SELECT count(*)::int FROM document_version x WHERE x.space=d.space AND x.doc=d.id AND x.state<>'rejected'), " +
                "coalesce(av.format, (SELECT format FROM document_version x WHERE x.space=d.space AND x.doc=d.id ORDER BY x.created_at DESC LIMIT 1), 'pdf'), " +
                "av.label, sc.alias FROM document d " +
                "LEFT JOIN account a ON a.id=d.deleted_by " +
                "LEFT JOIN document_version av ON av.space=d.space AND av.doc=d.id AND av.id=d.active_version " +
                "LEFT JOIN source_item si ON si.space=d.space AND si.doc=d.id " +
                "LEFT JOIN source_connection sc ON sc.space=si.space AND sc.id=si.connection " +
                "WHERE d.deleted_at IS NOT NULL ORDER BY d.deleted_at DESC, d.id",
                r => new
                {
                    id = r.GetGuid(0), title = r.GetString(1), deletedAt = r.Time(2), deletedBy = r.StringOrNull(3),
                    folder = r.StringOrNull(4), versions = r.GetInt32(5), format = r.GetString(6), label = r.StringOrNull(7),
                    source = r.StringOrNull(8) ?? "Biblioteca propia",
                    purgeAt = Trash.PurgeAt(r.Time(2), days), daysLeft = Trash.DaysLeft(r.Time(2), days, now),
                });
            return Results.Ok(new { trashDays = days, items });
        })).Require(Permission.TrashRead);

        s.MapPost("/trash/{document:guid}/restore", (HttpContext http, Db db, Guid document) =>
        {
            var actor = http.Actor();
            return db.Space(actor.Space, async tx =>
            {
                var row = await tx.Row("SELECT title, deleted_at IS NOT NULL, deleted_at FROM document WHERE id=@d FOR UPDATE",
                    r => (Title: r.GetString(0), InTrash: r.GetBoolean(1), DeletedAt: r.TimeOrNull(2)), ("d", document));
                switch (Trash.CheckRestore(row.Title is not null, row.InTrash))
                {
                    case "not_found": return NotFound();
                    case { } error: return Conflict(error);
                }
                await tx.Exec("UPDATE document SET deleted_at=NULL, deleted_by=NULL WHERE id=@d", ("d", document));
                await tx.Audit(actor.Space, actor.Account, "document.restored", $"document:{document}",
                    new { title = row.Title, trashedAt = row.DeletedAt });
                return Results.Ok(new { document, title = row.Title });
            });
        }).Require(Permission.DocumentsDelete);

        s.MapDelete("/trash/{document:guid}", async (HttpContext http, Db db, FolioOptions options, Guid document) =>
        {
            var actor = http.Actor();
            var outcome = await db.Space<(IResult Result, PurgedDocument? Purged)>(actor.Space, async tx =>
            {
                var row = await tx.Row("SELECT title, deleted_at IS NOT NULL FROM document WHERE id=@d FOR UPDATE",
                    r => (Title: r.GetString(0), InTrash: r.GetBoolean(1)), ("d", document));
                if (row.Title is null) return (NotFound(), null);
                if (!row.InTrash) return (Conflict("not_in_trash"), null);
                var purged = await PurgeDocument(tx, actor.Space, document);
                if (purged is null) return (Conflict("ingestion_running"), null);
                await tx.Audit(actor.Space, actor.Account, "document.purged", $"document:{document}",
                    new { title = row.Title, purged.Versions, purged.Fragments, purged.Citations, by = "person" });
                return (Results.NoContent(), purged);
            });
            if (outcome.Purged is { } done) DeleteObjects(options, actor.Space, done);
            return outcome.Result;
        }).Require(Permission.TrashPurge);
    }

    internal sealed record PurgedDocument(Guid Document, int Versions, int Fragments, int Citations, IReadOnlyList<Guid> Uploads);

    /// <summary>
    /// Borra un documento retirado con todo lo que cuelga de él, en la transacción del llamador y
    /// con el documento ya bloqueado. Devuelve null si el worker tiene una ingesta en curso.
    /// Las citas de chats pasados a este documento desaparecen con él; el texto de la respuesta
    /// queda, sin enlaces. Los objetos se borran después del commit con DeleteObjects.
    /// </summary>
    internal static async Task<PurgedDocument?> PurgeDocument(Tx tx, Guid space, Guid doc)
    {
        var leased = await tx.Row(
            "SELECT 1 FROM ingestion_job WHERE doc=@d AND state='processing' AND lease_until > now() LIMIT 1", r => r.GetInt32(0), ("d", doc));
        if (!Trash.CanPurge(leased == 1)) return null;
        var uploads = await tx.Rows("SELECT id FROM upload_session WHERE doc=@d", r => r.GetGuid(0), ("d", doc));
        var citations = await tx.Exec("DELETE FROM chat_citation WHERE doc=@d", ("d", doc));
        var fragments = await tx.Exec("DELETE FROM fragment WHERE doc=@d", ("d", doc));
        await tx.Exec("DELETE FROM source_import WHERE doc=@d", ("d", doc));
        await tx.Exec("DELETE FROM ingestion_job WHERE doc=@d", ("d", doc));
        await tx.Exec("DELETE FROM upload_session WHERE doc=@d", ("d", doc));
        await tx.Exec("DELETE FROM source_item WHERE doc=@d", ("d", doc));
        await tx.Exec("UPDATE document SET active_version=NULL WHERE id=@d", ("d", doc));
        var versions = await tx.Exec("DELETE FROM document_version WHERE doc=@d", ("d", doc));
        await tx.Exec("DELETE FROM document WHERE id=@d", ("d", doc)); // document_tag: ON DELETE CASCADE
        return new PurgedDocument(doc, versions, fragments, citations, uploads);
    }

    /// <summary>Objects live under {space}/{document}/ (Uploads.ObjectKey); staged uploads under .incoming.</summary>
    internal static void DeleteObjects(FolioOptions options, Guid space, PurgedDocument purged)
    {
        var folder = Path.GetFullPath(Path.Combine(options.Objects, space.ToString(), purged.Document.ToString()));
        if (folder.StartsWith(options.Objects + Path.DirectorySeparatorChar) && Directory.Exists(folder))
            Directory.Delete(folder, recursive: true);
        foreach (var upload in purged.Uploads)
        {
            var staged = Incoming(options, space, upload);
            if (File.Exists(staged)) File.Delete(staged);
        }
    }
}
