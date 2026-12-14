namespace FolioTrace.Core;

/// <summary>Un fragmento de una versión en orden de lectura, tal como lo guardó el worker.</summary>
public sealed record CompareFragment(Guid Id, string Body);

/// <summary>Un tramo del texto: igual en las dos versiones, borrado de la anterior o insertado en la nueva.</summary>
public sealed record CompareSegment(string Op, string Text);

/// <summary>
/// Una diferencia con su contexto. From y To son los fragmentos (índices en cada lista) que
/// contienen las palabras borradas o insertadas. Si un lado no tiene palabras (inserción o
/// borrado puro), su lista trae el fragmento vecino y Exact es false: sirve para saltar al lugar
/// donde estaría el cambio.
/// </summary>
public sealed record CompareHunk(
    string Kind, IReadOnlyList<CompareSegment> Segments,
    IReadOnlyList<int> From, bool FromExact, IReadOnlyList<int> To, bool ToExact,
    int Removed, int Added);

public sealed record CompareResult(
    IReadOnlyList<CompareHunk> Hunks, int WordsFrom, int WordsTo, int Removed, int Added,
    bool Truncated, bool Coarse);

/// <summary>
/// U2: diferencias de texto entre dos versiones inmutables de un documento. Compara primero
/// fragmentos completos (Myers sobre el texto normalizado de cada fragmento) y solo baja a
/// palabras entre los fragmentos que no coinciden, así un documento largo con pocos cambios es
/// barato. Si un tramo es demasiado grande para comparar palabra por palabra, se muestra como
/// reemplazo completo y Coarse lo avisa. Nada de esto se guarda: las versiones no cambian, así
/// que la misma pareja siempre da el mismo resultado.
/// </summary>
public static class Compare
{
    public const int Context = 6;
    public const int MaxHunks = 400;
    const int MaxFragmentEdits = 1500;
    const int MaxWordEdits = 2000;
    const int MaxGapWords = 60_000;

    enum Op : byte { Equal, Delete, Insert }

    readonly record struct Edit(Op Op, int A, int B);

    public static string Normalize(string text) => string.Join(' ', Words(text));

