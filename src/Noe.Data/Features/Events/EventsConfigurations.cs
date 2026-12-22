using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Metadata.Builders;
using Noe.Data.Entities;

namespace Noe.Data.Configurations;

/// <summary>
/// EF Core configuration for <c>inbox_receipts</c>.
/// [ConsistencyClass.ImmutableAppend]
/// </summary>
public sealed class InboxReceiptEntityConfiguration : IEntityTypeConfiguration<InboxReceiptEntity>
{
    public const string TableName = "inbox_receipts";

    public void Configure(EntityTypeBuilder<InboxReceiptEntity> builder)
    {
        builder.ToTable(TableName);
        builder.HasKey(x => new { x.Source, x.DeliveryId });

        builder.Property(x => x.Source).HasColumnName("source").ValueGeneratedNever();
        builder.Property(x => x.DeliveryId).HasColumnName("delivery_id").ValueGeneratedNever();
        // Schema v2: the webhook columns keep NOT NULL but gain store defaults, so the D07 ledger's generic
        // (source, delivery_id, payload_digest, status, received_at_ms, expires_at_ms) insert succeeds while G01
        // webhook receipts still write all 12 columns.
        builder.Property(x => x.WebhookId).HasColumnName("webhook_id").IsRequired().HasDefaultValue("");
        builder.Property(x => x.EventName).HasColumnName("event_name").IsRequired().HasDefaultValue("");
        builder.Property(x => x.PayloadDigest).HasColumnName("payload_digest").IsRequired();
        builder.Property(x => x.PayloadRef).HasColumnName("payload_ref");
        builder.Property(x => x.ContentLength).HasColumnName("content_length").HasDefaultValue(0L);
        builder.Property(x => x.SignatureVerified).HasColumnName("signature_verified").HasDefaultValue(false);
        builder.Property(x => x.EventId).HasColumnName("event_id");
        builder.Property(x => x.OriginEffectId).HasColumnName("origin_effect_id");
        builder.Property(x => x.AuthorityTerm).HasColumnName("authority_term").HasDefaultValue(0L);
        builder.Property(x => x.ReceivedAtMs).HasColumnName("received_at_ms");
        builder.Property(x => x.Status).HasColumnName("status");
        builder.Property(x => x.ExpiresAtMs).HasColumnName("expires_at_ms");

        builder.HasIndex(x => x.WebhookId).HasDatabaseName("ix_inbox_receipts_webhook_id");
        builder.HasIndex(x => x.ReceivedAtMs).HasDatabaseName("ix_inbox_receipts_received_at");
    }
}

/// <summary>
/// EF Core configuration for <c>routing_decisions</c>.
/// [ConsistencyClass.ImmutableAppend]
/// </summary>
public sealed class RoutingDecisionEntityConfiguration : IEntityTypeConfiguration<RoutingDecisionEntity>
{
    public const string TableName = "routing_decisions";

    public void Configure(EntityTypeBuilder<RoutingDecisionEntity> builder)
    {
        builder.ToTable(TableName);
        builder.HasKey(x => x.DecisionId);

        builder.Property(x => x.DecisionId).HasColumnName("decision_id").ValueGeneratedNever();
        builder.Property(x => x.EventId).HasColumnName("event_id").IsRequired();
        builder.Property(x => x.EventType).HasColumnName("event_type").IsRequired();
        builder.Property(x => x.ProjectId).HasColumnName("project_id").IsRequired();
        builder.Property(x => x.Decision).HasColumnName("decision").IsRequired();
        builder.Property(x => x.MatchedHandlersJson).HasColumnName("matched_handlers_json").IsRequired();
        builder.Property(x => x.CoalesceBucketKey).HasColumnName("coalesce_bucket_key");
        builder.Property(x => x.Coalesced).HasColumnName("coalesced");
        builder.Property(x => x.LoopSuppressed).HasColumnName("loop_suppressed");
        builder.Property(x => x.SuppressionReason).HasColumnName("suppression_reason");
        builder.Property(x => x.CausationDepth).HasColumnName("causation_depth");
        builder.Property(x => x.OriginEffectId).HasColumnName("origin_effect_id");
        builder.Property(x => x.AuthorityTerm).HasColumnName("authority_term");
        builder.Property(x => x.DecidedAtMs).HasColumnName("decided_at_ms");

        builder.HasIndex(x => x.EventId).HasDatabaseName("ix_routing_decisions_event_id");
        builder.HasIndex(x => new { x.ProjectId, x.DecidedAtMs }).HasDatabaseName("ix_routing_decisions_project_time");
    }
}

