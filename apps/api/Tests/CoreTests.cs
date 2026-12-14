using System.Text.Json.Nodes;
using FolioTrace.Core;
using Xunit;

public class AccessTests
{
    [Fact]
    public void Non_members_are_not_told_the_space_exists() =>
        Assert.Equal(Decision.NotMember, Access.Authorize(null, Permission.DocumentsRead));

    [Theory]
    [InlineData("reader", "documents.read", Decision.Allowed)]
    [InlineData("reader", "catalogs.write", Decision.Forbidden)]
    [InlineData("reader", "parameters.read", Decision.Forbidden)]
    [InlineData("editor", "documents.write", Decision.Allowed)]
    [InlineData("editor", "parameters.publish", Decision.Forbidden)]
    [InlineData("admin", "parameters.publish", Decision.Allowed)]
    [InlineData("admin", "members.invite", Decision.Forbidden)]
    [InlineData("admin", "roles.assign", Decision.Forbidden)]
    [InlineData("owner", "roles.assign", Decision.Allowed)]
    [InlineData("intruso", "documents.read", Decision.Forbidden)]
    public void Roles_expand_to_permissions(string role, string permission, Decision expected) =>
        Assert.Equal(expected, Access.Authorize(role, permission));

    [Fact]
    public void Owner_has_every_permission() =>
        Assert.All(Permission.All, p => Assert.Equal(Decision.Allowed, Access.Authorize(Roles.Owner, p)));

    [Fact]
    public void The_last_owner_cannot_be_removed_or_demoted()
    {
        Assert.Equal("last_owner", Access.CheckMembershipChange("owner", null, 1));
        Assert.Equal("last_owner", Access.CheckMembershipChange("owner", "admin", 1));
        Assert.Null(Access.CheckMembershipChange("owner", "admin", 2));
        Assert.Null(Access.CheckMembershipChange("reader", null, 1));
        Assert.Equal("invalid_role", Access.CheckMembershipChange("reader", "root", 2));
    }
}

public class InvitationTests
{
    static readonly DateTimeOffset Now = new(2026, 12, 13, 12, 0, 0, TimeSpan.Zero);
    static InvitationState Pending() => new("Ana@Norte.example", Now.AddDays(1), null, null);

    [Fact]
    public void Tokens_are_random_and_only_the_hash_is_kept()
    {
        var (a, hash) = Tokens.New();
        var (b, _) = Tokens.New();
        Assert.NotEqual(a, b);
        Assert.Equal(64, hash.Length);
        Assert.Equal(hash, Tokens.Hash(a));
        Assert.DoesNotContain(a, hash);
    }

    [Fact]
    public void Valid_for_the_verified_recipient_case_insensitively() =>
        Assert.Equal(InvitationStatus.Valid, Invitations.Check(Pending(), Now, "ana@norte.EXAMPLE", true));

    [Fact]
    public void Rejections()
    {
        Assert.Equal(InvitationStatus.Unknown, Invitations.Check(null, Now, "ana@norte.example", true));
        Assert.Equal(InvitationStatus.WrongRecipient, Invitations.Check(Pending(), Now, "otro@norte.example", true));
        Assert.Equal(InvitationStatus.UnverifiedEmail, Invitations.Check(Pending(), Now, "ana@norte.example", false));
        Assert.Equal(InvitationStatus.Expired, Invitations.Check(Pending(), Now.AddDays(1), "ana@norte.example", true));
        Assert.Equal(InvitationStatus.Used, Invitations.Check(Pending() with { AcceptedAt = Now }, Now, "ana@norte.example", true));
        Assert.Equal(InvitationStatus.Revoked, Invitations.Check(Pending() with { RevokedAt = Now }, Now, "ana@norte.example", true));
    }
}

public class ParameterTests
{
    [Fact]
    public void Missing_keys_take_defaults()
    {
        var (settings, errors) = Parameters.Validate(new JsonObject { ["retrieval.topK"] = 5 });
        Assert.Empty(errors);
        Assert.Equal(5, Parameters.Number(settings["retrieval.topK"]!));
        Assert.Equal(0.35, Parameters.Number(settings["retrieval.minSimilarity"]!));
        Assert.Equal("5", Parameters.Validate(new JsonObject { ["retrieval.topK"] = 5.0 }).Settings["retrieval.topK"]!.ToJsonString());
        Assert.Equal(Parameters.Definitions.Count, settings.Count);
    }

    [Theory]
    [InlineData("""{"retrieval.topK": 0}""", "range")]
    [InlineData("""{"retrieval.topK": 2.5}""", "type")]
    [InlineData("""{"retrieval.topK": "3"}""", "type")]
    [InlineData("""{"limits.uploadMb": 101}""", "range")]
    [InlineData("""{"agent.mode.moveDocument": "execute"}""", "choice")]
    [InlineData("""{"secret.apiKey": "x"}""", "unknown")]
    [InlineData("""{"retrieval.minSimilarity": null}""", "type")]
    public void Invalid_values_are_rejected(string json, string code)
    {
        var (_, errors) = Parameters.Validate(JsonNode.Parse(json)!.AsObject());
        Assert.Equal(code, Assert.Single(errors).Code);
    }

    [Fact]
    public void Text_is_bounded() =>
        Assert.Equal("length", Assert.Single(Parameters.Validate(new JsonObject { ["agent.instructions"] = new string('x', 2001) }).Errors).Code);
}

public class CatalogTests
{
    [Theory]
    [InlineData("contrato", "Contrato", 0, null)]
    [InlineData("Contrato", "Contrato", 0, "key")]
    [InlineData("a/b", "x", 0, "key")]
    [InlineData("ok", " ", 0, "label")]
    [InlineData("ok", "x", -1, "sort")]
    public void Entries_are_validated(string key, string label, int sort, string? error) =>
        Assert.Equal(error, Catalogs.Validate(new CatalogEntry(key, label, true, sort)));
}

public class EmbeddingTests
{
    [Fact]
    public void Matches_the_python_worker_vector()
    {
        // Reference computed with workers/ingestion/folio/embed.py on the same text.
        const string text = "¿Cuántos días tengo para registrar los gastos de Señor Pérez?";
        Assert.Equal(["cuanto", "dias", "registrar", "gasto", "senor", "perez"], LexicalHashEmbedder.Tokens(text));
        var v = new LexicalHashEmbedder().Embed(text);
        var expected = new Dictionary<int, double> { [22] = 0.408248, [46] = 0.408248, [116] = -0.408248, [138] = -0.408248, [153] = 0.408248, [201] = -0.408248 };
        for (var i = 0; i < v.Length; i++)
            Assert.Equal(expected.GetValueOrDefault(i), v[i], 5);
    }
}

