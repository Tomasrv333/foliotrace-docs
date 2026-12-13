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
