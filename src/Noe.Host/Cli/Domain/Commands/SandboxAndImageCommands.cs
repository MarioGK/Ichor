using System.Globalization;
using Noe.Contracts.Sandboxes;
using Noe.Primitives;
using XenoAtom.CommandLine;
using Command = XenoAtom.CommandLine.Command;

namespace Noe.Host.Cli.Domain;

public static partial class DomainCliCommandGroup
{
    // -----------------------------------------------------------------------
    // 5. sandbox (Agent 37: 40 GB default, vm <= 100 GB, $0.08/GB-mo)
    // -----------------------------------------------------------------------
    private static Command CreateSandboxCommand(DomainCliContext context)
    {
        var group = Group("sandbox", "Manage Agent 37 sandboxes, lifecycle, evacuation, and budget.");
        group.Add(CreateSandboxListCommand(context));
        group.Add(CreateSandboxCreateCommand(context));
        group.Add(CreateSandboxWakeCommand(context));
        group.Add(CreateSandboxSleepCommand(context));
        group.Add(CreateSandboxDeleteCommand(context));
        group.Add(CreateSandboxBudgetCommand(context));
        return group;
    }

    private static Command CreateSandboxListCommand(DomainCliContext context)
    {
        string? pool = null;
        var json = false;
        var cmd = Leaf("list", "List sandboxes.");
        cmd.Add("data-dir=", "Node data {DIR}.", v => context = context.ForDirectory(v));
        cmd.Add("pool=", "Filter by pool (default|public|vm).", v => pool = v);
        cmd.Add("json", "Emit JSON output.", v => json = v is not null);
        cmd.Add(async (runCtx, _) =>
        {
            var ct = context.CancellationToken;
            var result = await context.Backends.Sandboxes.ListAsync(pool?.Trim(), ct).ConfigureAwait(false);
            if (!result.IsSuccess)
                return WriteFailure(context, runCtx, result, json);

            if (json)
                return WriteJson(context, runCtx, result.Value, DomainCliJsonContext.Default.IReadOnlyListSandboxView);

            var output = context.ResolveOut(runCtx);
            foreach (var s in result.Value)
                output.WriteLine($"{s.SandboxId}\text={s.ExternalId}\tpool={s.PoolName}\tdisk={s.DiskGb}GB\tstate={s.State}\tautoWake={s.AutoWake}");

            return DomainCliExitCodes.Success;
        });
        return cmd;
    }

    private static Command CreateSandboxCreateCommand(DomainCliContext context)
    {
        string? pool = null;
        var diskGb = SandboxDefaults.DefaultDiskGb;
        string? diskRaw = null;
        string? workspaceRaw = null;
        var json = false;
        var cmd = Leaf("create", $"Create a sandbox (default {SandboxDefaults.DefaultDiskGb} GB disk @ $0.08/GB-mo; vm max {SandboxDefaults.VmMaxDiskGb} GB).");
        cmd.Add("pool=", "Sandbox pool: default|public|vm (required).", v => pool = v);
        cmd.Add("disk-gb=", $"Persistent disk size in GB (default {SandboxDefaults.DefaultDiskGb}, vm max {SandboxDefaults.VmMaxDiskGb}).", v => diskRaw = v);
        cmd.Add("workspace=", "Workspace ID that owns the sandbox in Noe.", v => workspaceRaw = v);
        cmd.Add("json", "Emit JSON output.", v => json = v is not null);
        cmd.Add(async (runCtx, _) =>
        {
            var ct = context.CancellationToken;
            if (string.IsNullOrWhiteSpace(pool))
                return WriteError(context, runCtx, "sandbox.pool_required", "Option --pool is required (default|public|vm).", DomainCliExitCodes.InvalidArguments, json);

            var normalizedPool = pool.Trim().ToLowerInvariant();
            if (normalizedPool is not ("default" or "public" or "vm"))
                return WriteError(context, runCtx, "sandbox.invalid_pool", $"Invalid pool '{pool}'. Expected default, public, or vm.", DomainCliExitCodes.InvalidArguments, json);

            if (diskRaw is not null && !int.TryParse(diskRaw, NumberStyles.Integer, CultureInfo.InvariantCulture, out diskGb))
                return WriteError(context, runCtx, "sandbox.invalid_disk", $"Invalid --disk-gb value '{diskRaw}'.", DomainCliExitCodes.InvalidArguments, json);

            if (diskGb <= 0)
                return WriteError(context, runCtx, "sandbox.invalid_disk", "--disk-gb must be positive.", DomainCliExitCodes.InvalidArguments, json);

            if (normalizedPool == "vm" && diskGb > SandboxDefaults.VmMaxDiskGb)
            {
                return WriteError(
                    context,
                    runCtx,
                    "sandbox.vm_disk_limit_exceeded",
                    $"VM pool disk size ({diskGb} GB) exceeds the Agent 37 maximum of {SandboxDefaults.VmMaxDiskGb} GB.",
                    DomainCliExitCodes.InvalidArguments,
                    json);
            }

            WorkspaceId? workspaceId = null;
            if (workspaceRaw is not null)
            {
                if (!WorkspaceId.TryParse(workspaceRaw.Trim(), out var parsed))
                    return WriteError(context, runCtx, "sandbox.invalid_workspace", "Option --workspace requires a valid workspace ID.", DomainCliExitCodes.InvalidArguments, json);

                workspaceId = parsed;
            }

            var result = await context.Backends.Sandboxes.CreateAsync(new SandboxCreateCliRequest(normalizedPool, diskGb, workspaceId), ct).ConfigureAwait(false);
            if (!result.IsSuccess)
                return WriteFailure(context, runCtx, result, json);

            if (json)
                return WriteJson(context, runCtx, result.Value, DomainCliJsonContext.Default.SandboxCreateCliResult);

            var s = result.Value;
            var monthly = Math.Round(s.DiskGb * SandboxDefaults.DiskUsdPerGbMonth, 2, MidpointRounding.AwayFromZero);
            var output = context.ResolveOut(runCtx);
            output.WriteLine($"Created sandbox '{s.SandboxId}' (ext={s.ExternalId}, pool={s.PoolName}, disk={s.DiskGb} GB, state={s.State}).");
            output.WriteLine($"Disk cost estimate: ${monthly.ToString("0.00", CultureInfo.InvariantCulture)}/mo ({s.DiskGb} GB @ $0.08/GB-mo).");
            return DomainCliExitCodes.Success;
        });
        return cmd;
    }