public class ReindexTests
{
    [Fact]
    public void The_second_double_matches_the_python_worker_too()
    {
        // workers/ingestion/folio/embed.py: LexicalHashEmbedder(512), same text as above.
        var set = new EmbedderSet(new LexicalHashEmbedder());
        var e = set.Get("folio-lexical-hash-v1-512")!;
        Assert.Equal(512, e.Dims);
        var v = e.Embed("¿Cuántos días tengo para registrar los gastos de Señor Pérez?");
        var expected = new Dictionary<int, double> { [46] = 0.408248, [116] = -0.408248, [201] = -0.408248, [278] = 0.408248, [394] = -0.408248, [409] = 0.408248 };
        for (var i = 0; i < v.Length; i++)
            Assert.Equal(expected.GetValueOrDefault(i), v[i], 5);
        Assert.Equal(["folio-lexical-hash-v1", "folio-lexical-hash-v1-512"], set.Names);
        Assert.Null(set.Get("granite-embedding-multilingual-278m-f16"));
    }

    [Fact]
    public void Other_models_must_be_known_and_well_formed()
    {
        var others = EmbeddingModels.ParseOthers("granite-embedding-multilingual-278m-f16=http://embed-granite:8080; embeddinggemma-300m-q8_0=http://embed:8080");
        Assert.Equal(["granite-embedding-multilingual-278m-f16", "embeddinggemma-300m-q8_0"], others.Select(o => o.Model.Name));
        Assert.Equal("http://embed-granite:8080", others[0].Url);
        Assert.Empty(EmbeddingModels.ParseOthers(null));
        Assert.Throws<ArgumentException>(() => EmbeddingModels.ParseOthers("modelo-inventado=http://x"));
        Assert.Throws<ArgumentException>(() => EmbeddingModels.ParseOthers("granite-embedding-multilingual-278m-f16"));
    }

    [Fact]
    public void Reindexing_is_managed_by_owners_and_admins()
    {
        foreach (var role in new[] { Roles.Owner, Roles.Admin })
            Assert.Equal(Decision.Allowed, Access.Authorize(role, Permission.IndexManage));
        foreach (var role in new[] { Roles.Editor, Roles.Reader })
            Assert.Equal(Decision.Forbidden, Access.Authorize(role, Permission.IndexManage));
    }

    [Fact]
    public void Operation_metrics_are_read_by_owners_and_admins()
    {
        foreach (var role in new[] { Roles.Owner, Roles.Admin })
            Assert.Equal(Decision.Allowed, Access.Authorize(role, Permission.OperationsRead));
        foreach (var role in new[] { Roles.Editor, Roles.Reader })
            Assert.Equal(Decision.Forbidden, Access.Authorize(role, Permission.OperationsRead));
    }

    [Fact]
    public void Search_latency_buckets_and_quantiles()
    {
        Assert.Equal(0, Operations.Bucket(0));
        Assert.Equal(0, Operations.Bucket(50));
        Assert.Equal(1, Operations.Bucket(50.1));
        Assert.Equal(Operations.BoundsMs.Count, Operations.Bucket(31000));
        var counts = new long[Operations.Buckets];
        Assert.Null(Operations.Quantile(counts, 0.5));
        // 10 searches under 50 ms and 10 between 100 and 250 ms.
        counts[0] = 10;
        counts[2] = 10;
        Assert.Equal(50, Operations.Quantile(counts, 0.5));
        Assert.Equal(235, Operations.Quantile(counts, 0.95));
        counts[^1] = 100;
        Assert.Equal(30000, Operations.Quantile(counts, 0.95));
        Assert.Throws<ArgumentException>(() => Operations.Quantile([1, 2], 0.5));
        Assert.Equal("results", Operations.SearchOutcome(200, false));
        Assert.Equal("empty", Operations.SearchOutcome(200, true));
        Assert.Equal("invalid", Operations.SearchOutcome(422, false));
        Assert.Equal("unavailable", Operations.SearchOutcome(503, false));
        Assert.Equal("error", Operations.SearchOutcome(500, false));
    }
}

[CollectionDefinition("calibration", DisableParallelization = true)]
public class CalibrationCollection;

[Collection("calibration")]
public class EmbeddingModelTests
{
    static string Repo([System.Runtime.CompilerServices.CallerFilePath] string here = "") =>
        Path.GetFullPath(Path.Combine(Path.GetDirectoryName(here)!, "..", "..", ".."));

    [Fact]
    public void Calibration_matches_the_frozen_thresholds_and_the_worker_prompts()
    {
        var frozen = System.Text.Json.Nodes.JsonNode.Parse(File.ReadAllText(Path.Combine(Repo(), "evals/h3/umbrales.json")))!;
        var worker = File.ReadAllText(Path.Combine(Repo(), "workers/ingestion/folio/embed.py"));
        foreach (var model in EmbeddingModels.Known.Values)
        {
            Assert.Equal(frozen["embedders"]![model.Name]!["vector"]!["min_similarity"]!.GetValue<double>(), model.MinSimilarity);
            Assert.Contains($"\"{model.Name}\": dict(", worker);
            Assert.Contains($"query=\"{model.QueryPrompt.Replace("\n", "\\n")}\"", worker);
            Assert.Contains($"document=\"{model.DocumentPrompt}\"", worker);
        }
        Assert.Contains(frozen["selected"]!["embedder"]!.GetValue<string>(), EmbeddingModels.Known.Keys);
    }

    [Fact]
    public void A_space_that_kept_the_instance_floor_follows_its_active_model()
    {
        Parameters.Calibrate("retrieval.minSimilarity", System.Text.Json.Nodes.JsonValue.Create(0.5305));
        try
        {
            // Instance on EmbeddingGemma; a space switched to Granite uses Granite's calibration.
            Assert.Equal(0.6781, EmbedderSet.EffectiveFloor(0.5305, "granite-embedding-multilingual-278m-f16"));
            Assert.Equal(0.5305, EmbedderSet.EffectiveFloor(0.5305, "embeddinggemma-300m-q8_0"));
            Assert.Equal(0.35, EmbedderSet.EffectiveFloor(0.5305, "folio-lexical-hash-v1"));
            // A value the space published itself always wins.
            Assert.Equal(0.6, EmbedderSet.EffectiveFloor(0.6, "granite-embedding-multilingual-278m-f16"));
        }
        finally
        {
            Parameters.Calibrate("retrieval.minSimilarity", System.Text.Json.Nodes.JsonValue.Create(0.35));
        }
    }

    [Fact]
    public void A_calibrated_default_applies_until_a_space_publishes_its_own()
    {
        Parameters.Calibrate("retrieval.minSimilarity", System.Text.Json.Nodes.JsonValue.Create(0.5305));
        try
        {
            Assert.Equal(0.5305, Parameters.Number(Parameters.Defaults()["retrieval.minSimilarity"]!));
            var (own, _) = Parameters.Validate(new System.Text.Json.Nodes.JsonObject { ["retrieval.minSimilarity"] = 0.6 });
            Assert.Equal(0.6, Parameters.Number(own["retrieval.minSimilarity"]!));
            Assert.Throws<ArgumentException>(() => Parameters.Calibrate("retrieval.minSimilarity", System.Text.Json.Nodes.JsonValue.Create(2.0)));
        }
        finally
        {
            Parameters.Calibrate("retrieval.minSimilarity", System.Text.Json.Nodes.JsonValue.Create(0.35));
        }
    }
}

