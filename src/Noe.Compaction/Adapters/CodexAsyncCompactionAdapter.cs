using System.Buffers;
using System.Text.Json;
using Noe.Compaction.Background;
using Noe.Contracts.Providers;
using Noe.Primitives;

namespace Noe.Compaction.Adapters;

public enum CodexAsyncCompactionSchema { Unknown, LegacyBoolean, TableThreshold }
public enum CodexCompactionStatus { UnsupportedSchema, InvalidThreshold, Configured, InProgress, Adopted, Ignored, Failed }

/// <summary>Only whole percentages are representable in the T03 table. Token budgets are local trigger policy.</summary>
public sealed record CodexCompactionThresholds(decimal TriggerRatio = 0.85m, long? TriggerTokens = null,
    long? RetainTokens = null);

public sealed record CodexCompactionConfiguration(CodexCompactionStatus Status, JsonElement? Config);

/// <summary>E06 binds the contextCompaction item to the original session and cursor, including on resume.</summary>
public sealed record CodexCompactionNotification(ProviderSession Session, string ItemId, long SourceCursor,
    long Cursor, CodexCompactionStatus Status, long? TokensAfter = null, Sha256Digest? NativePointerDigest = null);

public interface ICodexAsyncCompactionClient
{
    /// <summary>
    /// Return Unknown for unsupported versions or an inconclusive config/read. T03's table
    /// requires an unset model_auto_compact_token_limit.
    /// </summary>
    ValueTask<CodexAsyncCompactionSchema> ProbeSchemaAsync(ProviderGeneration generation, CancellationToken ct);

    /// <summary>Subscribe before triggering. Yield correlated status changes through item/completed or failure.</summary>
    IAsyncEnumerable<CodexCompactionNotification> TriggerAsync(CompactionContext source, JsonElement config,
        CodexCompactionThresholds thresholds, CancellationToken ct);
}

/// <summary>
/// The owner-side source shared with K01. Atomically compare the full context, record the native
/// item receipt once per session and publish the new cursor. Native compactions never create forks.
/// </summary>
public interface ICodexCompactionSessionSource : ICompactionSessionSource
{
    ValueTask<bool> TryRecordAdoptionAsync(CompactionContext expected, CompactionContext updated,
        string itemId, CancellationToken ct);
}

public sealed class CodexAsyncCompactionAdapter(ICodexAsyncCompactionClient? client = null,
    ICompactionSessionSource? sessions = null, CompactionFlightGate? flights = null)
{
    private readonly CompactionFlightGate _flights = flights ?? new();

    /// <summary>Config object for both thread/start and thread/resume. Never infer support from the version alone.</summary>
    public async ValueTask<CodexCompactionConfiguration> ConfigureAsync(ProviderGeneration generation,
        CodexCompactionThresholds? thresholds = null, CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        if (client == null || generation.Parity != HarnessParity.Codex || !generation.IsAtLeast("0.162.0"))
            return new(CodexCompactionStatus.UnsupportedSchema, null);

        var schema = await client.ProbeSchemaAsync(generation, ct);
        if (schema is not (CodexAsyncCompactionSchema.LegacyBoolean or CodexAsyncCompactionSchema.TableThreshold) ||
            schema == CodexAsyncCompactionSchema.TableThreshold && !generation.IsAtLeast("0.163.5"))
            return new(CodexCompactionStatus.UnsupportedSchema, null);

        thresholds ??= new();
        if (thresholds.TriggerRatio is <= 0 or >= 1 || thresholds.TriggerRatio * 100 % 1 != 0 ||
            thresholds.TriggerTokens is <= 0 || thresholds.RetainTokens is < 0 ||
            thresholds.RetainTokens != null && (thresholds.TriggerTokens == null ||
                thresholds.RetainTokens >= thresholds.TriggerTokens))
            return new(CodexCompactionStatus.InvalidThreshold, null);

        var buffer = new ArrayBufferWriter<byte>();
        using (var writer = new Utf8JsonWriter(buffer))
        {
            writer.WriteStartObject();
            const string feature = "features.async_compaction";
            if (schema == CodexAsyncCompactionSchema.LegacyBoolean)
                writer.WriteBoolean(feature, true);
            else
            {
                writer.WriteStartObject(feature);
                writer.WriteBoolean("enabled", true);
                writer.WriteNumber("model_async_compact_threshold_percent", (int)(thresholds.TriggerRatio * 100));
                writer.WriteEndObject();
            }
            writer.WriteBoolean("suppress_unstable_features_warning", true);
            writer.WriteEndObject();
        }
        using var document = JsonDocument.Parse(buffer.WrittenMemory);
        return new(CodexCompactionStatus.Configured, document.RootElement.Clone());
    }

    public async ValueTask<CodexCompactionStatus> TriggerAsync(ProviderSession session,
        CodexCompactionThresholds? thresholds = null, CancellationToken ct = default)
    {
        thresholds ??= new();
        var configuration = await ConfigureAsync(session.Generation, thresholds, ct);
        if (configuration.Config is not { } config) return configuration.Status;
        if (sessions is not ICodexCompactionSessionSource owner) return CodexCompactionStatus.Failed;
        using var flight = _flights.TryEnter(session);
        if (flight == null) return CodexCompactionStatus.InProgress;
        var source = await owner.GetCurrentAsync(session.ThreadId, ct);
        if (source?.Session != session || thresholds.TriggerTokens is { } trigger &&
            (source.UsedContextTokens == null || source.UsedContextTokens < trigger))
            return CodexCompactionStatus.Ignored;

        await foreach (var item in client!.TriggerAsync(source, config, thresholds, ct).WithCancellation(ct))
        {
            if (!Matches(source, item)) continue;
            if (item.Status == CodexCompactionStatus.Failed) return item.Status;
            if (await ReconcileAsync(source, item, ct)) return CodexCompactionStatus.Adopted;
        }
        return CodexCompactionStatus.Ignored;
    }

    /// <summary>Also accepts unsolicited native completions correlated with their original source.</summary>
    public async ValueTask<bool> ReconcileAsync(CompactionContext source, CodexCompactionNotification item,
        CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        if (sessions is not ICodexCompactionSessionSource owner || !Matches(source, item) ||
            item.Status != CodexCompactionStatus.Adopted || item.Cursor <= source.Cursor || item.TokensAfter < 0 ||
            await owner.GetCurrentAsync(source.Session.ThreadId, ct) != source)
            return false;

        return await owner.TryRecordAdoptionAsync(source, source with
        {
            Cursor = item.Cursor, UsedContextTokens = item.TokensAfter, NativePointerDigest = item.NativePointerDigest
        }, item.ItemId, ct);
    }

    private static bool Matches(CompactionContext source, CodexCompactionNotification item) =>
        source.Session.Generation.Parity == HarnessParity.Codex && item.Session == source.Session &&
        source.Cursor >= 0 && item.SourceCursor == source.Cursor && !string.IsNullOrWhiteSpace(item.ItemId);
}
