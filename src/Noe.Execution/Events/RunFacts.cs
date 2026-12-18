using System.Buffers;
using System.Globalization;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Logging.Abstractions;
using Noe.Contracts.Agents;
using Noe.Contracts.Providers;
using Noe.Primitives;

namespace Noe.Execution.Events;

/// <summary>
/// One <c>run_facts</c> row (class R-APPEND, one per attempt). It holds structured identifiers, model/profile ids, counters,
/// cost and latency only: never prompts, message or tool text, file paths or contents, user identities, secret values or
/// raw error messages and stack traces.
/// </summary>
public sealed record RunFactRecord(
    RunFact Fact,
    ThreadId? ThreadId = null,
    ProjectId? ProjectId = null,
    string? ProfileId = null,
    int? ProfileVersion = null,
    SpecialistRole? Specialist = null,
    FaultKind? Fault = null,
    ProviderFailureKind? FailureKind = null);

/// <summary>Filter for run fact queries. Bounds are inclusive-exclusive on <see cref="RunFact.RecordedAt"/>.</summary>
public sealed record RunFactQuery(
    DateTimeOffset? From = null,
    DateTimeOffset? To = null,
    ProviderKind? ProviderKind = null,
    string? ModelId = null,
    ProjectId? ProjectId = null,
    ThreadId? ThreadId = null)
{
    public static RunFactQuery All { get; } = new();

    public bool Matches(RunFactRecord record)
    {
        var fact = record.Fact;
        return (From is null || fact.RecordedAt >= From)
            && (To is null || fact.RecordedAt < To)
            && (ProviderKind is null || fact.ProviderKind == ProviderKind)
            && (ModelId is null || string.Equals(fact.ModelId, ModelId, StringComparison.Ordinal))
            && (ProjectId is null || record.ProjectId == ProjectId)
            && (ThreadId is null || record.ThreadId == ThreadId);
    }
}

/// <summary>Append-only run fact store. The default is <see cref="InMemoryRunFactStore"/>.</summary>
public interface IRunFactStore
{
    /// <summary>Appends a fact; idempotent per attempt (returns <see langword="false"/> for a duplicate attempt).</summary>
    ValueTask<bool> AppendAsync(RunFactRecord record, CancellationToken ct);

    ValueTask<IReadOnlyList<RunFactRecord>> QueryAsync(RunFactQuery query, CancellationToken ct);
}

/// <summary>Thread-safe in-memory <see cref="IRunFactStore"/>.</summary>
public sealed class InMemoryRunFactStore : IRunFactStore
{
    private readonly Lock _gate = new();
    private readonly List<RunFactRecord> _records = [];
    private readonly HashSet<RunAttemptId> _attempts = [];

    public int Count
    {
        get
        {
            lock (_gate)
                return _records.Count;
        }
    }

    public ValueTask<bool> AppendAsync(RunFactRecord record, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(record);
        ct.ThrowIfCancellationRequested();
        RunFactSanitizer.AssertPiiFree(record);
        lock (_gate)
        {
            if (!_attempts.Add(record.Fact.AttemptId))
                return ValueTask.FromResult(false);
            _records.Add(record);
            return ValueTask.FromResult(true);
        }
    }

    public ValueTask<IReadOnlyList<RunFactRecord>> QueryAsync(RunFactQuery query, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(query);
        ct.ThrowIfCancellationRequested();
        lock (_gate)
        {
            IReadOnlyList<RunFactRecord> result = [.. _records.Where(query.Matches)];
            return ValueTask.FromResult(result);
        }
    }
}

/// <summary>Raised when a run fact would persist free text that is not a structured identifier.</summary>
public sealed class RunFactPiiViolationException(string field) : InvalidOperationException(
    $"Run fact field '{field}' is not a structured identifier; run_facts must stay PII-free.")
{
    public string Field { get; } = field;
}

/// <summary>
/// Sanitizer and validator for <see cref="RunFactRecord"/>. Identifier-like fields (model id, generation version, profile id)
/// must be short tokens of <c>[A-Za-z0-9._:/+@-]</c> that do not look like an e-mail address or a credential; anything
/// else is stripped to <c>unknown</c>. Counters are clamped to be non-negative.
/// </summary>
public static class RunFactSanitizer
{
    public const string Stripped = "unknown";
    public const int MaxTokenLength = 128;