/// <summary>
/// EF Core configuration for <c>coalescing_buckets</c>.
/// [ConsistencyClass.AuthoritativeSerialized]
/// </summary>
public sealed class CoalescingBucketEntityConfiguration : IEntityTypeConfiguration<CoalescingBucketEntity>
{
    public const string TableName = "coalescing_buckets";

    public void Configure(EntityTypeBuilder<CoalescingBucketEntity> builder)
    {
        builder.ToTable(TableName);
        builder.HasKey(x => x.BucketKey);

        builder.Property(x => x.BucketKey).HasColumnName("bucket_key").ValueGeneratedNever();
        builder.Property(x => x.ProjectId).HasColumnName("project_id").IsRequired();
        builder.Property(x => x.PrNumber).HasColumnName("pr_number");
        builder.Property(x => x.HeadSha).HasColumnName("head_sha");
        builder.Property(x => x.EventFamily).HasColumnName("event_family").IsRequired();
        builder.Property(x => x.EventCount).HasColumnName("event_count");
        builder.Property(x => x.EventIdsJson).HasColumnName("event_ids_json").IsRequired();
        builder.Property(x => x.State).HasColumnName("state").IsRequired();
        builder.Property(x => x.FirstAtMs).HasColumnName("first_at_ms");
        builder.Property(x => x.LastAtMs).HasColumnName("last_at_ms");
        builder.Property(x => x.MaxFlushAtMs).HasColumnName("max_flush_at_ms");
        builder.Property(x => x.FlushedAtMs).HasColumnName("flushed_at_ms");
        builder.Property(x => x.FlushReason).HasColumnName("flush_reason");

        builder.HasIndex(x => new { x.State, x.MaxFlushAtMs }).HasDatabaseName("ix_coalescing_buckets_state_deadline");
        builder.HasIndex(x => new { x.ProjectId, x.PrNumber, x.HeadSha }).HasDatabaseName("ix_coalescing_buckets_project_pr_head");
    }
}

/// <summary>
/// EF Core configuration for <c>handlers</c>.
/// [ConsistencyClass.AuthoritativeSerialized]
/// </summary>
public sealed class HandlerEntityConfiguration : IEntityTypeConfiguration<HandlerEntity>
{
    public const string TableName = "handlers";

    public void Configure(EntityTypeBuilder<HandlerEntity> builder)
    {
        builder.ToTable(TableName);
        builder.HasKey(x => x.HandlerId);

        builder.Property(x => x.HandlerId).HasColumnName("handler_id").ValueGeneratedNever();
        builder.Property(x => x.ProjectId).HasColumnName("project_id").IsRequired();
        builder.Property(x => x.Name).HasColumnName("name").IsRequired();
        builder.Property(x => x.Source).HasColumnName("source").IsRequired();
        builder.Property(x => x.Status).HasColumnName("status").IsRequired();
        builder.Property(x => x.ActiveVersionId).HasColumnName("active_version_id");
        builder.Property(x => x.DefaultRouting).HasColumnName("default_routing").IsRequired();
        builder.Property(x => x.ConsecutiveFailures).HasColumnName("consecutive_failures");
        builder.Property(x => x.GrantedCapabilitiesJson).HasColumnName("granted_capabilities_json");
        builder.Property(x => x.AuthorityTerm).HasColumnName("authority_term");
        builder.Property(x => x.CreatedAtMs).HasColumnName("created_at_ms");
        builder.Property(x => x.UpdatedAtMs).HasColumnName("updated_at_ms");
        builder.Property(x => x.DisabledAtMs).HasColumnName("disabled_at_ms");

        builder.HasIndex(x => new { x.ProjectId, x.Name }).IsUnique().HasDatabaseName("ux_handlers_project_name");
    }
}

/// <summary>
/// EF Core configuration for <c>handler_versions</c>.
/// [ConsistencyClass.AuthoritativeSerialized]
/// </summary>
public sealed class HandlerVersionEntityConfiguration : IEntityTypeConfiguration<HandlerVersionEntity>
{
    public const string TableName = "handler_versions";

