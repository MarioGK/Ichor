using System.Text.Json;

namespace Noe.LoadTests;

/// <summary>
/// Opt-in, environment-gated JSON snapshot writer for load-test scenarios.
/// Enabled only when <c>NOE_LOADTEST_SNAPSHOT_DIR</c> is set to a non-empty directory path;
/// when unset, <see cref="TryWrite"/> returns immediately with zero I/O (note callers still create the
/// factory delegate after their measurement timers stop). When enabled, write/move errors propagate so
/// requested snapshots are not silently dropped.
/// </summary>
internal static class LoadTestSnapshotWriter
{
    public const string SnapshotDirEnvVar = "NOE_LOADTEST_SNAPSHOT_DIR";

    private static readonly JsonSerializerOptions SerializerOptions = new()
    {
        WriteIndented = true,
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
    };

    public static void TryWrite(string scenarioId, Func<object> payloadFactory)
    {
        string? dir = Environment.GetEnvironmentVariable(SnapshotDirEnvVar);
        if (string.IsNullOrWhiteSpace(dir))
            return;

        if (string.IsNullOrWhiteSpace(scenarioId)
            || scenarioId is "." or ".."
            || scenarioId.Contains("..", StringComparison.Ordinal)
            || scenarioId.IndexOfAny(['/', '\\']) >= 0
            || scenarioId.IndexOfAny(Path.GetInvalidFileNameChars()) >= 0)
        {
            throw new ArgumentException($"Invalid load-test scenario identifier '{scenarioId}'.", nameof(scenarioId));
        }

        Directory.CreateDirectory(dir);
        string targetPath = Path.Combine(dir, $"{scenarioId}.json");
        string tempPath = Path.Combine(dir, $".{scenarioId}.{Environment.ProcessId}.{Guid.NewGuid():N}.tmp");

        var envelope = new
        {
            SchemaVersion = "1.0.0",
            ScenarioId = scenarioId,
            CapturedAtUtc = DateTimeOffset.UtcNow,
            Runtime = System.Runtime.InteropServices.RuntimeInformation.FrameworkDescription,
            ProcessorCount = Environment.ProcessorCount,
            Metrics = payloadFactory(),
        };

        string json = JsonSerializer.Serialize(envelope, SerializerOptions);
        try
        {
            File.WriteAllText(tempPath, json);
            File.Move(tempPath, targetPath, overwrite: true);
        }
        finally
        {
            if (File.Exists(tempPath))
            {
                try { File.Delete(tempPath); } catch (IOException) { } catch (UnauthorizedAccessException) { }
            }
        }
    }
}
