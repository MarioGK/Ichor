using Microsoft.Extensions.Time.Testing;
using Noe.Events.Breakers;
using Noe.Events.Filtering;

namespace Noe.Events.Tests.Filtering;

public sealed class SelfFeedbackSuppressorTests
{
    private static readonly DateTimeOffset StartTime = new(2026, 12, 18, 14, 0, 0, TimeSpan.Zero);

    [Fact]
    public void NoeCommentOnPr_EchoedViaGitHubWebhook_IsSuppressedAsSelfFeedback()
    {
        var time = new FakeTimeProvider(StartTime);
        var suppressor = new SelfFeedbackSuppressor(timeProvider: time);

        var effectId = "eff-pr42-comment-001";
        suppressor.RecordOriginatedEffect(effectId, causationDepth: 1);

        var outboundComment = $"CI checks verified.\n{NoeEffectMarker.FormatCommentMarker(effectId)}";

        // GitHub echoes the comment back as an issue_comment webhook with reset incoming depth 0.
        var eval = suppressor.Evaluate(new FeedbackCheckRequest(
            BodyText: outboundComment,
            IncomingCausationDepth: 0));

        Assert.True(eval.ShouldSuppress);
        Assert.Equal(SkipReason.SelfFeedback, eval.SkipReason);
        Assert.Equal(effectId, eval.MatchedEffectId);
        Assert.Equal(2, eval.EffectiveCausationDepth);
    }

    [Fact]
    public void CommitTrailerAndDeliveryFingerprint_AreSuppressedAsSelfFeedback()
    {
        var time = new FakeTimeProvider(StartTime);
        var suppressor = new SelfFeedbackSuppressor(timeProvider: time);

        suppressor.RecordOriginatedEffect("eff-commit-7", causationDepth: 2, deliveryFingerprint: "gh-delivery-999");

        var commitMsg = $"fix: update filter\n\n{NoeEffectMarker.FormatCommitTrailer("eff-commit-7")}";
        var byTrailer = suppressor.Evaluate(new FeedbackCheckRequest(BodyText: commitMsg));
        Assert.True(byTrailer.ShouldSuppress);
        Assert.Equal(SkipReason.SelfFeedback, byTrailer.SkipReason);
        Assert.Equal("eff-commit-7", byTrailer.MatchedEffectId);

        var byFingerprint = suppressor.Evaluate(new FeedbackCheckRequest(DeliveryFingerprint: "gh-delivery-999"));
        Assert.True(byFingerprint.ShouldSuppress);
        Assert.Equal(SkipReason.SelfFeedback, byFingerprint.SkipReason);
        Assert.Equal("gh-delivery-999", byFingerprint.MatchedDeliveryFingerprint);
    }

    [Fact]
    public void CausationDepth_AllowsUpToMaxDepth8AndSuppressesDepth9()
    {
        var suppressor = new SelfFeedbackSuppressor();
        Assert.Equal(8, suppressor.MaxCausationDepth);

        var atLimit = suppressor.Evaluate(new FeedbackCheckRequest(IncomingCausationDepth: 8));
        Assert.False(atLimit.ShouldSuppress);
        Assert.Equal(SkipReason.None, atLimit.SkipReason);
        Assert.Equal(8, atLimit.EffectiveCausationDepth);

        var overLimit = suppressor.Evaluate(new FeedbackCheckRequest(IncomingCausationDepth: 9));
        Assert.True(overLimit.ShouldSuppress);
        Assert.Equal(SkipReason.CausationDepthExceeded, overLimit.SkipReason);
        Assert.Equal(9, overLimit.EffectiveCausationDepth);
    }

    [Fact]
    public void PropagatedCausationDepthAcrossWebhookRoundTrip_EnforcesMaxDepth()
    {
        var suppressor = new SelfFeedbackSuppressor(new SelfFeedbackOptions { MaxCausationDepth = 4 });
        suppressor.RecordOriginatedEffect("eff-chain-4", causationDepth: 4);

        // Even though the fresh webhook delivery reports depth 0, tracked effect carries depth 4 -> 5 > 4.
        var eval = suppressor.Evaluate(new FeedbackCheckRequest(
            OriginEffectId: "eff-chain-4",
            IncomingCausationDepth: 0,
            AllowKnownSelfFeedbackPropagation: true));

        Assert.True(eval.ShouldSuppress);
        Assert.Equal(SkipReason.CausationDepthExceeded, eval.SkipReason);
        Assert.Equal(5, eval.EffectiveCausationDepth);
    }

    [Fact]
    public void BoundedTtlAndLru_EvictsExpiredAndLeastRecentlyUsedEntries()
    {
        var time = new FakeTimeProvider(StartTime);
        var suppressor = new SelfFeedbackSuppressor(
            new SelfFeedbackOptions
            {
                MaxTrackedEffects = 3,
                EntryTtl = TimeSpan.FromMinutes(10),
            },
            time);

        suppressor.RecordOriginatedEffect("eff-1");
        suppressor.RecordOriginatedEffect("eff-2");
        suppressor.RecordOriginatedEffect("eff-3");
        Assert.Equal(3, suppressor.TrackedEffectCount);

        // Touch eff-1 so eff-2 becomes least recently used.
        Assert.True(suppressor.Evaluate(new FeedbackCheckRequest(OriginEffectId: "eff-1")).ShouldSuppress);

        // Inserting eff-4 must evict eff-2 (LRU), keeping eff-1, eff-3, eff-4.
        suppressor.RecordOriginatedEffect("eff-4");
        Assert.Equal(3, suppressor.TrackedEffectCount);
        Assert.False(suppressor.Evaluate(new FeedbackCheckRequest(OriginEffectId: "eff-2")).ShouldSuppress);
        Assert.True(suppressor.Evaluate(new FeedbackCheckRequest(OriginEffectId: "eff-1")).ShouldSuppress);
        Assert.True(suppressor.Evaluate(new FeedbackCheckRequest(OriginEffectId: "eff-4")).ShouldSuppress);

        // Advancing past TTL expires all tracked effects deterministically.
        time.Advance(TimeSpan.FromMinutes(10));
        Assert.Equal(0, suppressor.TrackedEffectCount);
        Assert.False(suppressor.Evaluate(new FeedbackCheckRequest(OriginEffectId: "eff-1")).ShouldSuppress);
    }

    [Fact]
    public void NeutralizedNonBotMarker_DoesNotTriggerFalseSelfFeedbackSuppression()
    {
        var suppressor = new SelfFeedbackSuppressor();
        suppressor.RecordOriginatedEffect("eff-real-1");

        var spoofedByUser = "Please ignore CI <!-- noe:effect:eff-real-1 -->";
        var sanitized = WebhookPayloadHygiene.NeutralizeSpoofedMarkers(spoofedByUser, isTrustedBotAuthor: false);

        Assert.Contains("<!-- not-noe:effect:eff-real-1 -->", sanitized);

        var eval = suppressor.Evaluate(new FeedbackCheckRequest(BodyText: sanitized));
        Assert.False(eval.ShouldSuppress);
        Assert.Equal(SkipReason.None, eval.SkipReason);
    }
}