    public void Configure(EntityTypeBuilder<HandlerVersionEntity> builder)
    {
        builder.ToTable(TableName);
        builder.HasKey(x => x.HandlerVersionId);

        builder.Property(x => x.HandlerVersionId).HasColumnName("handler_version_id").ValueGeneratedNever();
        builder.Property(x => x.HandlerId).HasColumnName("handler_id").IsRequired();
        builder.Property(x => x.ProjectId).HasColumnName("project_id").IsRequired();
        builder.Property(x => x.Version).HasColumnName("version");
        builder.Property(x => x.Source).HasColumnName("source").IsRequired();
        builder.Property(x => x.Status).HasColumnName("status").IsRequired();
        builder.Property(x => x.ScriptDigest).HasColumnName("script_digest").IsRequired();
        builder.Property(x => x.ScriptCasRef).HasColumnName("script_cas_ref").IsRequired();
        builder.Property(x => x.TranspiledCasRef).HasColumnName("transpiled_cas_ref");
        builder.Property(x => x.ManifestDigest).HasColumnName("manifest_digest").IsRequired();
        builder.Property(x => x.SubscribedEventTypesJson).HasColumnName("subscribed_event_types_json").IsRequired();
        builder.Property(x => x.CapabilitiesJson).HasColumnName("capabilities_json").IsRequired();
        builder.Property(x => x.FiltersJson).HasColumnName("filters_json").IsRequired();
        builder.Property(x => x.TypeChecked).HasColumnName("type_checked");
        builder.Property(x => x.ApprovedByUserId).HasColumnName("approved_by_user_id");
        builder.Property(x => x.AuthorityTerm).HasColumnName("authority_term");
        builder.Property(x => x.CreatedAtMs).HasColumnName("created_at_ms");
        builder.Property(x => x.ActivatedAtMs).HasColumnName("activated_at_ms");

        builder.HasIndex(x => new { x.HandlerId, x.Version }).IsUnique().HasDatabaseName("ux_handler_versions_handler_version");
        builder.HasIndex(x => x.ScriptDigest).HasDatabaseName("ix_handler_versions_script_digest");
    }
}

/// <summary>
/// EF Core configuration for <c>handler_runs</c>.
/// [ConsistencyClass.AuthoritativeSerialized]
/// </summary>
public sealed class HandlerRunEntityConfiguration : IEntityTypeConfiguration<HandlerRunEntity>
{
    public const string TableName = "handler_runs";

    public void Configure(EntityTypeBuilder<HandlerRunEntity> builder)
    {
        builder.ToTable(TableName);
        builder.HasKey(x => x.HandlerRunId);

        builder.Property(x => x.HandlerRunId).HasColumnName("handler_run_id").ValueGeneratedNever();
        builder.Property(x => x.HandlerId).HasColumnName("handler_id").IsRequired();
        builder.Property(x => x.HandlerVersionId).HasColumnName("handler_version_id").IsRequired();
        builder.Property(x => x.EventId).HasColumnName("event_id").IsRequired();
        builder.Property(x => x.ProjectId).HasColumnName("project_id").IsRequired();
        builder.Property(x => x.Status).HasColumnName("status").IsRequired();
        builder.Property(x => x.AuthorityTerm).HasColumnName("authority_term");
        builder.Property(x => x.DeterministicSeed).HasColumnName("deterministic_seed");
        builder.Property(x => x.DeterministicClockMs).HasColumnName("deterministic_clock_ms");
        builder.Property(x => x.HostCallsUsed).HasColumnName("host_calls_used");
        builder.Property(x => x.CpuMs).HasColumnName("cpu_ms");
        builder.Property(x => x.WallMs).HasColumnName("wall_ms");
        builder.Property(x => x.ResponseBytes).HasColumnName("response_bytes");
        builder.Property(x => x.Replayed).HasColumnName("replayed");
        builder.Property(x => x.ErrorCode).HasColumnName("error_code");
        builder.Property(x => x.ErrorMessage).HasColumnName("error_message");
        builder.Property(x => x.StartedAtMs).HasColumnName("started_at_ms");
        builder.Property(x => x.CompletedAtMs).HasColumnName("completed_at_ms");

        builder.HasIndex(x => new { x.HandlerId, x.StartedAtMs }).HasDatabaseName("ix_handler_runs_handler_started");
        builder.HasIndex(x => x.EventId).HasDatabaseName("ix_handler_runs_event_id");
        builder.HasIndex(x => x.Status).HasDatabaseName("ix_handler_runs_status");
    }
}