    private static readonly SearchValues<char> AllowedTokenChars =
        SearchValues.Create("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789._:/+@-");

    private static readonly string[] CredentialPrefixes =
        ["sk-", "sk_", "pk_", "rk_", "ghp_", "gho_", "ghu_", "ghs_", "ghr_", "github_pat_", "glpat-", "xox", "akia", "aiza", "ya29.", "eyj"];

    /// <summary>True when <paramref name="value"/> is a safe structured identifier token.</summary>
    public static bool IsSafeToken(string? value)
    {
        if (string.IsNullOrEmpty(value) || value.Length > MaxTokenLength)
            return false;
        var span = value.AsSpan();
        if (span.ContainsAnyExcept(AllowedTokenChars))
            return false;
        if (LooksLikeEmail(span))
            return false;
        foreach (string prefix in CredentialPrefixes)
        {
            if (span.StartsWith(prefix, StringComparison.OrdinalIgnoreCase))
                return false;
        }
        return true;
    }

    public static string SanitizeToken(string? value) => IsSafeToken(value) ? value! : Stripped;

    /// <summary>Returns a sanitized copy and the names of the fields that were stripped or clamped.</summary>
    public static RunFactRecord Sanitize(RunFactRecord record, out IReadOnlyList<string> strippedFields)
    {
        ArgumentNullException.ThrowIfNull(record);
        var stripped = new List<string>();
        var fact = record.Fact;

        string modelId = Token(fact.ModelId, nameof(RunFact.ModelId), stripped);
        string version = Token(fact.GenerationVersion, nameof(RunFact.GenerationVersion), stripped);
        string? profileId = record.ProfileId is null ? null : Token(record.ProfileId, nameof(RunFactRecord.ProfileId), stripped);
        int? profileVersion = record.ProfileVersion is < 0 ? Clamped(nameof(RunFactRecord.ProfileVersion), stripped, 0) : record.ProfileVersion;

        var usage = fact.Usage;
        var safeUsage = new TokenUsage(
            NonNegative(usage.Input, "Usage.Input", stripped),
            NonNegative(usage.Output, "Usage.Output", stripped),
            NonNegative(usage.CacheRead, "Usage.CacheRead", stripped),
            NonNegative(usage.CacheWrite, "Usage.CacheWrite", stripped),
            NonNegative(usage.Reasoning, "Usage.Reasoning", stripped),
            usage.CostUsd < 0 ? Clamped("Usage.CostUsd", stripped, 0m) : usage.CostUsd);

        var safeFact = fact with
        {
            ModelId = modelId,
            GenerationVersion = version,
            Usage = safeUsage,
            DurationMs = NonNegative(fact.DurationMs, nameof(RunFact.DurationMs), stripped),
            ToolCallCount = (int)NonNegative(fact.ToolCallCount, nameof(RunFact.ToolCallCount), stripped),
            CompactionCount = (int)NonNegative(fact.CompactionCount, nameof(RunFact.CompactionCount), stripped),
        };

        strippedFields = stripped;
        return record with { Fact = safeFact, ProfileId = profileId, ProfileVersion = profileVersion };
    }

    /// <summary>Throws <see cref="RunFactPiiViolationException"/> unless every free-form field is a safe token.</summary>
    public static void AssertPiiFree(RunFactRecord record)
    {
        ArgumentNullException.ThrowIfNull(record);
        if (!IsSafeToken(record.Fact.ModelId))
            throw new RunFactPiiViolationException(nameof(RunFact.ModelId));
        if (!IsSafeToken(record.Fact.GenerationVersion))
            throw new RunFactPiiViolationException(nameof(RunFact.GenerationVersion));
        if (record.ProfileId is not null && !IsSafeToken(record.ProfileId))
            throw new RunFactPiiViolationException(nameof(RunFactRecord.ProfileId));
    }