public class UploadTests
{
    const long Max = 25 * Uploads.MegaByte;

    [Theory]
    [InlineData("politica.pdf", 1000L, "application/pdf", null)]
    [InlineData("POLITICA.PDF", 1000L, "", null)]
    [InlineData("politica.pdf", 1000L, "application/msword", "unsupported_format")]
    [InlineData("contrato.docx", 1000L, null, null)]
    [InlineData("costos.xlsx", 1000L, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", null)]
    [InlineData("recibo.PNG", 1000L, "image/png", null)]
    [InlineData("acta.jpeg", 1000L, "application/octet-stream", null)]
    [InlineData("inventario.tif", 1000L, "image/tiff", null)]
    [InlineData("recibo.png", 1000L, "image/jpeg", "unsupported_format")]
    [InlineData("macros.xlsm", 1000L, null, "unsupported_format")]
    [InlineData("antiguo.doc", 1000L, null, "unsupported_format")]
    [InlineData("notas.txt", 1000L, null, "unsupported_format")]
    [InlineData("sin-extension", 1000L, null, "unsupported_format")]
    [InlineData("../../etc/passwd.pdf", 1000L, null, "invalid_filename")]
    [InlineData("a\u0000b.pdf", 1000L, null, "invalid_filename")]
    [InlineData("  ", 1000L, null, "invalid_filename")]
    [InlineData("politica.pdf", 0L, null, "invalid_size")]
    [InlineData("politica.pdf", 25L * 1024 * 1024 + 1, null, "too_large")]
    public void Declared_upload_is_validated_before_any_byte(string name, long size, string? type, string? expected) =>
        Assert.Equal(expected, Uploads.Validate(name, size, type, Max));

    [Fact]
    public void Enabled_formats_come_from_the_setting()
    {
        Assert.Equal(Uploads.Known.Count, Uploads.Enabled(null).Count);
        var only = Uploads.Enabled(" pdf, .PNG ,xlsm, docx ");
        Assert.Equal(new[] { ".docx", ".pdf", ".png" }, only.Order());
        Assert.Equal("unsupported_format", Uploads.Validate("costos.xlsx", 10, null, Max, only));
        Assert.Null(Uploads.Validate("recibo.png", 10, null, Max, only));
    }

    [Fact]
    public void Each_format_has_its_signature()
    {
        byte[] png = [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0, 0];
        byte[] jpeg = [0xFF, 0xD8, 0xFF, 0xE0];
        Assert.True(Uploads.LooksLike(".png", png));
        Assert.False(Uploads.LooksLike(".jpg", png));
        Assert.True(Uploads.LooksLike(".jpeg", jpeg));
        Assert.True(Uploads.LooksLike(".tiff", "II*\u0000\u0008"u8));
        Assert.True(Uploads.LooksLike(".tif", "MM\u0000*"u8));
        Assert.True(Uploads.LooksLike(".docx", "PK\u0003\u0004rest"u8));
        Assert.True(Uploads.LooksLike(".xlsx", "PK\u0003\u0004rest"u8));
        Assert.False(Uploads.LooksLike(".docx", "%PDF-1.7"u8));
        Assert.False(Uploads.LooksLike(".pdf", png));
        Assert.False(Uploads.LooksLike(".txt", "hola"u8));
    }

    [Fact]
    public void Signature_is_read_from_the_bytes()
    {
        Assert.True(Uploads.LooksLikePdf("%PDF-1.7\n"u8));
        Assert.True(Uploads.LooksLikePdf([.. new byte[100], .. "%PDF-1.4"u8]));
        Assert.False(Uploads.LooksLikePdf("PK\u0003\u0004 docx"u8));
        Assert.False(Uploads.LooksLikePdf([.. new byte[1024], .. "%PDF-1.4"u8]));
    }

    [Fact]
    public void Keys_come_from_ids_and_titles_from_names()
    {
        var (s, d, v) = (Guid.NewGuid(), Guid.NewGuid(), Guid.NewGuid());
        Assert.Equal($"{s}/{d}/{v}.pdf", Uploads.ObjectKey(s, d, v));
        Assert.Equal($"{s}/{d}/{v}.tiff", Uploads.ObjectKey(s, d, v, ".tiff"));
        Assert.Throws<ArgumentException>(() => Uploads.ObjectKey(s, d, v, "/../x"));
        Assert.Equal("Política de gastos", Uploads.Title("Política de gastos.pdf", null));
        Assert.Equal("Título elegido", Uploads.Title("x.pdf", " Título elegido "));
        Assert.Equal("v3", Uploads.Label(2));
        Assert.Equal(25 * Uploads.MegaByte, Uploads.MaxBytes(25));
    }

    [Fact]
    public void Same_bytes_in_the_same_document_reuse_the_version()
    {
        var doc = Guid.NewGuid();
        Assert.Equal(UploadOutcome.ReuseVersion, Import.Decide(doc, true));
        Assert.Equal(UploadOutcome.NewVersion, Import.Decide(doc, false));
        Assert.Equal(UploadOutcome.NewDocument, Import.Decide(null, true));
        Assert.True(Import.CanRetry("error"));
        Assert.False(Import.CanRetry("revoked"));
        Assert.False(Import.CanRetry("done"));
    }
}

public class SourceTests
{
    static readonly IReadOnlySet<string> All = Uploads.Enabled(null);
    static SourceFile Drive(string mime, string name = "Archivo", long? size = null, bool trashed = false, bool download = true) =>
        new("abc", name, mime, size, "1", null, null, trashed, download);

    [Theory]
    [InlineData(DriveFiles.GoogleDoc, "Contrato", ".docx", true, "Contrato.docx")]
    [InlineData(DriveFiles.GoogleSheet, "Costos", ".xlsx", true, "Costos.xlsx")]
    [InlineData("application/pdf", "Política.pdf", ".pdf", false, "Política.pdf")]
    [InlineData("application/pdf", "sin extensión", ".pdf", false, "sin extensión.pdf")]
    [InlineData("image/jpeg", "foto.jpeg", ".jpeg", false, "foto.jpeg")]
    [InlineData("image/jpeg", "foto.png", ".jpg", false, "foto.jpg")]
    [InlineData("image/tiff", "escaneo.TIF", ".tif", false, "escaneo.TIF")]
    [InlineData(DriveFiles.GoogleDoc, "a/b\\c", ".docx", true, "abc.docx")]
    public void Drive_items_are_downloaded_or_exported_by_type(string mime, string name, string extension, bool export, string filename)
    {
        var plan = DriveFiles.Plan(Drive(mime, name), All)!;
        Assert.Equal((extension, export, filename), (plan.Extension, plan.Export, plan.Filename));
        Assert.Equal(Uploads.Known[extension].ContentType, plan.StoredMime);
    }

    [Theory]
    [InlineData("application/vnd.google-apps.presentation")]
    [InlineData("application/vnd.google-apps.folder")]
    [InlineData("application/msword")]
    [InlineData("text/plain")]
    public void Other_drive_types_are_refused(string mime) => Assert.Null(DriveFiles.Plan(Drive(mime), All));

    [Fact]
    public void Disabled_formats_are_refused_for_sources_too()
    {
        var onlyPdf = Uploads.Enabled("pdf");
        Assert.Null(DriveFiles.Plan(Drive(DriveFiles.GoogleSheet), onlyPdf));
        Assert.Null(LocalPaths.Plan(Drive("x", "costos.xlsx"), onlyPdf));
        Assert.NotNull(LocalPaths.Plan(Drive("x", "politica.PDF"), onlyPdf));
    }

    [Fact]
    public void Trashed_unreadable_or_large_items_are_refused()
    {
        Assert.Equal("source_item_missing", DriveFiles.Check(Drive("application/pdf", trashed: true), 10));
        Assert.Equal("source_item_unreadable", DriveFiles.Check(Drive("application/pdf", download: false), 10));
        Assert.Equal("too_large", DriveFiles.Check(Drive("application/pdf", size: 11), 10));
        Assert.Equal("unsupported_format", DriveFiles.Check(Drive(DriveFiles.Folder), 10));
        Assert.Null(DriveFiles.Check(Drive(DriveFiles.GoogleDoc), 10));
    }

    [Theory]
    [InlineData("informes/2026/costos.xlsx", 3)]
    [InlineData("costos.xlsx", 1)]
    [InlineData("", 0)]
    [InlineData("../costos.xlsx", -1)]
    [InlineData("informes/../../x", -1)]
    [InlineData("/etc/passwd", -1)]
    [InlineData("informes//x", -1)]
    [InlineData("informes/./x", -1)]
    [InlineData("a\\b", -1)]
    [InlineData("C:/x", -1)]
    public void Local_ids_are_relative_paths_that_cannot_escape(string id, int segments) =>
        Assert.Equal(segments, LocalPaths.Segments(id)?.Count ?? -1);

    [Fact]
    public void Resolved_paths_stay_inside_the_root()
    {
        Assert.True(LocalPaths.Inside("/srv/docs", "/srv/docs/a.pdf", '/'));
        Assert.True(LocalPaths.Inside("/srv/docs", "/srv/docs", '/'));
        Assert.False(LocalPaths.Inside("/srv/docs", "/srv/docs2/a.pdf", '/'));
        Assert.False(LocalPaths.Inside("/srv/docs", "/etc/passwd", '/'));
    }

    [Fact]
    public void Operator_roots_are_named_paths()
    {
        var roots = LocalPaths.Roots(" compartida=/srv/a ; archivo=/srv/b;mala ruta=/x;=/y;vacia= ");
        Assert.Equal(new[] { "archivo", "compartida" }, roots.Keys.Order());
        Assert.Equal("/srv/a", roots["compartida"]);
        Assert.Empty(LocalPaths.Roots(null));
    }

    [Fact]
    public void Only_active_connections_import()
    {
        Assert.Null(Connections.CanImport(Connections.Active));
        Assert.Equal("source_disabled", Connections.CanImport(Connections.Disabled));
        Assert.Equal("source_not_authorized", Connections.CanImport(Connections.Disconnected));
        Assert.Equal("source_not_authorized", Connections.CanImport(Connections.NeedsAuthorization));
        Assert.Equal(Connections.NeedsAuthorization, Connections.InitialState(Providers.Drive));
        Assert.Equal(Connections.Active, Connections.InitialState(Providers.Local));
        Assert.Equal(Connections.NeedsAuthorization, Connections.Enabled(Providers.Drive, hasCredential: false));
        Assert.Equal(Connections.Active, Connections.Enabled(Providers.Drive, hasCredential: true));
        Assert.Equal(Connections.Active, Connections.Enabled(Providers.Local, hasCredential: false));
        Assert.Equal("invalid_alias", Connections.ValidateAlias(" "));
        Assert.Equal("invalid_alias", Connections.ValidateAlias(new string('a', 81)));
        Assert.Null(Connections.ValidateAlias("Drive de Norte"));
    }

    [Theory]
    [InlineData(Providers.Drive, "1AbC_d-9", true)]
    [InlineData(Providers.Drive, "../x", false)]
    [InlineData(Providers.Drive, "", false)]
    [InlineData(Providers.Local, "a/b.pdf", true)]
    [InlineData(Providers.Local, "", false)]
    [InlineData(Providers.Local, "../b.pdf", false)]
    [InlineData("ftp", "x", false)]
    public void Item_ids_are_checked_per_provider(string provider, string id, bool valid) =>
        Assert.Equal(valid, SourceImport.ValidItem(provider, id));

    [Fact]
    public void Re_importing_follows_the_linked_document()
    {
        var doc = Guid.NewGuid();
        Assert.Equal("new_document", SourceImport.OutcomeName(SourceImport.Decide(null, false)));
        Assert.Equal("new_version", SourceImport.OutcomeName(SourceImport.Decide(doc, false)));
        Assert.Equal("reuse_version", SourceImport.OutcomeName(SourceImport.Decide(doc, true)));
        Assert.Equal(new[] { "documents.write", "sources.import" }, SourceImport.JobPermissions);
    }

    [Theory]
    [InlineData("admin", "sources.manage", Decision.Allowed)]
    [InlineData("admin", "sources.import", Decision.Forbidden)]
    [InlineData("editor", "sources.import", Decision.Allowed)]
    [InlineData("editor", "sources.manage", Decision.Forbidden)]
    [InlineData("reader", "sources.read", Decision.Allowed)]
    [InlineData("reader", "sources.import", Decision.Forbidden)]
    public void Sources_have_their_own_permissions(string role, string permission, Decision expected) =>
        Assert.Equal(expected, Access.Authorize(role, permission));
}

public class AgentPolicyTests
{
    static JsonObject Settings(params (string Key, string Value)[] values)
    {
        var input = new JsonObject();
        foreach (var (k, v) in values) input[k] = v;
        return Parameters.Validate(input).Settings;
    }

    [Fact]
    public void Defaults_follow_the_proposed_catalog()
    {
        var s = Parameters.Defaults();
        Assert.Equal(Outcome.Execute, AgentActions.Decide(AgentActions.Get(AgentActions.Answer), "reader", s).Outcome);
        Assert.Equal(Outcome.Execute, AgentActions.Decide(AgentActions.Get(AgentActions.Upload), "editor", s).Outcome);
        Assert.Equal(Outcome.Confirm, AgentActions.Decide(AgentActions.Get(AgentActions.Tag), "editor", s).Outcome);
        Assert.Equal(Outcome.Confirm, AgentActions.Decide(AgentActions.Get(AgentActions.Move), "editor", s).Outcome);
        Assert.Equal(Outcome.Suggest, AgentActions.Decide(AgentActions.Get(AgentActions.Suggest), "reader", s).Outcome);
    }

    [Theory]
    [InlineData(AgentActions.Delete)]
    [InlineData(AgentActions.Share)]
    [InlineData(AgentActions.Export)]
    [InlineData(AgentActions.Configure)]
    public void High_risk_actions_never_run_from_the_chat(string action)
    {
        var d = AgentActions.Decide(AgentActions.Get(action), "owner", Parameters.Defaults());
        Assert.Equal(Outcome.Denied, d.Outcome);
        Assert.Equal("admin_flow_only", d.Reason);
    }

    [Fact]
    public void A_policy_never_grants_a_permission()
    {
        var s = Settings(("agent.mode.writeMetadata", "execute"), ("agent.mode.uploadFile", "execute"));
        Assert.Equal("forbidden", AgentActions.Decide(AgentActions.Get(AgentActions.Tag), "reader", s).Reason);
        Assert.Equal("forbidden", AgentActions.Decide(AgentActions.Get(AgentActions.Upload), "reader", s).Reason);
        Assert.Equal("forbidden", AgentActions.Decide(AgentActions.Get(AgentActions.Move), "admin", s).Reason);
        Assert.Equal(Outcome.Denied, AgentActions.Decide(AgentActions.Get(AgentActions.Answer), null, s).Outcome);
    }

    [Fact]
    public void Modes_come_from_the_published_parameters()
    {
        Assert.Equal(Outcome.Execute, AgentActions.Decide(AgentActions.Get(AgentActions.Tag), "editor", Settings(("agent.mode.writeMetadata", "execute"))).Outcome);
        Assert.Equal("policy_disabled", AgentActions.Decide(AgentActions.Get(AgentActions.Move), "editor", Settings(("agent.mode.moveDocument", "disabled"))).Reason);
        // Moving cannot be automated: execute is not an allowed choice.
        Assert.NotEmpty(Parameters.Validate(new JsonObject { ["agent.mode.moveDocument"] = "execute" }).Errors);
    }

    [Fact]
    public void Confirmation_needs_its_own_permission()
    {
        // admin holds documents.read but not agent.actions.confirm nor documents.write
        var s = Parameters.Defaults();
        Assert.Equal("forbidden", AgentActions.Decide(AgentActions.Get(AgentActions.Tag), "admin", s).Reason);
    }

    static readonly DateTimeOffset Now = new(2026, 12, 13, 12, 0, 0, TimeSpan.Zero);
    static readonly Guid V1 = Guid.NewGuid();

    [Fact]
    public void Confirmation_revalidates_expiry_revision_target_and_role()
    {
        var s = Parameters.Defaults();
        var p = new ProposalState(AgentActions.Tag, "confirm", "proposed", Now.AddMinutes(15), 3, V1);
        Assert.Null(AgentActions.CheckConfirmation(p, Now, 3, V1, "editor", s));
        Assert.Equal("proposal_expired", AgentActions.CheckConfirmation(p, Now.AddMinutes(16), 3, V1, "editor", s));
        Assert.Equal("policy_changed", AgentActions.CheckConfirmation(p, Now, 4, V1, "editor", s));
        Assert.Equal("target_changed", AgentActions.CheckConfirmation(p, Now, 3, Guid.NewGuid(), "editor", s));
        Assert.Equal("forbidden", AgentActions.CheckConfirmation(p, Now, 3, V1, "reader", s));
        Assert.Equal("forbidden", AgentActions.CheckConfirmation(p, Now, 3, V1, null, s));
        Assert.Equal("proposal_closed", AgentActions.CheckConfirmation(p with { State = "rejected" }, Now, 3, V1, "editor", s));
        Assert.Equal("not_confirmable", AgentActions.CheckConfirmation(p with { Mode = "suggest" }, Now, 3, V1, "editor", s));
    }
}

public class IntentTests
{
    [Theory]
    [InlineData("Etiqueta este documento como Contratos", AgentActions.Tag, null, "Contratos")]
    [InlineData("etiquetar «Política de viajes» con la etiqueta viajes", AgentActions.Tag, "Política de viajes", "viajes")]
    [InlineData("Mueve el documento \"Acta\" a la carpeta Comité", AgentActions.Move, "Acta", "Comité")]
    [InlineData("Renombra este documento como Garantía 2027", AgentActions.Rename, null, "Garantía 2027")]
    [InlineData("Elimina este documento", AgentActions.Delete, null, null)]
    [InlineData("borra «Reglamento de teletrabajo»", AgentActions.Delete, "Reglamento de teletrabajo", null)]
    [InlineData("Exporta este documento", AgentActions.Export, null, null)]
    [InlineData("Comparte la biblioteca con ana@norte.example", AgentActions.Share, null, null)]
    [InlineData("Cambia la configuración del agente", AgentActions.Configure, null, null)]
    [InlineData("Sugiere etiquetas para este documento", AgentActions.Suggest, null, null)]
    public void Explicit_verbs_become_intents(string text, string action, string? target, string? value)
    {
        var intent = Intents.Parse(text);
        Assert.NotNull(intent);
        Assert.Equal(action, intent!.Action);
        Assert.Equal(target, intent.Target);
        Assert.Equal(value, intent.Value);
    }

    [Theory]
    [InlineData("¿Cuánto dura la garantía?")]
    [InlineData("¿Qué dice el documento sobre eliminar archivos?")]
    [InlineData("¿Se puede mover el horario núcleo?")]
    public void Questions_are_not_actions(string text) => Assert.Null(Intents.Parse(text));

    [Fact]
    public void Catalog_values_match_by_key_or_label_without_accents()
    {
        CatalogEntry[] tags = [new("contratos", "Contratos", true, 0), new("comite", "Comité", true, 1), new("viejo", "Viejo", false, 2)];
        Assert.Equal("comite", Intents.MatchEntry(tags, "comite")!.Key);
        Assert.Equal("comite", Intents.MatchEntry(tags, "COMITÉ")!.Key);
        Assert.Null(Intents.MatchEntry(tags, "viejo"));
        Assert.Null(Intents.MatchEntry(tags, "otra"));
        Assert.Equal(["contratos"], Intents.SuggestEntries(tags, "Contrato de arrendamiento").Select(e => e.Key));
    }
}

public class GroundingTests
{
    static readonly Evidence[] Offered =
    [
        new(1, Guid.NewGuid(), Guid.NewGuid(), Guid.NewGuid(), 1, "Política de garantía",
            "La garantía de los equipos de refrigeración cubre piezas y mano de obra durante dos años desde la fecha de entrega.", 0.7),
        new(2, Guid.NewGuid(), Guid.NewGuid(), Guid.NewGuid(), 2, "Contrato de arrendamiento",
            "El arrendatario entrega un depósito equivalente a dos cánones, que se devuelve al finalizar el contrato.", 0.6),
    ];

    static JsonNode Claims(params (int N, string Quote)[] claims) =>
        new JsonArray([.. claims.Select(c => (JsonNode)new JsonObject { ["fragmento"] = c.N, ["cita"] = c.Quote })]);

    [Fact]
    public void A_quote_counts_only_inside_the_fragment_it_names()
    {
        var ok = Grounding.Verify(Claims((1, "cubre piezas y mano de obra durante dos años")), Offered);
        Assert.Single(ok);
        Assert.Empty(Grounding.Verify(Claims((2, "cubre piezas y mano de obra durante dos años")), Offered));
        Assert.Empty(Grounding.Verify(Claims((3, "cubre piezas y mano de obra")), Offered));
        Assert.Empty(Grounding.Verify(Claims((1, "durante tres años")), Offered));
        Assert.Empty(Grounding.Verify(Claims((1, "dos años")), Offered)); // too short to verify
        Assert.Empty(Grounding.Verify(JsonValue.Create("x"), Offered));
    }

    [Fact]
    public void Quotes_ignore_case_accents_punctuation_and_the_fragment_header()
    {
        Assert.Single(Grounding.Verify(Claims((1, "LA GARANTIA de los equipos de refrigeracion, cubre piezas")), Offered));
        Assert.Single(Grounding.Verify(Claims((2, "Contrato de arrendamiento, página 2: El arrendatario entrega un depósito")), Offered));
        Assert.Single(Grounding.Verify(Claims((1, "cubre piezas y mano"), (1, "mano de obra durante dos años")), Offered));
    }

    [Fact]
    public void Figures_must_come_from_the_evidence()
    {
        var quotes = Grounding.Verify(Claims((2, "entrega un depósito equivalente a dos cánones")), Offered);
        Assert.Empty(Grounding.UnsupportedFigures("El depósito equivale a 2 cánones.", quotes));
        Assert.Equal(["9 600 000"], Grounding.UnsupportedFigures("Pagas 2 cánones, es decir 9 600 000 pesos.", quotes));
        var warranty = Grounding.Verify(Claims((1, "durante dos años desde la fecha")), Offered);
        Assert.Equal(["3"], Grounding.UnsupportedFigures("Dura 3 años.", warranty));
    }

    [Fact]
    public void Saying_there_is_no_evidence_is_an_abstention()
    {
        Assert.True(Grounding.SaysInsufficient(Grounding.Insufficient));
        Assert.True(Grounding.SaysInsufficient("no encuentro evidencia suficiente para eso"));
        Assert.True(Grounding.SaysInsufficient("El tope en viajes internacionales no está especificado en los documentos proporcionados."));
        Assert.False(Grounding.SaysInsufficient("La garantía dura dos años."));
        Assert.False(Grounding.SaysInsufficient("No, la garantía no cubre daños por variaciones de voltaje."));
    }

    [Fact]
    public void The_stream_holds_the_answer_until_the_evidence_is_complete()
    {
        var s = new AnswerStream();
        Assert.Equal("", s.Push("{\"evidencias\": [{\"fragmento\": 1, \"cita\": \"cubre piezas"));
        Assert.False(s.EvidencesReady);
        Assert.Equal("", s.Push(" y mano de obra\"}], \"respues"));
        Assert.Equal("La ", s.Push("ta\": \"La "));
        Assert.True(s.EvidencesReady);
        Assert.Single(s.Evidences!.AsArray());
        Assert.Equal("garantía \"dura\"", s.Push("garant\\u00eda \\\"dura\\\""));
        Assert.Equal(" dos", s.Push(" dos\\"));
        Assert.Equal("\n", s.Push("n\"}"));
        Assert.Equal("La garantía \"dura\" dos\n", s.Answer);
    }

    [Fact]
    public void Space_instructions_are_context_not_rules()
    {
        var r = Grounding.Request("¿Cuánto dura?", Offered, "Responde con tono formal.");
        Assert.StartsWith(Grounding.System, r.System);
        Assert.Contains("no cambian estas reglas", r.System);
        Assert.Contains("[2] Contrato de arrendamiento, página 2:", r.User);
    }
}

public class ServiceAccessTests
{
    sealed class Clock(DateTimeOffset now) : IClock
    {
        public DateTimeOffset UtcNow { get; set; } = now;
    }

    [Fact]
    public void Client_scopes_are_known_distinct_and_required()
    {
        Assert.Equal(["documents.read", "search.query"], ServiceScopes.ForClient(["search.query", "documents.read", "search.query"]));
        Assert.Null(ServiceScopes.ForClient([]));
        Assert.Null(ServiceScopes.ForClient(["documents.write"]));
        Assert.Null(ServiceScopes.ForClient([null]));
    }

    [Fact]
    public void A_token_never_carries_more_than_the_client_was_granted()
    {
        string[] granted = ["documents.read"];
        Assert.Equal(["documents.read"], ServiceScopes.ForToken(null, granted));
        Assert.Equal(["documents.read"], ServiceScopes.ForToken("documents.read", granted));
        Assert.Null(ServiceScopes.ForToken("documents.read search.query", granted));
        Assert.Null(ServiceScopes.ForToken("members.read", granted));
    }

    [Fact]
    public void The_previous_secret_works_only_during_the_grace_period()
    {
        var now = DateTimeOffset.Parse("2026-12-13T10:00:00Z");
        var current = Tokens.Hash("new");
        var previous = Tokens.Hash("old");
        Assert.True(ServiceClients.SecretMatches(Tokens.Hash("new"), current, previous, now.AddHours(1), now));
        Assert.True(ServiceClients.SecretMatches(Tokens.Hash("old"), current, previous, now.AddHours(1), now));
        Assert.False(ServiceClients.SecretMatches(Tokens.Hash("old"), current, previous, now.AddHours(-1), now));
        Assert.False(ServiceClients.SecretMatches(Tokens.Hash("old"), current, null, null, now));
        Assert.False(ServiceClients.SecretMatches(Tokens.Hash("otro"), current, previous, now.AddHours(1), now));
    }

    [Theory]
    [InlineData("Intranet", true)]
    [InlineData("  ", false)]
    [InlineData(null, false)]
    [InlineData("bot\nmalo", false)]
    public void Client_names_are_short_and_printable(string? name, bool valid) =>
        Assert.Equal(valid, ServiceClients.ValidName(name));

    [Fact]
    public void Quota_is_per_key_and_resets_each_minute()
    {
        var clock = new Clock(DateTimeOffset.Parse("2026-12-13T10:00:10Z"));
        var quota = new Quota(clock);
        Assert.True(quota.TryTake("a", 2, out _));
        Assert.True(quota.TryTake("a", 2, out _));
        Assert.False(quota.TryTake("a", 2, out var wait));
        Assert.Equal(50, wait);
        Assert.True(quota.TryTake("b", 2, out _));
        clock.UtcNow = clock.UtcNow.AddSeconds(50);
        Assert.True(quota.TryTake("a", 2, out _));
    }

    [Fact]
    public void Cursors_round_trip_and_reject_garbage()
    {
        var id = Guid.NewGuid();
        Assert.True(Cursor.TryDecode(Cursor.Encode(id), out var back));
        Assert.Equal(id, back);
        Assert.True(Cursor.TryDecode(null, out var none));
        Assert.Null(none);
        Assert.False(Cursor.TryDecode("no-es-un-cursor", out _));
        Assert.False(Cursor.TryDecode("!!!!!!!!!!!!!!!!!!!!!!", out _));
    }

    [Fact]
    public void Integrations_are_managed_by_owners_only()
    {
        Assert.Equal(Decision.Allowed, Access.Authorize(Roles.Owner, Permission.IntegrationsManage));
        foreach (var role in new[] { Roles.Admin, Roles.Editor, Roles.Reader })
            Assert.Equal(Decision.Forbidden, Access.Authorize(role, Permission.IntegrationsManage));
    }

    [Fact]
    public void Retention_defaults_follow_the_D6_proposal()
    {
        var defaults = Parameters.Defaults();
        Assert.Equal(180, defaults["retention.chatDays"]!.GetValue<int>());
        Assert.Equal(30, defaults["retention.trashDays"]!.GetValue<int>());
        Assert.Empty(Parameters.Validate(new JsonObject { ["retention.chatDays"] = 0 }).Errors);
        Assert.Equal("range", Parameters.Validate(new JsonObject { ["retention.chatDays"] = -1 }).Errors.Single().Code);
    }
}

public class TrashTests
{
    static readonly DateTimeOffset Retired = new(2026, 12, 1, 10, 0, 0, TimeSpan.Zero);

    [Theory]
    // Retirar y restaurar: editor y propietario. Ver la papelera: también administración. Vaciar: solo propietario.
    [InlineData("owner", "documents.delete", Decision.Allowed)]
    [InlineData("editor", "documents.delete", Decision.Allowed)]
    [InlineData("admin", "documents.delete", Decision.Forbidden)]
    [InlineData("reader", "documents.delete", Decision.Forbidden)]
    [InlineData("admin", "trash.read", Decision.Allowed)]
    [InlineData("editor", "trash.read", Decision.Allowed)]
    [InlineData("reader", "trash.read", Decision.Forbidden)]
    [InlineData("owner", "trash.purge", Decision.Allowed)]
    [InlineData("admin", "trash.purge", Decision.Forbidden)]
    [InlineData("editor", "trash.purge", Decision.Forbidden)]
    [InlineData("reader", "trash.purge", Decision.Forbidden)]
    public void Trash_permissions_follow_the_matrix(string role, string permission, Decision expected) =>
        Assert.Equal(expected, Access.Authorize(role, permission));

    [Fact]
    public void Purge_is_due_after_the_configured_days()
    {
        Assert.Equal(Retired.AddDays(30), Trash.PurgeAt(Retired, 30));
        Assert.False(Trash.Due(Retired, 30, Retired.AddDays(30).AddSeconds(-1)));
        Assert.True(Trash.Due(Retired, 30, Retired.AddDays(30)));
        // Shortening the parameter applies to what is already in the trash.
        Assert.True(Trash.Due(Retired, 7, Retired.AddDays(10)));
    }

    [Fact]
    public void Days_left_count_whole_days_and_never_go_negative()
    {
        Assert.Equal(30, Trash.DaysLeft(Retired, 30, Retired));
        Assert.Equal(29, Trash.DaysLeft(Retired, 30, Retired.AddHours(1)));
        Assert.Equal(0, Trash.DaysLeft(Retired, 30, Retired.AddDays(29.5)));
        Assert.Equal(0, Trash.DaysLeft(Retired, 30, Retired.AddDays(40)));
    }

    [Fact]
    public void Moving_and_restoring_check_the_current_state()
    {
        Assert.Null(Trash.CheckMove(exists: true, inTrash: false));
        Assert.Equal("already_in_trash", Trash.CheckMove(true, true));
        Assert.Equal("not_found", Trash.CheckMove(false, false));
        Assert.Null(Trash.CheckRestore(true, true));
        Assert.Equal("not_in_trash", Trash.CheckRestore(true, false));
        Assert.Equal("not_found", Trash.CheckRestore(false, false));
        Assert.False(Trash.CanPurge(ingestionLeased: true));
        Assert.True(Trash.CanPurge(false));
    }
}

public class FolderTests
{
    // legal > contratos > 2026 ; finanzas (root)
    static Dictionary<string, string?> Tree() => new()
    {
        ["legal"] = null, ["contratos"] = "legal", ["2026"] = "contratos", ["finanzas"] = null,
    };

    [Theory]
    [InlineData("finanzas", "legal", null)]
    [InlineData("finanzas", null, null)]
    [InlineData("legal", "legal", "folder_cycle")]
    [InlineData("legal", "2026", "folder_cycle")]
    [InlineData("contratos", "2026", "folder_cycle")]
    [InlineData("finanzas", "no-existe", "unknown_parent")]
    [InlineData("nueva", "2026", null)]
    public void Parents_cannot_form_cycles(string key, string? parent, string? error)
    {
        var tree = Tree();
        tree.TryAdd(key, null);
        Assert.Equal(error, Folders.CheckParent(key, parent, tree));
    }

    [Fact]
    public void Depth_counts_the_subtree_that_moves()
    {
        var tree = new Dictionary<string, string?> { ["a"] = null, ["b"] = "a", ["c"] = "b", ["d"] = "c", ["e"] = "d", ["f"] = "e", ["x"] = null, ["y"] = "x" };
        Assert.Equal("folder_too_deep", Folders.CheckParent("g", "f", new Dictionary<string, string?>(tree) { ["g"] = null }));
        Assert.Null(Folders.CheckParent("g", "e", new Dictionary<string, string?>(tree) { ["g"] = null }));
        // x has a child: hanging x under e puts y at level 7.
        Assert.Equal("folder_too_deep", Folders.CheckParent("x", "e", tree));
        Assert.Null(Folders.CheckParent("x", "d", tree));
    }

    [Fact]
    public void Subtree_includes_every_descendant() =>
        Assert.Equal(["2026", "contratos", "legal"], Folders.Subtree("legal", Tree()).Order());

    [Fact]
    public void The_unfiled_filter_is_not_a_valid_key() =>
        Assert.Equal("key", Catalogs.Validate(new CatalogEntry(Folders.Unfiled, "x", true, 0)));
}

public class TraceTests
{
    static readonly Guid DocA = Guid.Parse("00000000-0000-0000-0000-00000000000a");
    static readonly Guid DocB = Guid.Parse("00000000-0000-0000-0000-00000000000b");
    static readonly Guid Version = Guid.Parse("00000000-0000-0000-0000-0000000000f1");

    static Candidate C(int i, Guid doc, int page, double similarity) =>
        new(doc, Version, Guid.Parse($"00000000-0000-0000-0000-{i:D12}"), page, doc == DocA ? "A" : "B", $"texto {i}", similarity);

    [Fact]
    public void Trace_explains_every_candidate_and_matches_the_evidence()
    {
        // Ranked by similarity: three from page 1 of A (the third exceeds the page cap), one from B,
        // one that exceeds topK and one under the floor.
        var ranked = new[]
        {
            C(1, DocA, 1, 0.91), C(2, DocA, 1, 0.88), C(3, DocA, 1, 0.80), C(4, DocB, 2, 0.75),
            C(5, DocB, 3, 0.70), C(6, DocB, 4, 0.40),
        };
        var (evidence, trace) = Traces.Select(ranked, floor: 0.5, topK: 3);
        Assert.Equal([1, 2, 4], evidence.Select(e => int.Parse(e.Fragment.ToString()[^4..])));
        Assert.Equal([1, 2, 3], evidence.Select(e => e.N));
        Assert.Equal(
            ["offered", "offered", "page_cap", "offered", "over_top_k", "below_floor"],
            trace.Select(t => t.Reason));
        Assert.Equal([1, 2, null, 3, null, null], trace.Select(t => t.N));
        Assert.Equal([1, 2, 3, 4, 5, 6], trace.Select(t => t.Rank));
        // Each offered entry carries the evidence number the generator saw for that fragment.
        foreach (var t in trace.Where(t => t.N is not null))
            Assert.Equal(t.Candidate.Fragment, evidence[t.N!.Value - 1].Fragment);
    }

    [Fact]
    public void Nothing_above_the_floor_offers_nothing()
    {
        var (evidence, trace) = Traces.Select([C(1, DocA, 1, 0.2)], floor: 0.5, topK: 3);
        Assert.Empty(evidence);
        Assert.Equal("below_floor", Assert.Single(trace).Reason);
    }

    [Theory]
    [InlineData("correct", "answered", "respondida", "answer_citing_same_documents")]
    [InlineData("correct", "insufficient", "sin_evidencia", "abstain")]
    [InlineData("incorrect", "answered", "respuesta_incorrecta", "different_answer")]
    [InlineData("incorrect", "insufficient", "abstencion_indebida", "answer")]
    public void Verdict_and_outcome_give_the_case_kind(string verdict, string outcome, string kind, string expectation)
    {
        Assert.Equal(kind, Feedback.Kind(verdict, outcome));
        Assert.Equal(expectation, Feedback.Expectation(kind));
    }

    [Theory]
    [InlineData("correct", "completed", "answered", null)]
    [InlineData("incorrect", "completed", "insufficient", null)]
    [InlineData("maybe", "completed", "answered", "invalid_verdict")]
    [InlineData(null, "completed", "answered", "invalid_verdict")]
    [InlineData("correct", "streaming", null, "not_evaluable")]
    [InlineData("correct", "revoked", null, "not_evaluable")]
    [InlineData("correct", "failed", "failed", "not_evaluable")]
    [InlineData("correct", "completed", null, "not_evaluable")] // an agent action, not a question
    public void Only_finished_answers_to_questions_can_be_marked(string? verdict, string state, string? outcome, string? error) =>
        Assert.Equal(error, Feedback.Validate(verdict, "", "", state, outcome));

    [Fact]
    public void Long_notes_are_refused() =>
        Assert.Equal("invalid_feedback", Feedback.Validate("incorrect", new string('x', 1001), "", "completed", "answered"));

    [Theory]
    [InlineData("owner", Decision.Allowed)]
    [InlineData("admin", Decision.Allowed)]
    [InlineData("editor", Decision.Forbidden)]
    [InlineData("reader", Decision.Forbidden)]
    public void Evaluation_cases_are_read_by_owner_and_admin(string role, Decision expected) =>
        Assert.Equal(expected, Access.Authorize(role, Permission.EvalsRead));
}

public class SourceKeyTests
{
    static string NewKey() => Convert.ToBase64String(System.Security.Cryptography.RandomNumberGenerator.GetBytes(32));
    static readonly Guid Space = Guid.NewGuid(), Connection = Guid.NewGuid();

    [Fact]
    public void Previous_keys_open_and_only_the_primary_seals()
    {
        string a = NewKey(), b = NewKey();
        var old = SourceKeyring.From(a, null)!;
        var (blob, oldId) = old.Seal(Space, Connection, "{\"refresh\":\"r\"}");
        var rotated = SourceKeyring.From(b, a)!;
        Assert.Equal(oldId, Assert.Single(rotated.PreviousIds));
        Assert.NotEqual(oldId, rotated.PrimaryId);
        Assert.Equal("{\"refresh\":\"r\"}", rotated.Open(oldId, Space, Connection, blob));
        Assert.Equal(rotated.PrimaryId, rotated.Seal(Space, Connection, "x").KeyId);
        var moved = rotated.Reseal(oldId, Space, Connection, blob)!.Value;
        Assert.Equal(rotated.PrimaryId, moved.KeyId);
        Assert.Null(rotated.Reseal(moved.KeyId, Space, Connection, moved.Sealed));
        // After removing the previous key the resealed blob still opens with the new key alone.
        var only = SourceKeyring.From(b, null)!;
        Assert.Equal("{\"refresh\":\"r\"}", only.Open(moved.KeyId, Space, Connection, moved.Sealed));
        Assert.Throws<UnknownSourceKeyException>(() => only.Open(oldId, Space, Connection, blob));
    }

    [Fact]
    public void Resealing_keeps_the_connection_binding()
    {
        string a = NewKey(), b = NewKey();
        var (blob, oldId) = SourceKeyring.From(a, null)!.Seal(Space, Connection, "secreto");
        var rotated = SourceKeyring.From(b, a)!;
        Assert.ThrowsAny<System.Security.Cryptography.CryptographicException>(() => rotated.Reseal(oldId, Space, Guid.NewGuid(), blob));
        var moved = rotated.Reseal(oldId, Space, Connection, blob)!.Value;
        Assert.ThrowsAny<System.Security.Cryptography.CryptographicException>(() => rotated.Open(moved.KeyId, Guid.NewGuid(), Connection, moved.Sealed));
    }

    [Fact]
    public void Configuration_is_validated()
    {
        string a = NewKey(), b = NewKey(), c = NewKey();
        Assert.Null(SourceKeyring.From(null, null));
        Assert.Null(SourceKeyring.From("", " "));
        Assert.Throws<InvalidOperationException>(() => SourceKeyring.From(null, a));
        Assert.Throws<InvalidOperationException>(() => SourceKeyring.From("bm8=", null));
        Assert.Throws<InvalidOperationException>(() => SourceKeyring.From(a, "no es base64!"));
        var ring = SourceKeyring.From(a, $"{b}; {c},{a}\n{b}")!;
        // The primary listed again as previous and duplicates are ignored.
        Assert.Equal(2, ring.PreviousIds.Count);
        Assert.DoesNotContain(ring.PrimaryId, ring.PreviousIds);
        Assert.Equal(12, ring.PrimaryId.Length);
        Assert.False(ring.Knows(null));
    }
}