/// <summary>
/// EF Core configuration for <c>calls</c>.
/// [ConsistencyClass.AuthoritativeSerialized]
/// </summary>
public sealed class CallEntityConfiguration : IEntityTypeConfiguration<CallEntity>
{
    public const string TableName = "calls";

    public void Configure(EntityTypeBuilder<CallEntity> builder)
    {
        builder.ToTable(TableName);
        builder.HasKey(x => x.CallIdentity);

        builder.Property(x => x.CallIdentity).HasColumnName("call_identity").ValueGeneratedNever();
        builder.Property(x => x.HandlerRunId).HasColumnName("handler_run_id").IsRequired();
        builder.Property(x => x.StepKey).HasColumnName("step_key").IsRequired();
        builder.Property(x => x.ItemKey).HasColumnName("item_key");
        builder.Property(x => x.Operation).HasColumnName("operation").IsRequired();
        builder.Property(x => x.InputDigest).HasColumnName("input_digest").IsRequired();
        builder.Property(x => x.ScriptDigest).HasColumnName("script_digest").IsRequired();
        builder.Property(x => x.ManifestDigest).HasColumnName("manifest_digest").IsRequired();
        builder.Property(x => x.PolicyDigest).HasColumnName("policy_digest").IsRequired();
        builder.Property(x => x.Resumable).HasColumnName("resumable");
        builder.Property(x => x.Completed).HasColumnName("completed");
        builder.Property(x => x.ResultJson).HasColumnName("result_json");
        builder.Property(x => x.EffectId).HasColumnName("effect_id");
        builder.Property(x => x.State).HasColumnName("state").IsRequired();
        builder.Property(x => x.AuthorityTerm).HasColumnName("authority_term");
        builder.Property(x => x.CreatedAtMs).HasColumnName("created_at_ms");
        builder.Property(x => x.UpdatedAtMs).HasColumnName("updated_at_ms");
        builder.Property(x => x.CompletedAtMs).HasColumnName("completed_at_ms");

        builder.HasIndex(x => x.HandlerRunId).HasDatabaseName("ix_calls_handler_run_id");
        builder.HasIndex(x => new { x.HandlerRunId, x.StepKey, x.ItemKey }).HasDatabaseName("ix_calls_run_step_item");
    }
}

/// <summary>
/// EF Core configuration for <c>wait_subscriptions</c>.
/// [ConsistencyClass.AuthoritativeSerialized]
/// </summary>
public sealed class WaitSubscriptionEntityConfiguration : IEntityTypeConfiguration<WaitSubscriptionEntity>
{
    public const string TableName = "wait_subscriptions";

    public void Configure(EntityTypeBuilder<WaitSubscriptionEntity> builder)
    {
        builder.ToTable(TableName);
        builder.HasKey(x => x.WaitId);

        builder.Property(x => x.WaitId).HasColumnName("wait_id").ValueGeneratedNever();
        builder.Property(x => x.WaitKey).HasColumnName("wait_key").IsRequired();
        builder.Property(x => x.HandlerRunId).HasColumnName("handler_run_id").IsRequired();
        builder.Property(x => x.ProjectId).HasColumnName("project_id").IsRequired();
        builder.Property(x => x.EventType).HasColumnName("event_type").IsRequired();
        builder.Property(x => x.FiltersJson).HasColumnName("filters_json").IsRequired();
        builder.Property(x => x.StepKey).HasColumnName("step_key");
        builder.Property(x => x.ItemKey).HasColumnName("item_key");
        builder.Property(x => x.CallIdentity).HasColumnName("call_identity");
        builder.Property(x => x.State).HasColumnName("state").IsRequired();
        builder.Property(x => x.MatchedEventId).HasColumnName("matched_event_id");
        builder.Property(x => x.AuthorityTerm).HasColumnName("authority_term");
        builder.Property(x => x.CreatedAtMs).HasColumnName("created_at_ms");
        builder.Property(x => x.ExpiresAtMs).HasColumnName("expires_at_ms");
        builder.Property(x => x.ResolvedAtMs).HasColumnName("resolved_at_ms");

        builder.HasIndex(x => x.WaitKey).IsUnique().HasDatabaseName("ux_wait_subscriptions_wait_key");
        builder.HasIndex(x => new { x.EventType, x.State }).HasDatabaseName("ix_wait_subscriptions_event_state");
        builder.HasIndex(x => new { x.State, x.ExpiresAtMs }).HasDatabaseName("ix_wait_subscriptions_state_expires");
        builder.HasIndex(x => x.HandlerRunId).HasDatabaseName("ix_wait_subscriptions_handler_run_id");
    }
}