    static string[] Words(string text) => text.Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries);

    public static CompareResult Run(IReadOnlyList<CompareFragment> from, IReadOnlyList<CompareFragment> to)
    {
        // Palabras de cada versión, con el fragmento al que pertenecen.
        var ids = new Dictionary<string, int>(StringComparer.Ordinal);
        int Id(string w) => ids.TryGetValue(w, out var i) ? i : ids[w] = ids.Count;
        var (wa, fa, startA) = Flatten(from, Id);
        var (wb, fb, startB) = Flatten(to, Id);

        var keys = new Dictionary<string, int>(StringComparer.Ordinal);
        int Key(CompareFragment f) { var n = Normalize(f.Body); return keys.TryGetValue(n, out var i) ? i : keys[n] = keys.Count; }
        var ka = from.Select(Key).ToArray();
        var kb = to.Select(Key).ToArray();

        var coarse = false;
        var edits = new List<Edit>(Math.Max(wa.Length, wb.Length));
        var fragments = Myers(ka, kb, 0, ka.Length, 0, kb.Length, MaxFragmentEdits);
        if (fragments is null)
        {
            coarse = true;
            fragments = [];
        }
        // Recorre fragmentos iguales (todas sus palabras iguales) y compara palabra a palabra
        // los tramos entre ellos.
        int pa = 0, pb = 0;
        void Gap(int ea, int eb)
        {
            int a0 = startA[pa], a1 = startA[ea], b0 = startB[pb], b1 = startB[eb];
            if (a1 - a0 + b1 - b0 > MaxGapWords || Myers(wa, wb, a0, a1, b0, b1, MaxWordEdits) is not { } words)
            {
                if (a1 > a0 && b1 > b0) coarse = true;
                for (var i = a0; i < a1; i++) edits.Add(new Edit(Op.Delete, i, -1));
                for (var j = b0; j < b1; j++) edits.Add(new Edit(Op.Insert, -1, j));
            }
            else edits.AddRange(words);
        }
        foreach (var e in fragments.Where(e => e.Op == Op.Equal))
        {
            Gap(e.A, e.B);
            for (int i = startA[e.A], j = startB[e.B]; i < startA[e.A + 1]; i++, j++) edits.Add(new Edit(Op.Equal, i, j));
            pa = e.A + 1;
            pb = e.B + 1;
        }
        Gap(from.Count, to.Count);

        var (hunks, truncated) = Group(edits, wa, wb, fa, fb, ids);
        return new CompareResult(hunks, wa.Length, wb.Length,
            edits.Count(e => e.Op == Op.Delete), edits.Count(e => e.Op == Op.Insert), truncated, coarse);
    }

    static (int[] Words, int[] Fragment, int[] Start) Flatten(IReadOnlyList<CompareFragment> list, Func<string, int> id)
    {
        var words = new List<int>();
        var owner = new List<int>();
        var start = new int[list.Count + 1];
        for (var f = 0; f < list.Count; f++)
        {
            start[f] = words.Count;
            foreach (var w in Words(list[f].Body)) { words.Add(id(w)); owner.Add(f); }
        }
        start[list.Count] = words.Count;
        return (words.ToArray(), owner.ToArray(), start);
    }

    /// <summary>
    /// Myers O((N+M)D) sobre a[a0..a1) y b[b0..b1), guardando solo la diagonal útil de cada paso
    /// (memoria O(D²)). Devuelve null si hacen falta más de maxD ediciones.
    /// </summary>
    static List<Edit>? Myers(int[] a, int[] b, int a0, int a1, int b0, int b1, int maxD)
    {
        // Prefijo y sufijo comunes fuera del algoritmo: es el caso más frecuente.
        var head = new List<Edit>();
        while (a0 < a1 && b0 < b1 && a[a0] == b[b0]) head.Add(new Edit(Op.Equal, a0++, b0++));
        var tail = new List<Edit>();
        while (a1 > a0 && b1 > b0 && a[a1 - 1] == b[b1 - 1]) tail.Add(new Edit(Op.Equal, --a1, --b1));
        tail.Reverse();
        int n = a1 - a0, m = b1 - b0, max = n + m;
        var middle = new List<Edit>();
        if (n == 0 || m == 0)
        {
            for (var i = a0; i < a1; i++) middle.Add(new Edit(Op.Delete, i, -1));
            for (var j = b0; j < b1; j++) middle.Add(new Edit(Op.Insert, -1, j));
        }
        else
        {
            var off = max + 1;
            var v = new int[2 * max + 3];
            var trace = new List<int[]>();
            var found = -1;
            for (var d = 0; d <= Math.Min(max, maxD) && found < 0; d++)
            {
                var snap = new int[2 * d + 3];
                Array.Copy(v, off - d - 1, snap, 0, 2 * d + 3);
                trace.Add(snap);
                for (var k = -d; k <= d; k += 2)
                {
                    var x = k == -d || (k != d && v[off + k - 1] < v[off + k + 1]) ? v[off + k + 1] : v[off + k - 1] + 1;
                    var y = x - k;
                    while (x < n && y < m && a[a0 + x] == b[b0 + y]) { x++; y++; }
                    v[off + k] = x;
                    if (x >= n && y >= m) { found = d; break; }
                }
            }
            if (found < 0) return null;
            int cx = n, cy = m;
            for (var d = found; d > 0; d--)
            {
                var p = trace[d];
                var o = d + 1;
                var k = cx - cy;
                var pk = k == -d || (k != d && p[o + k - 1] < p[o + k + 1]) ? k + 1 : k - 1;
                var px = p[o + pk];
                var py = px - pk;
                while (cx > px && cy > py) { middle.Add(new Edit(Op.Equal, a0 + --cx, b0 + --cy)); }
                if (cx == px) middle.Add(new Edit(Op.Insert, -1, b0 + --cy));
                else middle.Add(new Edit(Op.Delete, a0 + --cx, -1));
            }
            while (cx > 0 && cy > 0) middle.Add(new Edit(Op.Equal, a0 + --cx, b0 + --cy));
            middle.Reverse();
        }
        head.AddRange(middle);
        head.AddRange(tail);
        return head;
    }

    static (List<CompareHunk>, bool) Group(List<Edit> edits, int[] wa, int[] wb, int[] fa, int[] fb, Dictionary<string, int> ids)
    {
        var words = new string[ids.Count];
        foreach (var (w, i) in ids) words[i] = w;
        var hunks = new List<CompareHunk>();
        var i0 = 0;
        while (i0 < edits.Count)
        {
            if (edits[i0].Op == Op.Equal) { i0++; continue; }
            if (hunks.Count == MaxHunks) return (hunks, true);
            // Extiende el cambio mientras los tramos iguales intermedios sean cortos y del mismo fragmento.
            var end = i0;
            var i = i0;
            // Última palabra igual antes del cambio: fija el fragmento de cada lado en el que está.
            Edit? before = i0 > 0 ? edits[i0 - 1] : null;
            while (i < edits.Count)
            {
                if (edits[i].Op != Op.Equal) { end = i; i++; continue; }
                var run = i;
                while (run < edits.Count && edits[run].Op == Op.Equal) run++;
                var anchor = before ?? edits[i];
                // Si el tramo igual pasa a otro fragmento (en cualquiera de las dos versiones), los
                // cambios se separan: cada uno conserva su propia región para saltar a ella.
                if (run - i > 2 * Context || run == edits.Count ||
                    fa[edits[run - 1].A] != fa[anchor.A] || fb[edits[run - 1].B] != fb[anchor.B]) break;
                before = edits[run - 1];
                i = run;
            }
            var first = Math.Max(0, i0 - Context);
            var last = Math.Min(edits.Count - 1, end + Context);
            while (first < i0 && edits[first].Op != Op.Equal) first++;

            var segments = new List<CompareSegment>();
            var current = new List<string>();
            Op? op = null;
            var fromSet = new List<int>();
            var toSet = new List<int>();
            int removed = 0, added = 0;
            for (var j = first; j <= last; j++)
            {
                var e = edits[j];
                if (op != e.Op && current.Count > 0) { segments.Add(Segment(op!.Value, current)); current.Clear(); }
                op = e.Op;
                current.Add(words[e.Op == Op.Insert ? wb[e.B] : wa[e.A]]);
                if (j < i0 || j > end) continue;
                if (e.Op == Op.Delete) { removed++; AddOnce(fromSet, fa[e.A]); }
                if (e.Op == Op.Insert) { added++; AddOnce(toSet, fb[e.B]); }
            }
            if (current.Count > 0) segments.Add(Segment(op!.Value, current));

            var fromExact = fromSet.Count > 0;
            var toExact = toSet.Count > 0;
            if (!fromExact && Anchor(edits, i0, end, e => e.A, fa) is { } af) fromSet.Add(af);
            if (!toExact && Anchor(edits, i0, end, e => e.B, fb) is { } bf) toSet.Add(bf);
            hunks.Add(new CompareHunk(removed == 0 ? "added" : added == 0 ? "removed" : "changed",
                segments, fromSet, fromExact, toSet, toExact, removed, added));
            i0 = end + 1;
        }
        return (hunks, false);
    }

    static CompareSegment Segment(Op op, List<string> words) =>
        new(op switch { Op.Equal => "equal", Op.Delete => "delete", _ => "insert" }, string.Join(' ', words));

    static void AddOnce(List<int> list, int value)
    {
        if (list.Count == 0 || list[^1] != value) if (!list.Contains(value)) list.Add(value);
    }

    /// <summary>El fragmento de la palabra igual más cercana antes del cambio (o después, al inicio).</summary>
    static int? Anchor(List<Edit> edits, int start, int end, Func<Edit, int> side, int[] owner)
    {
        for (var j = start - 1; j >= 0; j--) if (edits[j].Op == Op.Equal) return owner[side(edits[j])];
        for (var j = end + 1; j < edits.Count; j++) if (edits[j].Op == Op.Equal) return owner[side(edits[j])];
        return null;
    }
}