    private static Command CreateSandboxWakeCommand(DomainCliContext context)
    {
        string? id = null;
        var json = false;
        var cmd = Leaf("wake", "Explicitly wake a sleeping sandbox.");
        cmd.Add("<id>", "Sandbox id or external id.", v => id = v);
        cmd.Add("json", "Emit JSON output.", v => json = v is not null);
        cmd.Add(async (runCtx, _) =>
        {
            var ct = context.CancellationToken;
            if (string.IsNullOrWhiteSpace(id))
                return WriteError(context, runCtx, "sandbox.id_required", "Argument <id> is required.", DomainCliExitCodes.InvalidArguments, json);

            var result = await context.Backends.Sandboxes.WakeAsync(id.Trim(), ct).ConfigureAwait(false);
            if (!result.IsSuccess)
                return WriteFailure(context, runCtx, result, json);

            if (json)
                return WriteJson(context, runCtx, result.Value, DomainCliJsonContext.Default.SandboxActionResult);

            context.ResolveOut(runCtx).WriteLine(result.Value.Message);
            return DomainCliExitCodes.Success;
        });
        return cmd;
    }

    private static Command CreateSandboxSleepCommand(DomainCliContext context)
    {
        string? id = null;
        var json = false;
        var cmd = Leaf("sleep", "Put a sandbox to sleep (persistent disk continues billing at $0.08/GB-mo).");
        cmd.Add("<id>", "Sandbox id or external id.", v => id = v);
        cmd.Add("json", "Emit JSON output.", v => json = v is not null);
        cmd.Add(async (runCtx, _) =>
        {
            var ct = context.CancellationToken;
            if (string.IsNullOrWhiteSpace(id))
                return WriteError(context, runCtx, "sandbox.id_required", "Argument <id> is required.", DomainCliExitCodes.InvalidArguments, json);

            var result = await context.Backends.Sandboxes.SleepAsync(id.Trim(), ct).ConfigureAwait(false);
            if (!result.IsSuccess)
                return WriteFailure(context, runCtx, result, json);

            if (json)
                return WriteJson(context, runCtx, result.Value, DomainCliJsonContext.Default.SandboxActionResult);

            context.ResolveOut(runCtx).WriteLine(result.Value.Message);
            return DomainCliExitCodes.Success;
        });
        return cmd;
    }

