using FolioTrace.Core;
using Xunit;

public class CompareTests
{
    static List<CompareFragment> Doc(params string[] bodies) => bodies.Select(b => new CompareFragment(Guid.NewGuid(), b)).ToList();

    [Fact]
    public void Identical_text_has_no_changes_even_with_other_spacing()
    {
        var r = Compare.Run(Doc("El plazo es  de 30 días.", "Firma: Ana"), Doc("El plazo es de 30\ndías.", "Firma: Ana"));
        Assert.Empty(r.Hunks);
        Assert.Equal(0, r.Removed + r.Added);
    }

    [Fact]
    public void A_changed_word_points_to_its_fragment_in_each_version()
    {
        var a = Doc("Introducción general.", "El plazo para pagar es de 30 días hábiles.", "Firma: Ana");
        var b = Doc("Introducción general.", "El plazo para pagar es de 45 días hábiles.", "Firma: Ana");
        var r = Compare.Run(a, b);
        var h = Assert.Single(r.Hunks);
        Assert.Equal("changed", h.Kind);
        Assert.Equal([1], h.From);
        Assert.Equal([1], h.To);
        Assert.True(h.FromExact && h.ToExact);
        Assert.Contains(h.Segments, s => s is { Op: "delete", Text: "30" });
        Assert.Contains(h.Segments, s => s is { Op: "insert", Text: "45" });
        Assert.Equal("equal", h.Segments[0].Op);
    }

    [Fact]
    public void An_added_paragraph_anchors_the_old_version_to_its_neighbour()
    {
        var a = Doc("Uno dos tres.", "Cuatro cinco seis.");
        var b = Doc("Uno dos tres.", "Cláusula nueva de confidencialidad.", "Cuatro cinco seis.");
        var h = Assert.Single(Compare.Run(a, b).Hunks);
        Assert.Equal("added", h.Kind);
        Assert.Equal([1], h.To);
        Assert.True(h.ToExact);
        Assert.False(h.FromExact);
        Assert.Equal([0], h.From);
    }

    [Fact]
    public void A_removed_fragment_is_a_removal()
    {
        var h = Assert.Single(Compare.Run(Doc("a b c", "x y z", "d e f"), Doc("a b c", "d e f")).Hunks);
        Assert.Equal("removed", h.Kind);
        Assert.Equal(3, h.Removed);
        Assert.Equal([1], h.From);
    }

    [Fact]
    public void Text_split_across_fragments_differently_is_still_equal_word_by_word()
    {
        var r = Compare.Run(Doc("uno dos tres cuatro"), Doc("uno dos", "tres cuatro"));
        Assert.Empty(r.Hunks);
    }

    [Fact]
    public void Distant_changes_are_separate_hunks()
    {
        var words = Enumerable.Range(0, 60).Select(i => $"w{i}").ToArray();
        var changed = (string[])words.Clone();
        changed[5] = "X";
        changed[50] = "Y";
        var r = Compare.Run(Doc(string.Join(' ', words)), Doc(string.Join(' ', changed)));
        Assert.Equal(2, r.Hunks.Count);
        Assert.All(r.Hunks, h => Assert.True(h.Segments.Count(s => s.Op == "equal") <= 2));
    }

    [Fact]
    public void Nearby_changes_in_different_fragments_are_separate_hunks()
    {
        var r = Compare.Run(Doc("Encabezado v1", "El plazo es de 10 días."), Doc("Encabezado v2", "El plazo es de 15 días."));
        Assert.Equal(2, r.Hunks.Count);
        Assert.Equal([0], r.Hunks[0].From);
        Assert.Equal([1], r.Hunks[1].From);
        Assert.Equal([1], r.Hunks[1].To);
    }

    [Fact]
    public void Empty_versions_compare()
    {
        Assert.Empty(Compare.Run(Doc(), Doc()).Hunks);
        var h = Assert.Single(Compare.Run(Doc(), Doc("todo nuevo")).Hunks);
        Assert.Equal("added", h.Kind);
        Assert.Empty(h.From);
    }

