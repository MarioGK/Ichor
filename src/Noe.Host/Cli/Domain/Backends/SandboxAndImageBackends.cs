using System.Globalization;
using Noe.Abstractions.Mesh;
using Noe.Abstractions.Sandboxes;
using Noe.Contracts.Sandboxes;
using Noe.Host.Cli.Core;
using Noe.Host.Config;
using Noe.Primitives;
using Noe.Sandboxes.Snapshots;

namespace Noe.Host.Cli.Domain;

public sealed class DefaultSandboxCliBackend(
    ISandboxProvider? provider = null,
    ISandboxBudgetService? budget = null,
    ISandboxEvacuationService? evacuation = null,
    NoeConfig? config = null,
    ISandboxLifecycleArbiter? lifecycleArbiter = null,
    IAuthorityLog? authorityLog = null,
    INoeAuthorityCliService? authorityCliService = null) : DomainCliBackend, ISandboxCliBackend
{
    public async ValueTask<DomainCliResult<IReadOnlyList<SandboxView>>> ListAsync(string? pool, CancellationToken ct)
    {
        if (provider is null && Local is not null)
            return await Local.Run(store => store.Sandboxes(pool, ct));

        if (provider is null)
            return DomainCliResult<IReadOnlyList<SandboxView>>.NotConfigured(nameof(ISandboxProvider));

        var filter = string.IsNullOrWhiteSpace(pool)
            ? new Dictionary<string, string>(StringComparer.Ordinal)
            : new Dictionary<string, string>(StringComparer.Ordinal) { ["pool"] = pool };

        var items = await provider.ListByMetadataAsync(filter, ct).ConfigureAwait(false);
        var views = items.Select(static s => new SandboxView(
            s.SandboxId.Value,
            s.ExternalId.Value,
            s.PoolName,
            s.RuntimeType.ToString().ToLowerInvariant(),
            s.Region,
            s.Shape.DisplayLabel,
            s.DiskGb,
            s.State.ToString(),
            s.AutoSleep,
            s.AutoWake,
            s.AutoDeleteSeconds,
            s.UpdatedAtUtc)).ToArray();

        return DomainCliResult<IReadOnlyList<SandboxView>>.Ok(views);
    }

    public async ValueTask<DomainCliResult<SandboxCreateCliResult>> CreateAsync(SandboxCreateCliRequest request, CancellationToken ct)
    {
        if (provider is null)
            return DomainCliResult<SandboxCreateCliResult>.NotConfigured(nameof(ISandboxProvider));

        var runtimeType = string.Equals(request.Pool, "vm", StringComparison.OrdinalIgnoreCase)
            ? SandboxPoolType.Vm
            : SandboxPoolType.Default;
        var shape = runtimeType == SandboxPoolType.Vm ? SandboxShape.Medium4x32 : SandboxShape.Small4x16;
        var region = config?.Sandboxes.Pools.FirstOrDefault(p => string.Equals(p.Name, request.Pool, StringComparison.OrdinalIgnoreCase))?.Region ?? "us";
        var sandboxId = new SandboxId($"sbx_{Guid.NewGuid():N}");
        var createRequest = new SandboxCreateRequest(
            sandboxId,
            request.Pool,
            runtimeType,
            region,
            shape,
            DiskGb: request.DiskGb,
            AutoSleep: SandboxDefaults.NativeAutoSleep,
            IdleTimeoutSeconds: config?.Sandboxes.Agent37.NativeIdleTimeoutSeconds ?? SandboxDefaults.NativeIdleTimeoutSeconds,
            AutoWake: SandboxDefaults.NativeAutoWake,
            AutoDeleteSeconds: null,
            GuestPort: config?.Sandboxes.Agent37.GuestPort ?? SandboxDefaults.DefaultGuestPort,
            Metadata: request.WorkspaceId is { } workspaceId
                ? new Dictionary<string, string> { [SandboxDefaults.WorkspaceMetadataKey] = workspaceId.Value }
                : null);

        var validation = createRequest.Validate();
        if (!validation.IsSuccess)
            return NoeErrorMapper.FromError<SandboxCreateCliResult>(validation.Error);

        var idempotencyKey = SandboxDefaults.FormatCreateIdempotencyKey(new IntentKey($"cli-{sandboxId.Value}"));
        var outcome = await provider.CreateAsync(createRequest, idempotencyKey, ct).ConfigureAwait(false);
        var diskMonthly = Math.Round(outcome.Sandbox.DiskGb * SandboxDefaults.DiskUsdPerGbMonth, 2, MidpointRounding.AwayFromZero);
        return DomainCliResult<SandboxCreateCliResult>.Ok(new SandboxCreateCliResult(
            outcome.Sandbox.SandboxId.Value,
            outcome.Sandbox.ExternalId.Value,
            outcome.Sandbox.PoolName,
            outcome.Sandbox.RuntimeType.ToString().ToLowerInvariant(),
            outcome.Sandbox.DiskGb,
            SandboxDefaults.DiskUsdPerGbMonth,
            diskMonthly,
            outcome.Sandbox.State.ToString(),
            outcome.Sandbox.AutoSleep,
            outcome.Sandbox.AutoWake,
            outcome.Sandbox.AutoDeleteSeconds,
            $"${diskMonthly.ToString("0.00", CultureInfo.InvariantCulture)}/mo ({outcome.Sandbox.DiskGb} GB @ $0.08/GB-mo)"));
    }

    public async ValueTask<DomainCliResult<SandboxActionResult>> WakeAsync(string id, CancellationToken ct)
    {
        if (lifecycleArbiter is null)
            return DomainCliResult<SandboxActionResult>.NotConfigured(nameof(ISandboxLifecycleArbiter));

        if (!SandboxId.TryParse(id, out var sandboxId))
            return DomainCliResult<SandboxActionResult>.Invalid("sandbox.invalid_id", $"Invalid sandbox id '{id}'.");

        var term = await ResolveAuthorityTermAsync(ct).ConfigureAwait(false);
        if (term is null)
            return DomainCliResult<SandboxActionResult>.NotConfigured(nameof(IAuthorityLog));

        var result = await lifecycleArbiter.WakeAsync(sandboxId, term.Value, "cli.sandbox.wake", ct).ConfigureAwait(false);
        if (!result.IsSuccess)
            return NoeErrorMapper.FromError<SandboxActionResult>(result.Error);

        var outcome = result.Value;
        return DomainCliResult<SandboxActionResult>.Ok(new SandboxActionResult(
            id,
            "wake",
            outcome.CurrentState.ToString(),
            outcome.DiagnosticMessage ?? $"Sandbox '{id}' transitioned from {outcome.PreviousState} to {outcome.CurrentState}."));
    }

    public async ValueTask<DomainCliResult<SandboxActionResult>> SleepAsync(string id, CancellationToken ct)
    {
        if (lifecycleArbiter is null)
            return DomainCliResult<SandboxActionResult>.NotConfigured(nameof(ISandboxLifecycleArbiter));

        if (!SandboxId.TryParse(id, out var sandboxId))
            return DomainCliResult<SandboxActionResult>.Invalid("sandbox.invalid_id", $"Invalid sandbox id '{id}'.");

        var term = await ResolveAuthorityTermAsync(ct).ConfigureAwait(false);
        if (term is null)
            return DomainCliResult<SandboxActionResult>.NotConfigured(nameof(IAuthorityLog));

        var result = await lifecycleArbiter.TryAtomicSleepAsync(sandboxId, term.Value, ct).ConfigureAwait(false);
        if (!result.IsSuccess)
            return NoeErrorMapper.FromError<SandboxActionResult>(result.Error);

        var outcome = result.Value;
        if (!outcome.Slept)
        {
            return DomainCliResult<SandboxActionResult>.PolicyDenied(
                "sandbox.sleep_blocked",
                outcome.Reason ?? $"Sandbox '{id}' could not sleep while in state '{outcome.ResultingState}'.");
        }

        return DomainCliResult<SandboxActionResult>.Ok(new SandboxActionResult(
            id,
            "sleep",
            outcome.ResultingState.ToString(),
            outcome.Reason ?? $"Sandbox '{id}' put to sleep (disk remains billed at $0.08/GB-mo)."));
    }

    public async ValueTask<DomainCliResult<SandboxActionResult>> DeleteAsync(string id, bool forceAfterEvacuation, CancellationToken ct)
    {
        if (!forceAfterEvacuation)
        {
            return DomainCliResult<SandboxActionResult>.PolicyDenied(
                "sandbox.evacuation_receipt_required",
                $"Refusing to delete sandbox '{id}' without a verified evacuation receipt. Evacuate first and re-run with --force-after-evacuation.");
        }

        if (evacuation is null)
            return DomainCliResult<SandboxActionResult>.NotConfigured(nameof(ISandboxEvacuationService));

        if (!SandboxId.TryParse(id, out var sandboxId))
            return DomainCliResult<SandboxActionResult>.Invalid("sandbox.invalid_id", $"Invalid sandbox id '{id}'.");

        var term = await ResolveAuthorityTermAsync(ct).ConfigureAwait(false);
        if (term is null)
            return DomainCliResult<SandboxActionResult>.NotConfigured(nameof(IAuthorityLog));

        var receiptResult = await evacuation.EvacuateAndDeleteAsync(sandboxId, term.Value, ct).ConfigureAwait(false);
        if (!receiptResult.IsSuccess)
            return NoeErrorMapper.FromError<SandboxActionResult>(receiptResult.Error);

        return DomainCliResult<SandboxActionResult>.Ok(new SandboxActionResult(
            id,
            "delete",
            SandboxState.Deleted.ToString(),
            $"Sandbox '{id}' deleted after verified evacuation receipt '{receiptResult.Value.ReceiptId.Value}'.",
            RequiresEvacuationReceipt: true,
            EvacuationReceiptId: receiptResult.Value.ReceiptId.Value));
    }

    private async ValueTask<AuthorityTerm?> ResolveAuthorityTermAsync(CancellationToken ct)
    {
        if (authorityLog is not null && authorityLog.CurrentTerm.Value > 0)
            return authorityLog.CurrentTerm;

        if (authorityCliService is not null)
        {
            var status = await authorityCliService.GetStatusAsync(ct).ConfigureAwait(false);
            if (status.Term.Value > 0)
                return status.Term;
        }

        return null;
    }

    public async ValueTask<DomainCliResult<SandboxBudgetView>> GetBudgetAsync(CancellationToken ct)
    {
        if (budget is null)
            return DomainCliResult<SandboxBudgetView>.NotConfigured(nameof(ISandboxBudgetService));

        var snapshot = await budget.GetSnapshotAsync(ct).ConfigureAwait(false);
        return DomainCliResult<SandboxBudgetView>.Ok(new SandboxBudgetView(
            snapshot.PeriodStartUtc,
            snapshot.PeriodEndUtc,
            snapshot.Policy.MonthlyBudgetUsd,
            snapshot.Policy.SoftCapPercent,
            snapshot.Policy.DispatchCapPercent,
            snapshot.Policy.DiskUsdPerGbMonth,
            snapshot.Policy.SnapshotUsdPerGbMonth,
            snapshot.TotalAccruedUsd,
            snapshot.ActiveReservedUsd,
            snapshot.ProjectedUsd,
            snapshot.RemainingDispatchBudgetUsd,
            snapshot.State.ToString()));
    }
}