    private static Command CreateSandboxDeleteCommand(DomainCliContext context)
    {
        string? id = null;
        var forceAfterEvacuation = false;
        var json = false;
        var cmd = Leaf("delete", "Delete a sandbox after verified evacuation receipt.");
        cmd.Add("<id>", "Sandbox id.", v => id = v);
        cmd.Add("force-after-evacuation", "Proceed with deletion after verified evacuation receipt.", v => forceAfterEvacuation = v is not null);
        cmd.Add("json", "Emit JSON output.", v => json = v is not null);
        cmd.Add(async (runCtx, _) =>
        {
            var ct = context.CancellationToken;
            if (string.IsNullOrWhiteSpace(id))
                return WriteError(context, runCtx, "sandbox.id_required", "Argument <id> is required.", DomainCliExitCodes.InvalidArguments, json);

            var result = await context.Backends.Sandboxes.DeleteAsync(id.Trim(), forceAfterEvacuation, ct).ConfigureAwait(false);
            if (!result.IsSuccess)
                return WriteFailure(context, runCtx, result, json);

            if (json)
                return WriteJson(context, runCtx, result.Value, DomainCliJsonContext.Default.SandboxActionResult);

            var output = context.ResolveOut(runCtx);
            output.WriteLine(result.Value.Message);
            if (result.Value.RequiresEvacuationReceipt)
                output.WriteLine($"evacuation-receipt: {result.Value.EvacuationReceiptId ?? "required"}");
            return DomainCliExitCodes.Success;
        });
        return cmd;
    }

    private static Command CreateSandboxBudgetCommand(DomainCliContext context)
    {
        var json = false;
        var cmd = Leaf("budget", "Show monthly sandbox budget and storage rate ($0.08/GB-mo).");
        cmd.Add("json", "Emit JSON output.", v => json = v is not null);
        cmd.Add(async (runCtx, _) =>
        {
            var ct = context.CancellationToken;
            var result = await context.Backends.Sandboxes.GetBudgetAsync(ct).ConfigureAwait(false);
            if (!result.IsSuccess)
                return WriteFailure(context, runCtx, result, json);

            if (json)
                return WriteJson(context, runCtx, result.Value, DomainCliJsonContext.Default.SandboxBudgetView);

            var b = result.Value;
            var output = context.ResolveOut(runCtx);
            output.WriteLine($"state: {b.State}");
            output.WriteLine($"budget: ${b.MonthlyBudgetUsd.ToString("0.00", CultureInfo.InvariantCulture)}/mo (soft={b.SoftCapPercent}%, dispatch={b.DispatchCapPercent}%)");
            output.WriteLine($"accrued: ${b.TotalAccruedUsd.ToString("0.00", CultureInfo.InvariantCulture)} | reserved: ${b.ActiveReservedUsd.ToString("0.00", CultureInfo.InvariantCulture)} | projected: ${b.ProjectedUsd.ToString("0.00", CultureInfo.InvariantCulture)}");
            output.WriteLine($"rates: disk=${b.DiskUsdPerGbMonth.ToString("0.00", CultureInfo.InvariantCulture)}/GB-mo, snapshot=${b.SnapshotUsdPerGbMonth.ToString("0.00", CultureInfo.InvariantCulture)}/GB-mo");
            return DomainCliExitCodes.Success;
        });
        return cmd;
    }

    // -----------------------------------------------------------------------
    // 6. image
    // -----------------------------------------------------------------------
    private static Command CreateImageCommand(DomainCliContext context)
    {
        var group = Group("image", "Manage credential-free golden sandbox images and toolchain locks.");
        group.Add(CreateImageListCommand(context));
        group.Add(CreateImageBuildCommand(context));
        group.Add(CreateImagePromoteCommand(context));
        group.Add(CreateImageVerifyLockCommand(context));
        return group;
    }

    private static Command CreateImageListCommand(DomainCliContext context)
    {
        var json = false;
        var cmd = Leaf("list", "List stored golden image snapshots.");
        cmd.Add("data-dir=", "Node data {DIR}.", v => context = context.ForDirectory(v));
        cmd.Add("json", "Emit JSON output.", v => json = v is not null);
        cmd.Add(async (runCtx, _) =>
        {
            var ct = context.CancellationToken;
            var result = await context.Backends.Images.ListAsync(ct).ConfigureAwait(false);
            if (!result.IsSuccess)
                return WriteFailure(context, runCtx, result, json);

            if (json)
                return WriteJson(context, runCtx, result.Value, DomainCliJsonContext.Default.IReadOnlyListImageSnapshotView);

            var output = context.ResolveOut(runCtx);
            foreach (var img in result.Value)
                output.WriteLine($"{img.SnapshotId}\truntime={img.RuntimeType}\tdisk={img.DiskGb}GB\tregion={img.Region}\tcredentialFree={img.CredentialFreeVerified}");

            return DomainCliExitCodes.Success;
        });
        return cmd;
    }

