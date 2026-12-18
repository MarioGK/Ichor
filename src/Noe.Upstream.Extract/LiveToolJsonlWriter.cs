// Ported from CodeAlta (089bd434, BSD-2-Clause), Copyright (c) Alexandre Mutel.

using System.Text;
using System.Text.Encodings.Web;
using System.Text.Json;
using System.Text.Json.Serialization;

namespace Noe.Upstream.Extract;

/// <summary>Writes compact JSONL result and diagnostic records for live-tool command surfaces.</summary>
public static class LiveToolJsonlWriter
{
    private static readonly JsonWriterOptions WriterOptions = new()
    {
        Indented = false,
        Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping,
    };

    private static readonly JsonSerializerOptions SerializerOptions = new(JsonSerializerDefaults.Web)
    {
        DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull,
        Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping,
    };

    /// <summary>Writes a JSON object dictionary followed by a newline.</summary>
    public static void WriteRecord(TextWriter writer, IReadOnlyDictionary<string, object?> properties)
    {
        ArgumentNullException.ThrowIfNull(writer);
        ArgumentNullException.ThrowIfNull(properties);
        writer.Write(JsonSerializer.Serialize(properties, SerializerOptions));
        writer.WriteLine();
    }

    /// <summary>Writes a JSON-serializable record followed by a newline.</summary>
    public static void WriteRecord(TextWriter writer, object record)
    {
        ArgumentNullException.ThrowIfNull(writer);
        ArgumentNullException.ThrowIfNull(record);
        writer.Write(Serialize(record));
        writer.WriteLine();
    }

    /// <summary>Serializes a JSONL record object with compact web JSON options.</summary>
    public static string Serialize(object record)
    {
        ArgumentNullException.ThrowIfNull(record);
        return JsonSerializer.Serialize(record, SerializerOptions);
    }

    /// <summary>Creates a standard <c>alta.result</c>-compatible header record dictionary.</summary>
    public static Dictionary<string, object?> CreateResultRecord(
        string correlationId,
        int exitCode,
        bool truncated,
        int recordCount,
        int diagnosticCount,
        TimeSpan? duration = null,
        string recordType = "alta.result")
        => new(StringComparer.Ordinal)
        {
            ["type"] = recordType,
            ["version"] = 1,
            ["exitCode"] = exitCode,
            ["correlationId"] = correlationId,
            ["truncated"] = truncated,
            ["recordCount"] = recordCount,
            ["diagnosticCount"] = diagnosticCount,
            ["durationMs"] = duration is { } value ? Math.Max(0d, value.TotalMilliseconds) : null,
        };

    /// <summary>Formats a compact JSONL result header string without reflection.</summary>
    public static string FormatResultHeader(
        string correlationId,
        int exitCode,
        bool truncated,
        int recordCount,
        int diagnosticCount,
        TimeSpan duration,
        string recordType = "alta.result")
    {
        using var stream = new MemoryStream(160);
        using (var writer = new Utf8JsonWriter(stream, WriterOptions))
        {
            writer.WriteStartObject();
            writer.WriteString("type", recordType);
            writer.WriteNumber("version", 1);
            writer.WriteNumber("exitCode", exitCode);
            writer.WriteString("correlationId", correlationId);
            writer.WriteBoolean("truncated", truncated);
            writer.WriteNumber("recordCount", recordCount);
            writer.WriteNumber("diagnosticCount", diagnosticCount);
            writer.WriteNumber("durationMs", Math.Max(0d, duration.TotalMilliseconds));
            writer.WriteEndObject();
        }

        return Encoding.UTF8.GetString(stream.GetBuffer(), 0, (int)stream.Length);
    }

    /// <summary>Writes a compact error diagnostic JSONL record without reflection.</summary>
    public static void WriteError(
        TextWriter writer,
        string correlationId,
        string code,
        int exitCode,
        string message,
        string? commandPath = null,
        string? usageHint = null,
        IReadOnlyList<string>? suggestions = null,
        string recordType = "alta.error")
    {
        ArgumentNullException.ThrowIfNull(writer);
        using var stream = new MemoryStream(256);
        using (var json = new Utf8JsonWriter(stream, WriterOptions))
        {
            json.WriteStartObject();
            json.WriteString("type", recordType);
            json.WriteNumber("version", 1);
            json.WriteString("correlationId", correlationId);
            json.WriteString("code", code);
            json.WriteNumber("exitCode", exitCode);
            if (commandPath is not null) json.WriteString("commandPath", commandPath);
            json.WriteString("message", message);
            if (usageHint is not null) json.WriteString("usageHint", usageHint);
            if (suggestions is { Count: > 0 })
            {
                json.WriteStartArray("suggestions");
                foreach (var suggestion in suggestions)
                {
                    json.WriteStringValue(suggestion);
                }

                json.WriteEndArray();
            }

            json.WriteEndObject();
        }

        writer.Write(Encoding.UTF8.GetString(stream.GetBuffer(), 0, (int)stream.Length));
        writer.WriteLine();
    }

    /// <summary>Writes a compact warning diagnostic JSONL record without reflection.</summary>
    public static void WriteWarning(
        TextWriter writer,
        string correlationId,
        string code,
        string message,
        string? commandPath = null,
        string recordType = "alta.warning")
    {
        ArgumentNullException.ThrowIfNull(writer);
        using var stream = new MemoryStream(192);
        using (var json = new Utf8JsonWriter(stream, WriterOptions))
        {
            json.WriteStartObject();
            json.WriteString("type", recordType);
            json.WriteNumber("version", 1);
            json.WriteString("correlationId", correlationId);
            json.WriteString("code", code);
            if (commandPath is not null) json.WriteString("commandPath", commandPath);
            json.WriteString("message", message);
            json.WriteEndObject();
        }

        writer.Write(Encoding.UTF8.GetString(stream.GetBuffer(), 0, (int)stream.Length));
        writer.WriteLine();
    }
}
