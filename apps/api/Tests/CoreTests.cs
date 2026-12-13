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
