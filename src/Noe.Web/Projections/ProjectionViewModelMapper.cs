using System.Globalization;
using Noe.Contracts.Ui;
using Noe.Primitives;
using Noe.Web.Components.Models;

namespace Noe.Web.Projections;

/// <summary>
/// Pure static mappers converting <see cref="Noe.Contracts.Ui"/> projections into
/// <see cref="Noe.Web.Components.Models"/> view models for U02–U15 Razor surfaces.
/// </summary>
public static class ProjectionViewModelMapper
{
    public static NoeVerificationState ToVerificationState(VerificationState state) => state switch
    {
        VerificationState.Verified => NoeVerificationState.Verified,
        VerificationState.Failed => NoeVerificationState.Failed,
        VerificationState.Superseded or VerificationState.Invalidated => NoeVerificationState.Stale,
        _ => NoeVerificationState.Pending
    };

    public static NoeSpecialistRole ToSpecialistRole(string role) => role.ToLowerInvariant() switch
    {
        "pm" => NoeSpecialistRole.Pm,
        "qa" => NoeSpecialistRole.Qa,
        "review" => NoeSpecialistRole.Review,
        _ => NoeSpecialistRole.Coding
    };

    public static NoeMessageModel ToMessageModel(
        MessageBlockProjection block,
        string? authorAccentHex = null,
        SeededMessageMeta? meta = null,
        string? replyHref = null,
        string? replyFragUrl = null)
    {
        ArgumentNullException.ThrowIfNull(block);
        var kind = block.IsAside
            ? NoeMessageKind.Aside
            : block.AuthorRole.ToLowerInvariant() switch
            {
                "user" => NoeMessageKind.User,
                "system" or "tool" or "error" => NoeMessageKind.System,
                _ => NoeMessageKind.Bot
            };

        return new NoeMessageModel(
            Id: block.BlockId,
            BlockId: block.BlockId,
            Kind: kind,
            AuthorLabel: block.AuthorLabel,
            AuthorInitials: meta?.AuthorInitials ?? NoeDisplayHelpers.GetInitials(block.AuthorLabel),
            AuthorAccentHex: authorAccentHex,
            RunAs: meta?.RunAs,
            TimestampLabel: block.CreatedAt.ToString("HH:mm", CultureInfo.InvariantCulture),
            Timestamp: block.CreatedAt,
            BodyText: kind == NoeMessageKind.Bot ? null : block.ContentMarkdown,
            Markdown: kind == NoeMessageKind.Bot ? block.ContentMarkdown : null,
            IsStreaming: block.IsStreaming,
            DeliveryState: meta?.DeliveryState,
            Specialist: meta?.Specialist,
            ReplyHref: replyHref,
            ReplyFragUrl: replyFragUrl,
            ReplyCount: meta?.ReplyCount ?? 0);
    }

    public static NoePowModel ToPowModel(
        PowSummary pow,
        SeededPowDetail? detail = null,
        string? diffFragUrl = null,
        string? mergeActionUrl = null)
    {
        ArgumentNullException.ThrowIfNull(pow);
        IReadOnlyList<NoeCheckResult> facts = detail?.Facts ??
        [
            new("checks", pow.PassedChecks == pow.TotalChecks ? NoeCheckOutcome.Passed : NoeCheckOutcome.Failed, Digest: $"{pow.PassedChecks}/{pow.TotalChecks} passed"),
            new("findings", pow.CriticalFindings == 0 ? NoeCheckOutcome.Passed : NoeCheckOutcome.Failed, Digest: $"{pow.OpenFindings} open ({pow.CriticalFindings} critical)")
        ];

        return new NoePowModel(
            RoundId: pow.PowId.Value,
            Title: detail?.Title ?? $"PR #{pow.PrNumber}",
            State: ToVerificationState(pow.State),
            HeadSha: pow.HeadSha.Value,
            BaseSha: detail?.BaseSha ?? string.Empty,
            Facts: facts,
            Claims: detail?.Claims,
            FilesChanged: detail?.FilesChanged ?? 0,
            Additions: detail?.Additions ?? 0,
            Deletions: detail?.Deletions ?? 0,
            EnvironmentDigest: detail?.EnvironmentDigest,
            DiffFragUrl: diffFragUrl,
            PrUrl: detail?.PrUrl,
            MergeActionUrl: mergeActionUrl ?? (pow.MergeEligible ? $"/cmd/prs/{pow.PrNumber}/merge" : null),
            VerifiedAtLabel: pow.UpdatedAt.ToString("HH:mm", CultureInfo.InvariantCulture));
    }
}