public sealed class DefaultImageCliBackend(
    ISandboxSnapshotPipeline? snapshots = null,
    string? lockFilePath = null) : DomainCliBackend, IImageCliBackend
{
    public async ValueTask<DomainCliResult<IReadOnlyList<ImageSnapshotView>>> ListAsync(CancellationToken ct)
    {
        if (snapshots is null && Local is not null)
            return await Local.Run(store => store.Images(ct));

        if (snapshots is null)
            return DomainCliResult<IReadOnlyList<ImageSnapshotView>>.NotConfigured(nameof(ISandboxSnapshotPipeline));

        var list = await snapshots.ListSnapshotsAsync(poolName: null, ct).ConfigureAwait(false);
        var views = list.Select(static s => new ImageSnapshotView(
            s.SnapshotId.Value,
            s.SourceSandboxExternalId.Value,
            s.Mode.ToString(),
            s.RuntimeType.ToString().ToLowerInvariant(),
            s.Region,
            s.DiskGb,
            s.StoredBytes,
            s.EstimatedMonthlyStorageUsd,
            s.StampDigest.Value,
            s.CredentialFreeVerified,
            s.CreatedAtUtc)).ToArray();

        return DomainCliResult<IReadOnlyList<ImageSnapshotView>>.Ok(views);
    }

    public ValueTask<DomainCliResult<ImageBuildResult>> BuildAsync(ImageBuildRequest request, CancellationToken ct)
    {
        if (request.DryRun)
        {
            return ValueTask.FromResult(DomainCliResult<ImageBuildResult>.Ok(new ImageBuildResult(
                request.Variant,
                DryRun: true,
                BuilderModeEnv: "NOE_BUILDER_MODE=1",
                CredentialFree: true,
                SnapshotId: null,
                Message: $"Dry-run golden image build for variant '{request.Variant}' with credential-free NOE_BUILDER_MODE=1 invariant.")));
        }

        if (snapshots is null)
            return ValueTask.FromResult(DomainCliResult<ImageBuildResult>.NotConfigured(nameof(ISandboxSnapshotPipeline)));

        return ValueTask.FromResult(DomainCliResult<ImageBuildResult>.NotConfigured("GoldenImageBuildRunner"));
    }

    public ValueTask<DomainCliResult<ImagePromoteResult>> PromoteAsync(string snapshotId, CancellationToken ct)
    {
        if (snapshots is null)
            return ValueTask.FromResult(DomainCliResult<ImagePromoteResult>.NotConfigured(nameof(ISandboxSnapshotPipeline)));

        return ValueTask.FromResult(DomainCliResult<ImagePromoteResult>.NotConfigured("GoldenImagePromoter"));
    }

    public ValueTask<DomainCliResult<ImageLockVerifyResult>> VerifyLockAsync(CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        string lockPath = string.IsNullOrWhiteSpace(lockFilePath)
            ? "docker/manifest/toolchain.lock.json"
            : lockFilePath;

        if (!File.Exists(lockPath))
        {
            return ValueTask.FromResult(DomainCliResult<ImageLockVerifyResult>.Fail(
                "image.lock_missing",
                $"Toolchain lock file '{lockPath}' was not found."));
        }

        byte[] rawBytes;
        try
        {
            rawBytes = File.ReadAllBytes(lockPath);
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            return ValueTask.FromResult(DomainCliResult<ImageLockVerifyResult>.Fail(
                "image.lock_unreadable",
                $"Cannot read toolchain lock file '{lockPath}': {ex.Message}"));
        }

        NoeResult<ToolchainLockManifest> parsed = ToolchainLockInspector.ParseBytes(rawBytes);
        if (!parsed.IsSuccess)
        {
            return ValueTask.FromResult(DomainCliResult<ImageLockVerifyResult>.Ok(new ImageLockVerifyResult(
                Valid: false,
                LockPath: lockPath,
                Message: parsed.Error.Message,
                Issues: [parsed.Error.Message])));
        }

        var issues = new List<string>();
        ToolchainLockManifest manifest = parsed.Value;

        ToolchainLockValidator.ValidateSchemaAndDigests(rawBytes, issues);

        foreach (UnpinnedToolchainEntry entry in manifest.UnpinnedEntries)
        {
            issues.Add($"Unpinned artifact '{entry.ArtifactPath}' has placeholder/empty digest '{entry.PlaceholderValue}'.");
        }

        if (issues.Count > 0)
        {
            return ValueTask.FromResult(DomainCliResult<ImageLockVerifyResult>.Ok(new ImageLockVerifyResult(
                Valid: false,
                LockPath: lockPath,
                Message: $"Toolchain lock file '{lockPath}' failed verification with {issues.Count} issue(s).",
                Issues: issues)));
        }

        return ValueTask.FromResult(DomainCliResult<ImageLockVerifyResult>.Ok(new ImageLockVerifyResult(
            Valid: true,
            LockPath: lockPath,
            Message: $"Toolchain lock file '{lockPath}' is valid ({manifest.ToolVersions.Count} pinned tool(s), sha256={manifest.ContentDigest.Value}).",
            Issues: [])));
    }
}
