// Ported from CodeAlta (089bd434, BSD-2-Clause), Copyright (c) Alexandre Mutel.

using System.Diagnostics.CodeAnalysis;
using System.Text.Json;
using System.Text.Json.Serialization;

namespace Noe.Upstream.Extract;

/// <summary>
/// Validation, normalization, and atomic persistence for machine labels (<c>labels.json</c>).
/// </summary>
public static class FleetMachineLabels
{
    /// <summary>The filename of machine labels inside a fleet state directory.</summary>
    public const string FileName = "labels.json";

    /// <summary>Maximum number of labels per machine.</summary>
    public const int MaxLabels = 32;

    /// <summary>Maximum length of a single label.</summary>
    public const int MaxLength = 64;

    /// <summary>
    /// Returns whether <paramref name="label"/> is valid: 1 to <see cref="MaxLength"/> ASCII letters,
    /// digits, <c>-</c>, <c>_</c>, <c>.</c>, or <c>:</c>.
    /// </summary>
    public static bool IsLabel([NotNullWhen(true)] string? label)
        => label is { Length: > 0 and <= MaxLength }
            && label.All(static ch => char.IsAsciiLetterOrDigit(ch) || ch is '-' or '_' or '.' or ':');

    /// <summary>Trims labels, validates each, deduplicates case-insensitively, and preserves input order.</summary>
    /// <exception cref="ArgumentNullException"><paramref name="labels"/> is <see langword="null"/>.</exception>
    /// <exception cref="ArgumentException">A label is invalid or more than <see cref="MaxLabels"/> unique labels are supplied.</exception>
    public static IReadOnlyList<string> Normalize(IEnumerable<string> labels)
    {
        ArgumentNullException.ThrowIfNull(labels);
        var kept = new List<string>();
        foreach (var label in labels)
        {
            var trimmed = label?.Trim();
            if (!IsLabel(trimmed))
            {
                throw new ArgumentException(
                    $"'{label}' is not a valid label: ASCII letters, digits, -, _, . and :, length 1 to {MaxLength}.",
                    nameof(labels));
            }

            if (!kept.Contains(trimmed, StringComparer.OrdinalIgnoreCase))
            {
                kept.Add(trimmed);
            }
        }

        if (kept.Count > MaxLabels)
        {
            throw new ArgumentException($"A machine may have at most {MaxLabels} labels.", nameof(labels));
        }

        return kept;
    }

    /// <summary>Reads machine labels from <c>&lt;fleetRoot&gt;/labels.json</c>, returning empty if missing or unreadable.</summary>
    public static IReadOnlyList<string> Read(string fleetRoot)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(fleetRoot);
        try
        {
            var read = JsonSerializer.Deserialize(
                File.ReadAllBytes(Path.Combine(fleetRoot, FileName)),
                FleetMachineLabelsJson.Default.ListString) ?? [];
            return [.. read
                .Select(static label => label?.Trim())
                .Where(IsLabel)
                .Distinct(StringComparer.OrdinalIgnoreCase)
                .Take(MaxLabels)!];
        }
        catch (Exception exception) when (
            exception is FileNotFoundException or DirectoryNotFoundException or JsonException or IOException or UnauthorizedAccessException)
        {
            return [];
        }
    }

    /// <summary>Normalizes and atomically writes machine labels to <c>&lt;fleetRoot&gt;/labels.json</c>.</summary>
    public static IReadOnlyList<string> Write(string fleetRoot, IEnumerable<string> labels)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(fleetRoot);
        var kept = Normalize(labels);
        FleetAtomicFiles.EnsurePrivateDirectory(fleetRoot);
        var bytes = JsonSerializer.SerializeToUtf8Bytes([.. kept], FleetMachineLabelsJson.Default.ListString);
        FleetAtomicFiles.WriteAtomically(Path.Combine(fleetRoot, FileName), bytes);
        return kept;
    }
}

[JsonSourceGenerationOptions(WriteIndented = true)]
[JsonSerializable(typeof(List<string>))]
internal sealed partial class FleetMachineLabelsJson : JsonSerializerContext;
