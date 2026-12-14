using FolioTrace.Core;

/// <summary>
/// U2: comparar dos versiones de un documento. Se calcula al pedirlo desde los fragmentos ya
/// guardados (las versiones son inmutables), así que no hay tabla nueva ni trabajo del worker.
/// Cada diferencia trae la región citable en cada versión para saltar a ella con /citations.
/// </summary>
static partial class SpaceEndpoints
{
    static void MapCompare(RouteGroupBuilder s)
    {
        s.MapGet("/documents/{document:guid}/compare", (HttpContext http, Db db, Guid document, Guid? from, Guid? to) =>
        {
            if (from is null || to is null) return Task.FromResult(Invalid("versions_required"));
            if (from == to) return Task.FromResult(Invalid("same_version"));
            var space = http.Actor().Space;
            return db.Space(space, async tx =>
            {
                var title = await tx.Row("SELECT title FROM document WHERE space=@s AND id=@d AND deleted_at IS NULL",
                    r => r.GetString(0), ("s", space), ("d", document));
                if (title is null) return NotFound();
                var versions = await tx.Rows(
                    "SELECT id, label, state, format, created_at FROM document_version WHERE space=@s AND doc=@d AND id = ANY(@v)",
                    r => (Id: r.GetGuid(0), Label: r.StringOrNull(1), State: r.GetString(2), Format: r.GetString(3), CreatedAt: r.Time(4)),
                    ("s", space), ("d", document), ("v", new[] { from.Value, to.Value }));
                var a = versions.FirstOrDefault(v => v.Id == from);
                var b = versions.FirstOrDefault(v => v.Id == to);
                if (a.Id == Guid.Empty || b.Id == Guid.Empty) return NotFound();
                if (a.State != "ready" || b.State != "ready") return Conflict("version_not_ready");

                async Task<List<(Guid Id, int Page, string Location, string Body)>> Fragments(Guid version) => await tx.Rows(
                    // Orden de lectura: página y bloque que asignó el worker; las semillas antiguas sin bloque, por posición.
                    "SELECT f.id, f.page, f.location::text, f.body FROM fragment f JOIN document d ON d.space=f.space AND d.id=f.doc " +
                    "WHERE f.space=@s AND f.doc=@d AND f.version=@v AND d.deleted_at IS NULL " +
                    "ORDER BY f.page, coalesce((f.location->>'block')::int, 0), (f.location->'region'->>1)::float, (f.location->'region'->>0)::float, f.id",
                    r => (r.GetGuid(0), r.GetInt32(1), r.GetString(2), r.GetString(3)),
                    ("s", space), ("d", document), ("v", version));
                var fa = await Fragments(a.Id);
                var fb = await Fragments(b.Id);
                var result = FolioTrace.Core.Compare.Run(
                    fa.Select(f => new CompareFragment(f.Id, f.Body)).ToList(),
                    fb.Select(f => new CompareFragment(f.Id, f.Body)).ToList());

                object Side(Guid version, List<(Guid Id, int Page, string Location, string Body)> list, IReadOnlyList<int> at, bool exact) => new
                {
                    exact,
                    regions = at.Select(i => Citation(space, document, version, list[i].Id, list[i].Page, list[i].Location)),
                };
                object Version((Guid Id, string? Label, string State, string Format, DateTimeOffset CreatedAt) v, int words) =>
                    new { id = v.Id, label = v.Label, format = v.Format, createdAt = v.CreatedAt, words };
                return Results.Ok(new
                {
                    document = document, title,
                    from = Version(a, result.WordsFrom), to = Version(b, result.WordsTo),
                    identical = result.Hunks.Count == 0,
                    stats = new { removed = result.Removed, added = result.Added, changes = result.Hunks.Count },
                    truncated = result.Truncated, coarse = result.Coarse,
                    hunks = result.Hunks.Select((h, n) => new
                    {
                        n = n + 1, kind = h.Kind, removed = h.Removed, added = h.Added,
                        segments = h.Segments.Select(x => new { op = x.Op, text = x.Text }),
                        from = Side(a.Id, fa, h.From, h.FromExact),
                        to = Side(b.Id, fb, h.To, h.ToExact),
                    }),
                });
            });
        }).Require(Permission.DocumentsRead);
    }
}
