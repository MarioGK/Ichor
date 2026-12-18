using System.Buffers;
using System.Globalization;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.Json.Serialization;

namespace Noe.Primitives.Serialization;

public static class NoeJsonConventions
{
    public const int ProtocolVersion = 1;

    public static JsonSerializerOptions Options { get; } = CreateOptions();

    private static JsonSerializerOptions CreateOptions()
    {
        var options = new JsonSerializerOptions
        {
            PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
            AllowDuplicateProperties = false,
            Converters = { new JsonStringEnumConverter(JsonNamingPolicy.CamelCase, allowIntegerValues: false) }
        };
        options.MakeReadOnly(populateMissingResolver: true);
        return options;
    }

    public static string UtcIso8601(DateTimeOffset value) =>
        value.UtcDateTime.ToString("O", CultureInfo.InvariantCulture);

    public static string UtcIso8601(DateTime value) => value.Kind == DateTimeKind.Unspecified
        ? throw new ArgumentException("An explicit time zone is required.", nameof(value))
        : value.ToUniversalTime().ToString("O", CultureInfo.InvariantCulture);

    public static string Canonicalize(JsonNode? node) => Canonicalize(node?.ToJsonString(Options) ?? "null");

    /// <summary>Sort decoded object keys ordinally, preserve array order and normalize exact decimal values.</summary>
    public static string Canonicalize(string json)
    {
        using var document = JsonDocument.Parse(json, new JsonDocumentOptions { AllowDuplicateProperties = false });
        var buffer = new ArrayBufferWriter<byte>();
        using (var writer = new Utf8JsonWriter(buffer))
            WriteCanonical(writer, document.RootElement);
        return Encoding.UTF8.GetString(buffer.WrittenSpan);
    }

    private static void WriteCanonical(Utf8JsonWriter writer, JsonElement value)
    {
        switch (value.ValueKind)
        {
            case JsonValueKind.Object:
                writer.WriteStartObject();
                foreach (var property in value.EnumerateObject().OrderBy(p => p.Name, StringComparer.Ordinal))
                {
                    writer.WritePropertyName(property.Name);
                    WriteCanonical(writer, property.Value);
                }
                writer.WriteEndObject();
                break;
            case JsonValueKind.Array:
                writer.WriteStartArray();
                foreach (var item in value.EnumerateArray())
                    WriteCanonical(writer, item);
                writer.WriteEndArray();
                break;
            case JsonValueKind.Number:
                writer.WriteRawValue(NormalizeNumber(value.GetRawText()));
                break;
            default:
                value.WriteTo(writer);
                break;
        }
    }

    // Work on decimal digits so two distinct large integers never hash to the same rounded double.
    // Use scientific notation outside [1e-6, 1e21) to bound expansion of short inputs such as 1e999.
    private static string NormalizeNumber(string raw)
    {
        var magnitude = raw.AsSpan().TrimStart('-');
        int e = magnitude.IndexOfAny('e', 'E');
        int exponent = 0;
        if (e >= 0)
        {
            if (!int.TryParse(magnitude[(e + 1)..], NumberStyles.AllowLeadingSign, CultureInfo.InvariantCulture, out exponent))
                throw new JsonException("Number exponent outside the supported range.");
            magnitude = magnitude[..e];
        }

        int point = magnitude.IndexOf('.');
        string digits = point < 0 ? magnitude.ToString() : string.Concat(magnitude[..point], magnitude[(point + 1)..]);
        long decimalPosition = (long)exponent + (point < 0 ? digits.Length : point);
        var significant = digits.AsSpan().TrimStart('0');
        if (significant.IsEmpty)
            return "0";
        decimalPosition -= digits.Length - significant.Length;
        string coefficient = significant.TrimEnd('0').ToString();
        string sign = raw[0] == '-' ? "-" : "";

        if (decimalPosition is <= -6 or > 21)
        {
            if (decimalPosition - 1 is < int.MinValue or > int.MaxValue)
                throw new JsonException("Normalized exponent outside the supported range.");
            string mantissa = coefficient.Length == 1 ? coefficient : coefficient.Insert(1, ".");
            return sign + mantissa + "e" + (decimalPosition - 1).ToString(CultureInfo.InvariantCulture);
        }
        int position = (int)decimalPosition;
        if (position <= 0)
            return sign + "0." + new string('0', -position) + coefficient;
        return sign + (position >= coefficient.Length ? coefficient.PadRight(position, '0') : coefficient.Insert(position, "."));
    }
}
