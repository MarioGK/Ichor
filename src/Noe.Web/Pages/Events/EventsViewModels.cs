using System.Globalization;
using Noe.Contracts.Events;
using Noe.Contracts.Ui;
using Noe.Primitives;
using Noe.Web.Components.Models;
using Noe.Web.Projections;

namespace Noe.Web.Pages.Events;

public sealed record EventHandlerUiMetadata(
    string? ShortDigest = null,
    IReadOnlyList<string>? SubscribedPatterns = null,
    int? RunsLastDay = null,
    int MaxRunsPerHour = 60,
    int MaxRunsPerDay = 500,
    string? SourcePreview = null,
    bool? TypeChecked = null);

public sealed record DeliveryUiMetadata(
    EventRouting? Routing = null,
    string? SkipReason = null,
    string? CoalesceBucket = null,
    int? CoalesceSecondsRemaining = null,
    int CoalesceMaxDelaySeconds = 120,
    bool IsTerminal = false);

public sealed record DebuggerRunOption(
    HandlerRunId RunId,
    string HandlerName,
    int HandlerVersion,
    string Label,
    bool DryRun,
    EventHandlerRunStatus Status,
    DateTimeOffset StartedAt);

public sealed record DebuggerCallMetadata(
    bool CapabilityGranted = true,
    string? CapabilityName = null,
    long? DurationMs = null,
    string? SanitizedArgsJson = null,
    string? SimulatedResultJson = null,
    string? StoredValidationStatus = null);

public sealed record ReplayDivergenceInfo(
    string ChangedDigestKind,
    string ExpectedDigestPrefix,
    string ActualDigestPrefix,
    string StepKey,
    string? Message = null);

public sealed record WebhookSecretMetadataView(
    string RefName,
    string Algorithm,
    string KeyId,
    int Version,
    string StatusLabel,
    string ReplayWindowLabel,
    string LastRotatedLabel);

public sealed record EventHandlerRowModel(
    HandlerId HandlerId,
    HandlerVersionId VersionId,
    string FileName,
    string DisplayName,
    int Version,
    string ShortDigest,
    EventHandlerSource Source,
    EventHandlerStatus Status,
    bool TypeChecked,
    IReadOnlyList<string> SubscribedPatterns,
    IReadOnlyList<string> Capabilities,
    IReadOnlyList<EventFilter> Filters,
    int RunsLastHour,
    int? RunsLastDay,
    int MaxRunsPerHour,
    int MaxRunsPerDay,
    int ConsecutiveFailures,
    string Description,
    string? SourcePreview);

public static class EventsDisplayHelpers
{
    public static readonly string[] DivergenceKinds = ["script", "input", "policy", "op"];

    public const string DefaultSamplePayloadJson = """
        {
          "type": "pr.opened",
          "source": "github",
          "payload": {
            "repository": "MarioGK/Noe",
            "prNumber": 142,
            "headSha": "c4d8e2f91a0b73e5d6c1f2a4b8e9d0c3f7a1b2e4",
            "baseSha": "9b7a1f3e2c4d8e5f6a7b8c9d0e1f2a3b4c5d6e7f",
            "baseRef": "main",
            "draft": false,
            "private": true
          }
        }
        """;

    public const string DefaultCustomEventPayloadJson = """
        {
          "prNumber": 142,
          "mergeSha": "c4d8e2f",
          "channel": "preview"
        }
        """;

