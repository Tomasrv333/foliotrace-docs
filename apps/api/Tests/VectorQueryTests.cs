using FolioTrace.Core;
using Npgsql;
using Xunit;

/// <summary>R3: retrieval must be served by the model's HNSW index (infra/018.sql).</summary>
public class VectorQueryTests
{
    static string Repo([System.Runtime.CompilerServices.CallerFilePath] string here = "") =>
        Path.GetFullPath(Path.Combine(Path.GetDirectoryName(here)!, "..", "..", ".."));

    [Fact]
    public void Orders_by_the_indexed_expression_only()
    {
        var sql = VectorQuery.Nearest("embeddinggemma-300m-q8_0", 768);
        Assert.Contains("f.model='embeddinggemma-300m-q8_0'", sql);
        Assert.EndsWith("ORDER BY f.embedding::vector(768) <=> @q::vector(768) LIMIT @k", sql);
        Assert.Contains("d.deleted_at IS NULL", sql);
        Assert.Contains("d.active_version=f.version AND v.state='ready'", sql);
    }

    [Fact]
    public void A_document_scope_uses_the_exact_distance() =>
        Assert.EndsWith("ORDER BY f.embedding <=> @q::vector LIMIT @k", VectorQuery.Nearest("folio-lexical-hash-v1", 256, exact: true));

    [Theory]
    [InlineData("x' OR 1=1 --")]
    [InlineData("")]
    [InlineData("modelo con espacios")]
    public void Model_names_are_never_spliced_unchecked(string model) =>
        Assert.Throws<ArgumentException>(() => VectorQuery.Nearest(model, 256));

    [Fact]
    public void Matches_the_index_the_migration_builds()
    {
        var migration = File.ReadAllText(Path.Combine(Repo(), "infra/018.sql"));
        Assert.Contains("USING hnsw ((embedding::vector(%s)) vector_cosine_ops)", migration);
        Assert.Contains("WHERE model = %L", migration);
        Assert.Contains("'fragment_hnsw_' || substr(md5(p_model || ':' || p_dims), 1, 16)", migration);
        // Same name as PostgreSQL computes (checked against the database in the plan test).
        Assert.Equal("fragment_hnsw_" + "1502b45d8d7143b6", VectorQuery.IndexName("plan-64", 64));
    }

