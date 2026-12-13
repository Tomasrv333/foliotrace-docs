using System.Globalization;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace FolioTrace.Core;

public enum ParameterKind { Integer, Number, Choice, Text }

/// <summary>Typed parameter definition. Instance limits bound what a space may choose.</summary>
public record ParameterDefinition(
    string Key, string Title, string Effect, ParameterKind Kind, JsonNode Default,
    double Min = 0, double Max = 0, IReadOnlyList<string>? Choices = null, int MaxLength = 0);

public record ParameterError(string Key, string Code);

public static class Parameters
{
    static readonly string[] Modes = ["disabled", "suggest", "confirm", "execute"];

    public static readonly IReadOnlyList<ParameterDefinition> Definitions =
    [
        new("search.defaultScope", "Ámbito de búsqueda", "Alcance que usa una consulta si no se elige otro.",
            ParameterKind.Choice, "space", Choices: ["space", "folder", "document"]),
        new("retrieval.topK", "Fragmentos recuperados", "Máximo de fragmentos evaluados por consulta.",
            ParameterKind.Integer, 3, 1, 20),
        new("retrieval.minSimilarity", "Similitud mínima", "Por debajo de este valor se responde que falta evidencia.",
            ParameterKind.Number, 0.35, 0.05, 0.95),
        new("limits.uploadMb", "Tamaño máximo de carga", "Megabytes por archivo, dentro del máximo de la instancia.",
            ParameterKind.Integer, 25, 1, 100),
        new("agent.instructions", "Instrucciones del agente", "Contexto de comportamiento. No concede permisos.",
            ParameterKind.Text, "", MaxLength: 2000),
        new("agent.mode.suggestMetadata", "Sugerir nombre, etiquetas o carpeta", "Modo del agente para esta acción.",
            ParameterKind.Choice, "suggest", Choices: ["disabled", "suggest"]),
        new("agent.mode.writeMetadata", "Escribir metadatos", "Modo del agente para esta acción.",
            ParameterKind.Choice, "confirm", Choices: Modes),
        new("agent.mode.moveDocument", "Mover un documento", "Modo del agente para esta acción.",
            ParameterKind.Choice, "confirm", Choices: ["disabled", "suggest", "confirm"]),
        new("agent.mode.uploadFile", "Cargar un archivo elegido", "Modo del agente para esta acción.",
            ParameterKind.Choice, "execute", Choices: Modes),
        // H4
        new("agent.answerMode", "Respuesta del chat", "generate redacta con el modelo y verifica cada cita; extractive responde con los fragmentos encontrados.",
            ParameterKind.Choice, "generate", Choices: ["generate", "extractive"]),
        new("agent.proposalMinutes", "Vigencia de una propuesta", "Minutos para confirmar una acción propuesta por el agente.",
            ParameterKind.Integer, 15, 1, 1440),
        // H5 retention (D6 proposal, still open): versions are kept while their document exists.
        new("retention.chatDays", "Retención de chats", "Días sin actividad tras los que se borra una conversación con sus mensajes y citas. 0 las conserva.",
            ParameterKind.Integer, 180, 0, 3650),
        new("retention.trashDays", "Días en la papelera", "Días que un documento retirado permanece en la papelera, recuperable, antes de purgarse con sus versiones y archivos.",
            ParameterKind.Integer, 30, 1, 365),
    ];

    static readonly Dictionary<string, JsonNode> Calibrated = [];

    /// <summary>
    /// Instance calibration of a default, set once at startup. The configured embedding model
    /// brings its own similarity floor (H3); a space can still publish another value.
    /// </summary>
    public static void Calibrate(string key, JsonNode value)
    {
        var d = Definitions.Single(x => x.Key == key);
        if (Check(d, value) is { } code) throw new ArgumentException($"{key}: {code}");
        Calibrated[key] = value.DeepClone();
    }

    public static JsonObject Defaults()
    {
        var result = new JsonObject();
        foreach (var d in Definitions) result[d.Key] = (Calibrated.GetValueOrDefault(d.Key) ?? d.Default).DeepClone();
        return result;
    }

    /// <summary>
    /// Validates a full or partial settings object. Unknown keys and out-of-range values are
    /// rejected. Missing keys take the default, so the result is always complete.
    /// </summary>
    public static (JsonObject Settings, IReadOnlyList<ParameterError> Errors) Validate(JsonObject? input)
    {
        var errors = new List<ParameterError>();
        var result = Defaults();
        if (input is null) return (result, [new("", "required")]);
        foreach (var (key, value) in input)
        {
            var d = Definitions.FirstOrDefault(x => x.Key == key);
            if (d is null) { errors.Add(new(key, "unknown")); continue; }
            var code = Check(d, value);
            if (code is not null) errors.Add(new(key, code));
            else result[key] = d.Kind switch
            {
                ParameterKind.Integer => JsonValue.Create((int)Number(value!)),
                ParameterKind.Number => JsonValue.Create(Number(value!)),
                _ => value!.DeepClone(),
            };
        }
        return (result, errors);
    }

    /// <summary>Reads a numeric setting whatever its JSON backing.</summary>
    public static double Number(JsonNode node) => double.Parse(node.ToJsonString(), CultureInfo.InvariantCulture);

    static string? Check(ParameterDefinition d, JsonNode? value)
    {
        if (value is not JsonValue v) return "type";
        switch (d.Kind)
        {
            case ParameterKind.Integer or ParameterKind.Number:
                if (v.GetValueKind() != JsonValueKind.Number) return "type";
                var n = double.Parse(v.ToJsonString(), CultureInfo.InvariantCulture);
                if (d.Kind == ParameterKind.Integer && n != Math.Floor(n)) return "type";
                return n < d.Min || n > d.Max ? "range" : null;
            case ParameterKind.Choice:
                if (!v.TryGetValue<string>(out var s)) return "type";
                return d.Choices!.Contains(s) ? null : "choice";
            case ParameterKind.Text:
                if (!v.TryGetValue<string>(out var t)) return "type";
                return t.Length > d.MaxLength ? "length" : null;
            default:
                return "type";
        }
    }
}