    private const string DefaultPrFlowSource = """
        import { on, emit, bot, specialist, gates, merge } from "@noe/events";

        export const meta = {
          name: "default-pr-flow",
          version: 3,
          capabilities: [
            "gates.run",
            "dispatch:qa",
            "dispatch:review",
            "dispatch:coding",
            "merge.request",
            "bot.postSummary",
            "bot.askUser",
            "emit:custom.release.*",
          ],
        };

        on("pr.created", { filter: { "/payload/draft": false } }, async (ctx) => {
          const { prNumber, headSha, baseSha } = ctx.event.payload;
          await Promise.all([
            gates.run({ prNumber, headSha, baseSha, stepKey: "gates" }),
            specialist.dispatch({ role: "qa", prNumber, headSha, stepKey: "qa" }),
            specialist.dispatch({ role: "review", prNumber, headSha, angles: ["bugs", "security", "tests"], stepKey: "review" }),
          ]);
        });

        on("pr.checks_failed", { routing: "react" }, async (ctx) => {
          const { prNumber, headSha, failedChecks } = ctx.event.payload;
          await specialist.dispatch({ role: "coding", prNumber, reason: "checks_failed", failedChecks, stepKey: `fix-${headSha}` });
        });

        on("proof_of_work.verified", async (ctx) => {
          const { prNumber, headSha, roundKey } = ctx.event.payload;
          await merge.request({ prNumber, expectedHeadSha: headSha, roundKey, method: "squash", stepKey: `merge-${roundKey}` });
        });

        on("pr.merged", { filter: { "/payload/baseRef": "main" } }, async (ctx) => {
          const { prNumber, mergeSha } = ctx.event.payload;
          await emit({ type: "custom.release.candidate", payload: { prNumber, mergeSha }, stepKey: "release-candidate" });
          await bot.postSummary({ text: `Auto-merged PR #${prNumber} (\`${mergeSha.slice(0, 7)}\`).`, stepKey: "summary" });
        });

        on("branch.checks_failed", { filter: { "/payload/branch": "main" } }, async (ctx) => {
          const { headSha } = ctx.event.payload;
          await bot.askUser({
            title: `main CI failed on ${headSha.slice(0, 7)}`,
            options: ["Open revert PR", "Dispatch Coding to hotfix", "Ignore"],
            urgent: true,
            stepKey: `main-red-${headSha}`,
          });
        });
        """;

    private const string CheckFailureTriageSource = """
        import { on, specialist } from "@noe/events";

        export const meta = {
          name: "check-failure-triage",
          version: 2,
          capabilities: ["checks:read", "subagent:spawn"],
        };

        on("pr.checks_failed", { filter: { "/conclusion": "failure" } }, async (ctx) => {
          const { prNumber, headSha, failedChecks } = ctx.event.payload;
          await specialist.dispatch({ role: "coding", prNumber, headSha, failedChecks, stepKey: `triage-${headSha}` });
        });
        """;

    private const string MergeQueueRestackSource = """
        import { on, bot } from "@noe/events";

        export const meta = {
          name: "merge-queue-restack",
          version: 1,
          capabilities: ["pr:retarget", "branch:update"],
        };

        on("pr.merged", { filter: { "/pull_request/merged": true } }, async (ctx) => {
          const { prNumber } = ctx.event.payload;
          await bot.askUser({
            title: `Confirm restack after PR #${prNumber}`,
            options: ["Restack children", "Hold stack"],
            stepKey: `restack-${prNumber}`,
          });
        });
        """;

    public static IReadOnlyList<WebhookSecretMetadataView> DefaultWebhookSecrets { get; } =
    [
        new(
            RefName: "GITHUB_WEBHOOK_SECRET",
            Algorithm: "HMAC-SHA256",
            KeyId: "vk-2026-q4-01",
            Version: 2,
            StatusLabel: "Configured · masked",
            ReplayWindowLabel: "Delivery dedupe ≥ 30d",
            LastRotatedLabel: "21d ago"),
        new(
            RefName: "AGENT37_WEBHOOK_SECRET",
            Algorithm: "Standard Webhooks · HMAC-SHA256",
            KeyId: "vk-2026-q4-01",
            Version: 1,
            StatusLabel: "Configured · masked",
            ReplayWindowLabel: "5m replay window",
            LastRotatedLabel: "44d ago")
    ];

    public static string NormalizeTab(string? tab)
    {
        if (string.IsNullOrWhiteSpace(tab))
        {
            return "handlers";
        }

        return tab.Trim().ToLowerInvariant() switch
        {
            "deliveries" or "bus" or "deliveries-bus" => "deliveries",
            "debugger" or "replay" or "dry-run" or "dryrun" => "debugger",
            "webhooks" or "webhook" => "webhooks",
            _ => "handlers"
        };
    }

    public static string HandlerStatusLabel(EventHandlerStatus status) => status switch
    {
        EventHandlerStatus.Active => "Active",
        EventHandlerStatus.ApprovalRequired => "Inactive · needs approval",
        EventHandlerStatus.AutoDisabled => "Auto-disabled",
        EventHandlerStatus.Disabled => "Disabled",
        EventHandlerStatus.Draft => "Draft",
        EventHandlerStatus.TranspiledNotTypeChecked => "Transpiled (not type-checked)",
        _ => "Draft"
    };