    private static bool LooksLikeEmail(ReadOnlySpan<char> span)
    {
        int at = span.IndexOf('@');
        if (at <= 0 || at >= span.Length - 1)
            return false;
        var domain = span[(at + 1)..];
        int dot = domain.LastIndexOf('.');
        if (dot <= 0 || dot >= domain.Length - 2)
            return false;
        foreach (char c in domain[(dot + 1)..])
        {
            if (!char.IsAsciiLetter(c))
                return false;
        }
        return true;
    }

    private static string Token(string? value, string field, List<string> stripped)
    {
        if (IsSafeToken(value))
            return value!;
        stripped.Add(field);
        return Stripped;
    }

    private static long NonNegative(long value, string field, List<string> stripped)
    {
        if (value >= 0)
            return value;
        stripped.Add(field);
        return 0;
    }

    private static T Clamped<T>(string field, List<string> stripped, T value)
    {
        stripped.Add(field);
        return value;
    }
}

/// <summary>Records sanitized, PII-free <see cref="RunFactRecord"/>s.</summary>
public sealed class RunFactRecorder
{
    private readonly IRunFactStore _store;
    private readonly ILogger _logger;
    private long _recorded;
    private long _strippedFields;

    public RunFactRecorder(IRunFactStore store, ILogger<RunFactRecorder>? logger = null)
    {
        _store = store ?? throw new ArgumentNullException(nameof(store));
        _logger = (ILogger?)logger ?? NullLogger.Instance;
    }

    public IRunFactStore Store => _store;
    public long Recorded => Interlocked.Read(ref _recorded);
    public long StrippedFields => Interlocked.Read(ref _strippedFields);

    public ValueTask<bool> RecordAsync(RunFact fact, CancellationToken ct) => RecordAsync(new RunFactRecord(fact), ct);

    public async ValueTask<bool> RecordAsync(RunFactRecord record, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(record);
        var safe = RunFactSanitizer.Sanitize(record, out var stripped);
        if (stripped.Count > 0)
        {
            Interlocked.Add(ref _strippedFields, stripped.Count);
            // Field names only: the stripped values themselves are never logged.
            _logger.LogWarning("Run fact {AttemptId} had non-identifier metadata stripped from {Fields}.",
                safe.Fact.AttemptId.Value, string.Join(',', stripped));
        }

        RunFactSanitizer.AssertPiiFree(safe);
        bool appended = await _store.AppendAsync(safe, ct).ConfigureAwait(false);
        if (appended)
            Interlocked.Increment(ref _recorded);
        return appended;
    }
}

/// <summary>Totals over a set of run facts. Cache-hit ratio is <c>cacheRead / (input + cacheRead + cacheWrite)</c>.</summary>
public sealed record RunFactTotals(
    long Runs,
    long Completed,
    long Failed,
    long Interrupted,
    long Cancelled,
    long InputTokens,
    long OutputTokens,
    long CacheReadTokens,
    long CacheWriteTokens,
    long ReasoningTokens,
    decimal CostUsd,
    long TotalDurationMs,
    long P50DurationMs,
    long P95DurationMs,
    long ToolCalls,
    long Compactions)
{
    public long PromptTokens => InputTokens + CacheReadTokens + CacheWriteTokens;
    public double CacheHitRatio => PromptTokens == 0 ? 0 : (double)CacheReadTokens / PromptTokens;
    public double AverageDurationMs => Runs == 0 ? 0 : (double)TotalDurationMs / Runs;
    public double SuccessRatio => Runs == 0 ? 0 : (double)Completed / Runs;
}

public sealed record RunFactDailyRollup(DateOnly Day, RunFactTotals Totals);

public enum RunFactDimension { Model, Profile, Specialist, ProviderKind, Parity, Tier, Project, Thread }

public sealed record RunFactBreakdownRow(RunFactDimension Dimension, string Key, RunFactTotals Totals);

