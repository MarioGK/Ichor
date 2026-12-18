// Ported from CodeAlta (089bd434, BSD-2-Clause), Copyright (c) Alexandre Mutel.

using System.Text;

namespace Noe.Upstream.Extract;

/// <summary>Lightweight command result contract for flat JSONL live-tool transcripts.</summary>
public sealed record LiveToolCommandResult
{
    /// <summary>Gets the process-style exit code.</summary>
    public required int ExitCode { get; init; }

    /// <summary>Gets captured stdout or the flattened JSONL transcript.</summary>
    public required string Stdout { get; init; }

    /// <summary>Gets captured stderr.</summary>
    public required string Stderr { get; init; }

    /// <summary>Gets the model-visible output text.</summary>
    public string Transcript => Stdout;

    /// <summary>Gets whether this result is help text rather than JSONL.</summary>
    public bool IsHelp { get; init; }

    /// <summary>Gets whether output was truncated by record or byte limits.</summary>
    public bool Truncated { get; init; }

    /// <summary>Gets the correlation identifier shared across header and diagnostic records.</summary>
    public required string CorrelationId { get; init; }

    /// <summary>Gets the command duration.</summary>
    public required TimeSpan Duration { get; init; }

    /// <summary>Gets the maximum number of output records to emit, when set.</summary>
    public int? MaxOutputRecords { get; init; }

    /// <summary>Gets the maximum UTF-8 byte count of the full flattened transcript, when set.</summary>
    public int? MaxOutputBytes { get; init; }

    /// <summary>Gets an optional short error summary.</summary>
    public string? Error { get; init; }
}

/// <summary>Flattens captured stdout/stderr JSONL records into a bounded live-tool transcript.</summary>
public static class LiveToolTranscriptFormatter
{
    /// <summary>
    /// Returns help results unchanged, or flattens stdout and stderr records under a single
    /// <c>alta.result</c> header while enforcing <see cref="LiveToolCommandResult.MaxOutputRecords"/>
    /// and <see cref="LiveToolCommandResult.MaxOutputBytes"/> (measured in UTF-8 bytes including the header).
    /// </summary>
    public static LiveToolCommandResult FlattenForLiveTool(
        LiveToolCommandResult commandResult,
        string resultType = "alta.result")
    {
        ArgumentNullException.ThrowIfNull(commandResult);
        if (commandResult.IsHelp)
        {
            return commandResult;
        }

        var stdoutRecords = SplitRecords(commandResult.Stdout);
        var stderrRecords = SplitRecords(commandResult.Stderr);
        var truncated = commandResult.Truncated;
        var maxRecords = commandResult.MaxOutputRecords;
        var maxBytes = commandResult.MaxOutputBytes;
        var emittedRecords = new List<string>(stdoutRecords.Count + stderrRecords.Count);
        emittedRecords.AddRange(stdoutRecords);
        emittedRecords.AddRange(stderrRecords);

        if (maxRecords is > 0 && emittedRecords.Count > maxRecords.Value)
        {
            emittedRecords = [.. emittedRecords.Take(maxRecords.Value)];
            truncated = true;
        }

        var includedRecords = new List<string>(emittedRecords.Count);
        foreach (var record in emittedRecords)
        {
            if (maxBytes is > 0)
            {
                var mayTruncateAfterThisRecord = truncated || includedRecords.Count + 1 < emittedRecords.Count;
                var projectedBytes = GetTranscriptByteCount(
                    commandResult,
                    includedRecords,
                    record,
                    mayTruncateAfterThisRecord,
                    resultType);
                if (projectedBytes > maxBytes.Value)
                {
                    truncated = true;
                    break;
                }
            }

            includedRecords.Add(record);
        }

        var normalCount = 0;
        var diagnosticCount = 0;
        foreach (var record in includedRecords)
        {
            CountRecord(record, ref normalCount, ref diagnosticCount);
        }

        var header = LiveToolJsonlWriter.FormatResultHeader(
            commandResult.CorrelationId,
            commandResult.ExitCode,
            truncated,
            normalCount,
            diagnosticCount,
            commandResult.Duration,
            resultType);
        var builder = new StringBuilder(header.Length + commandResult.Stdout.Length + commandResult.Stderr.Length + 8);
        builder.Append(header).Append('\n');
        foreach (var record in includedRecords)
        {
            builder.Append(record).Append('\n');
        }

        return commandResult with
        {
            Stdout = builder.ToString(),
            Stderr = string.Empty,
            Truncated = truncated,
        };
    }

    private static IReadOnlyList<string> SplitRecords(string text)
        => string.IsNullOrEmpty(text)
            ? []
            : text.Split(['\r', '\n'], StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries);

    private static int GetTranscriptByteCount(
        LiveToolCommandResult commandResult,
        IReadOnlyList<string> includedRecords,
        string candidateRecord,
        bool truncated,
        string resultType)
    {
        var normalCount = 0;
        var diagnosticCount = 0;
        foreach (var record in includedRecords)
        {
            CountRecord(record, ref normalCount, ref diagnosticCount);
        }

        CountRecord(candidateRecord, ref normalCount, ref diagnosticCount);
        var header = LiveToolJsonlWriter.FormatResultHeader(
            commandResult.CorrelationId,
            commandResult.ExitCode,
            truncated,
            normalCount,
            diagnosticCount,
            commandResult.Duration,
            resultType);
        var count = Encoding.UTF8.GetByteCount(header) + 1;
        foreach (var record in includedRecords)
        {
            count += Encoding.UTF8.GetByteCount(record) + 1;
        }

        return count + Encoding.UTF8.GetByteCount(candidateRecord) + 1;
    }

    private static void CountRecord(string record, ref int normalCount, ref int diagnosticCount)
    {
        if (record.Contains("\"type\":\"alta.error\"", StringComparison.Ordinal)
            || record.Contains("\"type\":\"alta.warning\"", StringComparison.Ordinal))
        {
            diagnosticCount++;
            return;
        }

        normalCount++;
    }
}