    public static NoeBadgeVariant HandlerStatusVariant(EventHandlerStatus status) => status switch
    {
        EventHandlerStatus.Active => NoeBadgeVariant.Verified,
        EventHandlerStatus.ApprovalRequired => NoeBadgeVariant.NeedsYou,
        EventHandlerStatus.AutoDisabled => NoeBadgeVariant.Failed,
        EventHandlerStatus.Disabled => NoeBadgeVariant.Idle,
        EventHandlerStatus.TranspiledNotTypeChecked => NoeBadgeVariant.Waiting,
        _ => NoeBadgeVariant.Outline
    };

    public static NoeBotStatus HandlerDotStatus(EventHandlerStatus status) => status switch
    {
        EventHandlerStatus.Active => NoeBotStatus.Working,
        EventHandlerStatus.ApprovalRequired or EventHandlerStatus.TranspiledNotTypeChecked => NoeBotStatus.Waiting,
        EventHandlerStatus.AutoDisabled => NoeBotStatus.Failed,
        _ => NoeBotStatus.Idle
    };

    public static string HandlerSourceLabel(EventHandlerSource source) => source switch
    {
        EventHandlerSource.Repository => "Repo · trusted base",
        EventHandlerSource.Drive => "Drive",
        EventHandlerSource.Bot => "Bot-authored",
        _ => "Drive"
    };

    public static NoeBadgeVariant CapabilityVariant(string capability)
    {
        if (string.IsNullOrWhiteSpace(capability))
        {
            return NoeBadgeVariant.Outline;
        }

        if (capability.StartsWith("merge.", StringComparison.OrdinalIgnoreCase) ||
            capability.StartsWith("pr:", StringComparison.OrdinalIgnoreCase) ||
            capability.StartsWith("branch:", StringComparison.OrdinalIgnoreCase))
        {
            return NoeBadgeVariant.Waiting;
        }

        if (capability.StartsWith("gates.", StringComparison.OrdinalIgnoreCase) ||
            capability.StartsWith("pow:", StringComparison.OrdinalIgnoreCase) ||
            capability.StartsWith("checks:", StringComparison.OrdinalIgnoreCase))
        {
            return NoeBadgeVariant.Verified;
        }

        if (capability.StartsWith("dispatch:", StringComparison.OrdinalIgnoreCase) ||
            capability.StartsWith("thread:", StringComparison.OrdinalIgnoreCase) ||
            capability.StartsWith("subagent:", StringComparison.OrdinalIgnoreCase))
        {
            return NoeBadgeVariant.Coding;
        }

        if (capability.StartsWith("bot.", StringComparison.OrdinalIgnoreCase) ||
            capability.StartsWith("needs_you:", StringComparison.OrdinalIgnoreCase))
        {
            return NoeBadgeVariant.Pm;
        }

        if (capability.StartsWith("emit:", StringComparison.OrdinalIgnoreCase))
        {
            return NoeBadgeVariant.Swarm;
        }

        return NoeBadgeVariant.Outline;
    }

    public static string RoutingLabel(EventRouting routing) => routing switch
    {
        EventRouting.React => "React",
        EventRouting.Context => "Context",
        _ => "Ignore"
    };

    public static NoeBadgeVariant RoutingVariant(EventRouting routing) => routing switch
    {
        EventRouting.React => NoeBadgeVariant.Working,
        EventRouting.Context => NoeBadgeVariant.Outline,
        _ => NoeBadgeVariant.Idle
    };

    public static string ValidationBadgeLabel(string? rawStatus)
    {
        if (string.IsNullOrWhiteSpace(rawStatus))
        {
            return "Matched";
        }

        var lower = rawStatus.ToLowerInvariant();
        if (lower.Contains("diverg", StringComparison.Ordinal) ||
            lower.Contains("mismatch", StringComparison.Ordinal))
        {
            return "Diverged";
        }

        if (lower.Contains("suspend", StringComparison.Ordinal) ||
            lower.Contains("wait", StringComparison.Ordinal) ||
            lower.Contains("interrupt", StringComparison.Ordinal))
        {
            return "Suspended";
        }

        if (lower.Contains("new", StringComparison.Ordinal) ||
            lower.Contains("stub", StringComparison.Ordinal) ||
            lower.Contains("dry-run", StringComparison.Ordinal))
        {
            return "New";
        }

        return "Matched";
    }