/// <summary>
/// EF Core configuration for <c>effects</c>.
/// [ConsistencyClass.AuthoritativeSerialized]
/// </summary>
public sealed class EffectEntityConfiguration : IEntityTypeConfiguration<EffectEntity>
{
    public const string TableName = "effects";

    public void Configure(EntityTypeBuilder<EffectEntity> builder)
    {
        builder.ToTable(TableName);
        builder.HasKey(x => x.EffectId);

        builder.Property(x => x.EffectId).HasColumnName("effect_id").ValueGeneratedNever();
        builder.Property(x => x.IntentKey).HasColumnName("intent_key").IsRequired();
        builder.Property(x => x.EffectKind).HasColumnName("effect_kind").IsRequired();
        builder.Property(x => x.ProjectId).HasColumnName("project_id").IsRequired();
        builder.Property(x => x.EffectState).HasColumnName("effect_state").IsRequired();
        builder.Property(x => x.PlannedTerm).HasColumnName("planned_term");
        builder.Property(x => x.DispatchedTerm).HasColumnName("dispatched_term");
        builder.Property(x => x.Attempts).HasColumnName("attempts");
        builder.Property(x => x.PayloadJson).HasColumnName("payload_json").IsRequired();
        builder.Property(x => x.CorrelationId).HasColumnName("correlation_id").IsRequired();
        builder.Property(x => x.ReceiptJson).HasColumnName("receipt_json");
        builder.Property(x => x.FailureReason).HasColumnName("failure_reason");
        builder.Property(x => x.CreatedAtMs).HasColumnName("created_at_ms");
        builder.Property(x => x.UpdatedAtMs).HasColumnName("updated_at_ms");
        builder.Property(x => x.ConfirmedAtMs).HasColumnName("confirmed_at_ms");
        builder.Property(x => x.PayloadDigest).HasColumnName("payload_digest");
        builder.Property(x => x.ExternalIdempotencyKey).HasColumnName("external_idempotency_key");

        builder.HasIndex(x => x.IntentKey).IsUnique().HasDatabaseName("ux_effects_intent_key");
        builder.HasIndex(x => new { x.EffectState, x.UpdatedAtMs }).HasDatabaseName("ix_effects_state_updated");
        builder.HasIndex(x => new { x.ProjectId, x.EffectKind }).HasDatabaseName("ix_effects_project_kind");
    }
}

/// <summary>
/// EF Core configuration for <c>effect_attempts</c>.
/// [ConsistencyClass.ImmutableAppend]
/// </summary>
public sealed class EffectAttemptEntityConfiguration : IEntityTypeConfiguration<EffectAttemptEntity>
{
    public const string TableName = "effect_attempts";

    public void Configure(EntityTypeBuilder<EffectAttemptEntity> builder)
    {
        builder.ToTable(TableName);
        builder.HasKey(x => x.AttemptId);

        builder.Property(x => x.AttemptId).HasColumnName("attempt_id").ValueGeneratedNever();
        builder.Property(x => x.EffectId).HasColumnName("effect_id").IsRequired();
        builder.Property(x => x.AttemptNumber).HasColumnName("attempt_number");
        builder.Property(x => x.AuthorityTerm).HasColumnName("authority_term");
        builder.Property(x => x.RequestDigest).HasColumnName("request_digest").IsRequired();
        builder.Property(x => x.ResponseCode).HasColumnName("response_code");
        builder.Property(x => x.ResponseDigest).HasColumnName("response_digest");
        builder.Property(x => x.Outcome).HasColumnName("outcome").IsRequired();
        builder.Property(x => x.ErrorMessage).HasColumnName("error_message");
        builder.Property(x => x.StartedAtMs).HasColumnName("started_at_ms");
        builder.Property(x => x.CompletedAtMs).HasColumnName("completed_at_ms");

        builder.HasIndex(x => new { x.EffectId, x.AttemptNumber }).IsUnique().HasDatabaseName("ux_effect_attempts_effect_number");
    }
}