    private static Command CreateImageBuildCommand(DomainCliContext context)
    {
        string? variant = null;
        var dryRun = false;
        var json = false;
        var cmd = Leaf("build", "Build a credential-free golden image (NOE_BUILDER_MODE=1).");
        cmd.Add("variant=", "Image variant: default|vm (required).", v => variant = v);
        cmd.Add("dry-run", "Validate and print build plan without executing.", v => dryRun = v is not null);
        cmd.Add("json", "Emit JSON output.", v => json = v is not null);
        cmd.Add(async (runCtx, _) =>
        {
            var ct = context.CancellationToken;
            if (string.IsNullOrWhiteSpace(variant))
                return WriteError(context, runCtx, "image.variant_required", "Option --variant is required (default|vm).", DomainCliExitCodes.InvalidArguments, json);

            var normalizedVariant = variant.Trim().ToLowerInvariant();
            if (normalizedVariant is not ("default" or "vm"))
                return WriteError(context, runCtx, "image.invalid_variant", $"Invalid variant '{variant}'. Expected default or vm.", DomainCliExitCodes.InvalidArguments, json);

            var result = await context.Backends.Images.BuildAsync(new ImageBuildRequest(normalizedVariant, dryRun), ct).ConfigureAwait(false);
            if (!result.IsSuccess)
                return WriteFailure(context, runCtx, result, json);

            if (json)
                return WriteJson(context, runCtx, result.Value, DomainCliJsonContext.Default.ImageBuildResult);

            var b = result.Value;
            var output = context.ResolveOut(runCtx);
            output.WriteLine($"variant={b.Variant} dryRun={b.DryRun} env={b.BuilderModeEnv} credentialFree={b.CredentialFree}");
            output.WriteLine(b.Message);
            return DomainCliExitCodes.Success;
        });
        return cmd;
    }

    private static Command CreateImagePromoteCommand(DomainCliContext context)
    {
        string? snapshotId = null;
        var json = false;
        var cmd = Leaf("promote", "Promote a verified snapshot as the active golden template.");
        cmd.Add("<snapshotId>", "Snapshot id to promote.", v => snapshotId = v);
        cmd.Add("json", "Emit JSON output.", v => json = v is not null);
        cmd.Add(async (runCtx, _) =>
        {
            var ct = context.CancellationToken;
            if (string.IsNullOrWhiteSpace(snapshotId))
                return WriteError(context, runCtx, "image.snapshot_required", "Argument <snapshotId> is required.", DomainCliExitCodes.InvalidArguments, json);

            var result = await context.Backends.Images.PromoteAsync(snapshotId.Trim(), ct).ConfigureAwait(false);
            if (!result.IsSuccess)
                return WriteFailure(context, runCtx, result, json);

            if (json)
                return WriteJson(context, runCtx, result.Value, DomainCliJsonContext.Default.ImagePromoteResult);

            context.ResolveOut(runCtx).WriteLine(result.Value.Message);
            return DomainCliExitCodes.Success;
        });
        return cmd;
    }

    private static Command CreateImageVerifyLockCommand(DomainCliContext context)
    {
        var json = false;
        var cmd = Leaf("verify-lock", "Verify docker/manifest/toolchain.lock.json.");
        cmd.Add("json", "Emit JSON output.", v => json = v is not null);
        cmd.Add(async (runCtx, _) =>
        {
            var ct = context.CancellationToken;
            var result = await context.Backends.Images.VerifyLockAsync(ct).ConfigureAwait(false);
            if (!result.IsSuccess)
                return WriteFailure(context, runCtx, result, json);

            if (json)
            {
                WriteJson(context, runCtx, result.Value, DomainCliJsonContext.Default.ImageLockVerifyResult);
                return result.Value.Valid ? DomainCliExitCodes.Success : DomainCliExitCodes.Failure;
            }

            var output = context.ResolveOut(runCtx);
            output.WriteLine($"{result.Value.LockPath}: valid={result.Value.Valid} — {result.Value.Message}");
            foreach (var issue in result.Value.Issues)
                output.WriteLine($"  - {issue}");

            return result.Value.Valid ? DomainCliExitCodes.Success : DomainCliExitCodes.Failure;
        });
        return cmd;
    }
}