    public static NoeBadgeVariant ValidationBadgeVariant(string validationLabel) => validationLabel switch
    {
        "Matched" => NoeBadgeVariant.Verified,
        "Diverged" => NoeBadgeVariant.Failed,
        "New" => NoeBadgeVariant.Working,
        "Suspended" => NoeBadgeVariant.Waiting,
        _ => NoeBadgeVariant.Outline
    };

    public static NoeBotStatus ValidationDotStatus(string validationLabel) => validationLabel switch
    {
        "Matched" => NoeBotStatus.Idle,
        "Diverged" => NoeBotStatus.Failed,
        "New" => NoeBotStatus.Working,
        "Suspended" => NoeBotStatus.Waiting,
        _ => NoeBotStatus.Idle
    };

    public static string FormatByteSize(long bytes)
    {
        if (bytes < 0)
        {
            bytes = 0;
        }

        return bytes switch
        {
            >= 1024L * 1024L => $"{(bytes / (1024.0 * 1024.0)).ToString("0.0", CultureInfo.InvariantCulture)} MiB",
            >= 1024L => $"{(bytes / 1024.0).ToString("0.0", CultureInfo.InvariantCulture)} KiB",
            _ => $"{bytes.ToString(CultureInfo.InvariantCulture)} B"
        };
    }

    public static string TruncateHash(string? value, int length = 12)
    {
        if (string.IsNullOrWhiteSpace(value))
        {
            return "—";
        }

        var trimmed = value.Trim();
        return trimmed.Length <= length ? trimmed : trimmed[..length];
    }

    public static string ComputeDeterminismSeed(string? runId)
    {
        var key = string.IsNullOrWhiteSpace(runId) ? "dry-run-default" : runId.Trim();
        return $"0x{Sha256Digest.Compute($"seed:{key}").Value[..8]}";
    }

    public static IReadOnlyList<string> DefaultSubscribedPatterns(string fileName) => fileName.ToLowerInvariant() switch
    {
        "default-pr-flow.ts" => ["pr.created", "pr.checks_failed", "proof_of_work.verified", "pr.merged", "branch.checks_failed"],
        "check-failure-triage.ts" => ["pr.checks_failed", "checks.failed"],
        "merge-queue-restack.ts" => ["pr.merged"],
        _ => ["*"]
    };

    public static string? DefaultSourcePreview(string fileName) => fileName.ToLowerInvariant() switch
    {
        "default-pr-flow.ts" => DefaultPrFlowSource,
        "check-failure-triage.ts" => CheckFailureTriageSource,
        "merge-queue-restack.ts" => MergeQueueRestackSource,
        _ => null
    };