/// <summary>Aggregation helpers for Analytics (U14): daily rollups and per-dimension breakdowns.</summary>
public static class RunFactAggregations
{
    public static RunFactTotals Totals(IEnumerable<RunFactRecord> records)
    {
        ArgumentNullException.ThrowIfNull(records);
        long runs = 0, completed = 0, failed = 0, interrupted = 0, cancelled = 0;
        long input = 0, output = 0, cacheRead = 0, cacheWrite = 0, reasoning = 0, duration = 0, tools = 0, compactions = 0;
        decimal cost = 0;
        var durations = new List<long>();
        foreach (var record in records)
        {
            var fact = record.Fact;
            runs++;
            switch (fact.Status)
            {
                case RunStatus.Completed: completed++; break;
                case RunStatus.Failed: failed++; break;
                case RunStatus.Interrupted: interrupted++; break;
                case RunStatus.Cancelled: cancelled++; break;
            }
            input += fact.Usage.Input;
            output += fact.Usage.Output;
            cacheRead += fact.Usage.CacheRead;
            cacheWrite += fact.Usage.CacheWrite;
            reasoning += fact.Usage.Reasoning;
            cost += fact.Usage.CostUsd;
            duration += fact.DurationMs;
            tools += fact.ToolCallCount;
            compactions += fact.CompactionCount;
            durations.Add(fact.DurationMs);
        }

        durations.Sort();
        return new RunFactTotals(runs, completed, failed, interrupted, cancelled, input, output, cacheRead, cacheWrite, reasoning, cost,
            duration, Percentile(durations, 0.50), Percentile(durations, 0.95), tools, compactions);
    }

    /// <summary>Daily rollups by the calendar day of <see cref="RunFact.RecordedAt"/> in <paramref name="timeZone"/> (UTC by default).</summary>
    public static IReadOnlyList<RunFactDailyRollup> DailyRollups(IEnumerable<RunFactRecord> records, TimeZoneInfo? timeZone = null)
    {
        ArgumentNullException.ThrowIfNull(records);
        var zone = timeZone ?? TimeZoneInfo.Utc;
        return
        [
            .. records
                .GroupBy(r => DateOnly.FromDateTime(TimeZoneInfo.ConvertTime(r.Fact.RecordedAt, zone).DateTime))
                .OrderBy(static g => g.Key)
                .Select(static g => new RunFactDailyRollup(g.Key, Totals(g))),
        ];
    }

    /// <summary>Breakdown by one dimension, ordered by descending cost then key.</summary>
    public static IReadOnlyList<RunFactBreakdownRow> Breakdown(IEnumerable<RunFactRecord> records, RunFactDimension dimension)
    {
        ArgumentNullException.ThrowIfNull(records);
        return
        [
            .. records
                .GroupBy(r => KeyOf(r, dimension), StringComparer.Ordinal)
                .Select(g => new RunFactBreakdownRow(dimension, g.Key, Totals(g)))
                .OrderByDescending(static row => row.Totals.CostUsd)
                .ThenBy(static row => row.Key, StringComparer.Ordinal),
        ];
    }

    public static string KeyOf(RunFactRecord record, RunFactDimension dimension) => dimension switch
    {
        RunFactDimension.Model => record.Fact.ModelId,
        RunFactDimension.Profile => record.ProfileId is null
            ? "none"
            : record.ProfileVersion is { } version
                ? string.Create(CultureInfo.InvariantCulture, $"{record.ProfileId}@v{version}")
                : record.ProfileId,
        RunFactDimension.Specialist => record.Specialist?.ToString() ?? "none",
        RunFactDimension.ProviderKind => record.Fact.ProviderKind.ToString(),
        RunFactDimension.Parity => record.Fact.Parity.ToString(),
        RunFactDimension.Tier => record.Fact.Tier.ToString(),
        RunFactDimension.Project => record.ProjectId?.Value ?? "none",
        RunFactDimension.Thread => record.ThreadId?.Value ?? "none",
        _ => throw new ArgumentOutOfRangeException(nameof(dimension), dimension, null),
    };

    private static long Percentile(List<long> sorted, double percentile)
    {
        if (sorted.Count == 0)
            return 0;
        int rank = (int)Math.Ceiling(percentile * sorted.Count) - 1;
        return sorted[Math.Clamp(rank, 0, sorted.Count - 1)];
    }
}