    [Fact]
    public void Word_edits_are_valid_and_minimal_within_one_fragment()
    {
        var random = new Random(7);
        for (var round = 0; round < 300; round++)
        {
            string[] Words() => Enumerable.Range(0, random.Next(0, 25)).Select(_ => "abcde"[random.Next(5)].ToString()).ToArray();
            string[][] Split(string[] w)
            {
                var parts = new List<string[]>();
                for (var i = 0; i < w.Length;) { var n = random.Next(1, 6); parts.Add(w.Skip(i).Take(n).ToArray()); i += n; }
                return [.. parts];
            }
            var a = Words();
            var b = random.Next(3) == 0 ? a : Words();
            var lcs = Lcs(a, b);
            // Un solo fragmento por lado: Myers palabra a palabra es mínimo.
            var whole = Compare.Run(Doc(string.Join(' ', a)), Doc(string.Join(' ', b)));
            Assert.Equal(a.Length - lcs, whole.Removed);
            Assert.Equal(b.Length - lcs, whole.Added);
            // Partido en fragmentos, los fragmentos iguales anclan el resultado: puede no ser mínimo,
            // pero siempre es una edición válida (las mismas palabras iguales en los dos lados).
            var r = Compare.Run(Doc(Split(a).Select(p => string.Join(' ', p)).ToArray()), Doc(Split(b).Select(p => string.Join(' ', p)).ToArray()));
            Assert.False(r.Coarse);
            Assert.True(r.Removed >= a.Length - lcs);
            Assert.Equal(a.Length - r.Removed, b.Length - r.Added);
            Assert.Equal(r.Removed, r.Hunks.Sum(h => h.Removed));
            Assert.Equal(r.Added, r.Hunks.Sum(h => h.Added));
        }
    }

    static int Lcs(string[] a, string[] b)
    {
        var t = new int[a.Length + 1, b.Length + 1];
        for (var i = 1; i <= a.Length; i++)
            for (var j = 1; j <= b.Length; j++)
                t[i, j] = a[i - 1] == b[j - 1] ? t[i - 1, j - 1] + 1 : Math.Max(t[i - 1, j], t[i, j - 1]);
        return t[a.Length, b.Length];
    }

    [Fact]
    public void Too_many_changes_are_truncated()
    {
        static string Para(int i, string end) => string.Join(' ', Enumerable.Repeat($"c{i}", 14)) + $" {end}{i}";
        var r = Compare.Run(Doc(Enumerable.Range(0, 500).Select(i => Para(i, "q")).ToArray()),
                            Doc(Enumerable.Range(0, 500).Select(i => Para(i, "z")).ToArray()));
        Assert.False(r.Coarse);
        Assert.True(r.Truncated);
        Assert.Equal(Compare.MaxHunks, r.Hunks.Count);
    }

    [Fact]
    public void A_huge_rewrite_falls_back_to_a_coarse_replacement()
    {
        var r = Compare.Run(Doc(Enumerable.Range(0, 3000).Select(i => $"a{i}").ToArray()), Doc(Enumerable.Range(0, 3000).Select(i => $"b{i}").ToArray()));
        Assert.True(r.Coarse);
        Assert.Equal(3000, r.Removed);
        Assert.Equal(3000, r.Added);
    }

    [Fact]
    public void A_long_document_with_one_change_is_fast()
    {
        var a = Enumerable.Range(0, 5000).Select(i => $"Párrafo {i} con texto de relleno para medir.").ToArray();
        var b = (string[])a.Clone();
        b[2500] = "Párrafo cambiado.";
        var watch = System.Diagnostics.Stopwatch.StartNew();
        var r = Compare.Run(Doc(a), Doc(b));
        Assert.Single(r.Hunks);
        Assert.True(watch.ElapsedMilliseconds < 2000, $"{watch.ElapsedMilliseconds} ms");
    }
}