    public static IReadOnlyList<EventHandlerRowModel> BuildHandlerRows(
        EventsPageProjection? projection,
        IReadOnlyList<SeededEventHandlerDetail>? details,
        IReadOnlyDictionary<HandlerId, EventHandlerUiMetadata>? metadata)
    {
        var summaryMap = projection?.Handlers.ToDictionary(static h => h.HandlerId) ?? [];
        var result = new List<EventHandlerRowModel>();
        var seen = new HashSet<HandlerId>();

        if (details is not null)
        {
            foreach (var d in details)
            {
                summaryMap.TryGetValue(d.HandlerId, out var s);
                EventHandlerUiMetadata? meta = null;
                metadata?.TryGetValue(d.HandlerId, out meta);
                var digest = meta?.ShortDigest ?? Sha256Digest.Compute($"{d.VersionId.Value}:{d.FileName}:v{d.Version}").Value[..12];
                result.Add(new EventHandlerRowModel(
                    HandlerId: d.HandlerId,
                    VersionId: d.VersionId,
                    FileName: d.FileName,
                    DisplayName: d.Name,
                    Version: d.Version,
                    ShortDigest: digest,
                    Source: d.Source,
                    Status: d.Status,
                    TypeChecked: meta?.TypeChecked ?? s?.TypeChecked ?? d.Status != EventHandlerStatus.TranspiledNotTypeChecked,
                    SubscribedPatterns: meta?.SubscribedPatterns ?? DefaultSubscribedPatterns(d.FileName),
                    Capabilities: d.Capabilities,
                    Filters: d.Filters,
                    RunsLastHour: s?.RunsLastHour ?? d.RunsLastHour,
                    RunsLastDay: meta?.RunsLastDay,
                    MaxRunsPerHour: meta?.MaxRunsPerHour ?? 60,
                    MaxRunsPerDay: meta?.MaxRunsPerDay ?? 500,
                    ConsecutiveFailures: s?.ConsecutiveFailures ?? d.ConsecutiveFailures,
                    Description: d.Description,
                    SourcePreview: meta?.SourcePreview ?? DefaultSourcePreview(d.FileName)));
                seen.Add(d.HandlerId);
            }
        }

        if (projection is not null)
        {
            foreach (var s in projection.Handlers)
            {
                if (seen.Contains(s.HandlerId))
                {
                    continue;
                }

                EventHandlerUiMetadata? meta = null;
                metadata?.TryGetValue(s.HandlerId, out meta);
                var digest = meta?.ShortDigest ?? Sha256Digest.Compute($"{s.VersionId.Value}:{s.Name}:v{s.Version}").Value[..12];
                result.Add(new EventHandlerRowModel(
                    HandlerId: s.HandlerId,
                    VersionId: s.VersionId,
                    FileName: s.Name,
                    DisplayName: s.Name,
                    Version: s.Version,
                    ShortDigest: digest,
                    Source: s.Source,
                    Status: s.Status,
                    TypeChecked: meta?.TypeChecked ?? s.TypeChecked,
                    SubscribedPatterns: meta?.SubscribedPatterns ?? DefaultSubscribedPatterns(s.Name),
                    Capabilities: [],
                    Filters: [],
                    RunsLastHour: s.RunsLastHour,
                    RunsLastDay: meta?.RunsLastDay,
                    MaxRunsPerHour: meta?.MaxRunsPerHour ?? 60,
                    MaxRunsPerDay: meta?.MaxRunsPerDay ?? 500,
                    ConsecutiveFailures: s.ConsecutiveFailures,
                    Description: "Registered @noe/events handler.",
                    SourcePreview: meta?.SourcePreview ?? DefaultSourcePreview(s.Name)));
            }
        }

        return result;
    }

    public static EventRouting InferRoutingForDelivery(
        SeededWebhookDelivery delivery,
        IReadOnlyList<RecentEventSummary>? recentEvents)
    {
        if (recentEvents is not null)
        {
            var matched = recentEvents.FirstOrDefault(e =>
                string.Equals(e.Source, delivery.Provider, StringComparison.OrdinalIgnoreCase) &&
                (e.EventType.StartsWith(delivery.EventName, StringComparison.OrdinalIgnoreCase) ||
                 delivery.EventName.StartsWith(e.EventType, StringComparison.OrdinalIgnoreCase)));
            if (matched is not null)
            {
                return matched.Routing;
            }
        }

        return delivery.EventName.Contains("sleep", StringComparison.OrdinalIgnoreCase)
            ? EventRouting.Ignore
            : EventRouting.React;
    }

    public static string NormalizeDivergenceKind(string? kind) => kind?.Trim().ToLowerInvariant() switch
    {
        "script" => "script",
        "input" => "input",
        "policy" => "policy",
        "op" or "operation" => "op",
        _ => "input"
    };

    public static string DivergenceExplanation(ReplayDivergenceInfo divergence)
    {
        if (!string.IsNullOrWhiteSpace(divergence.Message))
        {
            return divergence.Message;
        }

        var kind = NormalizeDivergenceKind(divergence.ChangedDigestKind);
        var label = kind switch
        {
            "script" => "script digest",
            "input" => "canonical input argument digest",
            "policy" => "policy digest",
            _ => "host operation name"
        };

        return $"StoredValidation mismatch on step '{divergence.StepKey}': {label} changed ({divergence.ExpectedDigestPrefix} → {divergence.ActualDigestPrefix}). ReplayMismatchError halted the run as interrupted and raised a Needs you entry with zero duplicate side effects.";
    }
}