    /// <summary>
    /// Against PostgreSQL (FOLIO_TEST_DATABASE, a connection string with the owner, as in CI): the
    /// plan of the query the API runs, as folio_app with row level security, scans the HNSW index,
    /// skips trashed documents and inactive versions, and returns what the exact search returns.
    /// </summary>
    [Fact]
    public async Task The_planner_serves_the_search_from_the_models_index()
    {
        var dsn = Environment.GetEnvironmentVariable("FOLIO_TEST_DATABASE");
        Assert.SkipWhen(string.IsNullOrEmpty(dsn), "needs FOLIO_TEST_DATABASE");
        const int dims = 64;
        var space = Guid.NewGuid();
        var model = "folio-plan-" + space.ToString("N")[..8];
        await using var source = NpgsqlDataSource.Create(dsn!);
        await using var conn = await source.OpenConnectionAsync();
        async Task Exec(string sql, params (string, object)[] args)
        {
            await using var cmd = new NpgsqlCommand(sql, conn);
            foreach (var (n, v) in args) cmd.Parameters.AddWithValue(n, v);
            await cmd.ExecuteNonQueryAsync();
        }
        try
        {
            // 20 documents x 100 fragments; document 0 is in the trash, document 1 has an older,
            // inactive version whose fragments repeat the active ones.
            await Exec("INSERT INTO workspace(id,name) VALUES (@s,'Plan HNSW')", ("s", space));
            await Exec(
                "WITH d AS (SELECT n, md5(@s::text||'d'||n)::uuid id, md5(@s::text||'v'||n)::uuid ver FROM generate_series(0,19) n) " +
                "INSERT INTO document(space,id,title) SELECT @s, id, 'Doc '||n FROM d", ("s", space));
            await Exec(
                "INSERT INTO document_version(space,doc,id,sha256,object_key,provider,created_at) " +
                "SELECT space, id, md5(@s::text||'v'||substr(title,5))::uuid, repeat('a',64), 'k', 'upload', now() FROM document WHERE space=@s " +
                "UNION ALL SELECT space, id, md5(@s::text||'old')::uuid, repeat('b',64), 'k', 'upload', now()-interval '1 day' FROM document WHERE space=@s AND title='Doc 1'",
                ("s", space));
            await Exec("UPDATE document SET active_version=md5(@s::text||'v'||substr(title,5))::uuid, " +
                       "deleted_at=CASE WHEN title='Doc 0' THEN now() END WHERE space=@s", ("s", space));
            // Random vectors (seeded): well spread, so the approximate search can be compared to the exact one.
            await Exec("SELECT setseed(0.42)");
            await Exec(
                "INSERT INTO fragment(space,doc,version,id,body,location,embedding,page,model,dims) " +
                "SELECT v.space, v.doc, v.id, md5(v.id::text||i)::uuid, 'texto', '{}', " +
                $"(SELECT array_agg(random() - 0.5) FROM generate_series(1,{dims}) g WHERE g > i * 0 AND v.id IS NOT NULL)::vector, " +
                $"1, @m, {dims} FROM document_version v, generate_series(1,100) i WHERE v.space=@s",
                ("s", space), ("m", model));
            await Exec("SELECT folio_vector_index(@m, @n)", ("m", model), ("n", dims));
            await Exec("ANALYZE fragment");

            // The question is a visible fragment's own vector: it must come first, from the index too.
            string target, probe;
            await using (var pick = new NpgsqlCommand(
                "SELECT f.id::text, f.embedding::text FROM fragment f JOIN document d ON d.space=f.space AND d.id=f.doc AND d.active_version=f.version " +
                "WHERE f.space=@s AND d.title='Doc 7' ORDER BY f.id LIMIT 1", conn))
            {
                pick.Parameters.AddWithValue("s", space);
                await using var r = await pick.ExecuteReaderAsync();
                await r.ReadAsync();
                (target, probe) = (r.GetString(0), r.GetString(1).Trim('[', ']'));
            }
            async Task<List<string>> Query(string sql)
            {
                await using var tx = await conn.BeginTransactionAsync();
                foreach (var setup in new[] { "SET LOCAL ROLE folio_app", $"SELECT set_config('folio.space', '{space}', true)", VectorQuery.Session })
                    await using (var c = new NpgsqlCommand(setup, conn, tx)) await c.ExecuteNonQueryAsync();
                await using var cmd = new NpgsqlCommand(sql, conn, tx);
                cmd.Parameters.AddWithValue("s", space);
                cmd.Parameters.AddWithValue("q", $"[{probe}]");
                cmd.Parameters.AddWithValue("k", 9);
                cmd.Parameters.AddWithValue("src", DBNull.Value);
                var rows = new List<string>();
                await using (var reader = await cmd.ExecuteReaderAsync())
                    while (await reader.ReadAsync()) rows.Add(reader.GetValue(0).ToString()!);
                await tx.RollbackAsync();
                return rows;
            }

            var nearest = VectorQuery.Nearest(model, dims, visibleFilter: VectorQuery.OriginFilter);
            var plan = string.Join("\n", await Query("EXPLAIN " + nearest));
            Assert.Contains("Index Scan using " + VectorQuery.IndexName(model, dims), plan);

            var exact = VectorQuery.Nearest(model, dims, exact: true, visibleFilter: VectorQuery.OriginFilter);
            Assert.DoesNotContain("fragment_hnsw_", string.Join("\n", await Query("EXPLAIN " + exact)));

            var fromIndex = await Query($"SELECT c.id FROM ({nearest}) c ORDER BY c.distance, c.id");
            var reference = await Query($"SELECT c.id FROM ({exact}) c ORDER BY c.distance, c.id");
            Assert.Equal(9, fromIndex.Count);
            Assert.Equal(target, fromIndex[0]);
            Assert.Equal(target, reference[0]);
            Assert.True(fromIndex.Intersect(reference).Count() >= 8, $"index {string.Join(",", fromIndex)} exact {string.Join(",", reference)}");
            var hidden = await Query($"SELECT count(*) FROM ({nearest.Replace("LIMIT @k", "LIMIT 5000")}) c " +
                                     "JOIN document d ON d.space=c.space AND d.id=c.doc WHERE d.deleted_at IS NOT NULL OR d.active_version<>c.version");
            Assert.Equal("0", hidden.Single());
        }
        finally
        {
            await Exec("DELETE FROM fragment WHERE space=@s", ("s", space));
            await Exec("UPDATE document SET active_version=NULL WHERE space=@s", ("s", space));
            await Exec("DELETE FROM document_version WHERE space=@s", ("s", space));
            await Exec("DELETE FROM document WHERE space=@s", ("s", space));
            await Exec("DELETE FROM workspace WHERE id=@s", ("s", space));
            await Exec($"DROP INDEX IF EXISTS {VectorQuery.IndexName(model, dims)}");
            await Exec("DELETE FROM vector_index WHERE model=@m", ("m", model));
        }
    }
}
