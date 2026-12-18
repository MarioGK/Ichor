using System.Text;
using System.Text.Json;
using Microsoft.Extensions.DependencyInjection;
using Noe.Contracts.Sandboxes;
using Noe.Host.Cli.Domain;
using XenoAtom.CommandLine;
using Command = XenoAtom.CommandLine.Command;

namespace Noe.UnitTests.Host;

public sealed class CliDomainTests
{
    private static readonly DateTimeOffset FixedNow = new(2026, 12, 18, 18, 0, 0, TimeSpan.Zero);

    private sealed class Harness
    {
        public StringWriter Out { get; } = new();
        public StringWriter Error { get; } = new();
        public FakeBackends Fakes { get; } = new();

        public async ValueTask<int> RunWithStdinAsync(string stdin, params string[] args)
        {
            var context = new DomainCliContext(
                Fakes.ToRecord(),
                input: new StringReader(stdin),
                output: Out,
                error: Error);
            var runner = new DomainCliRunner(context);
            return await runner.RunAsync(args);
        }

        public ValueTask<int> RunAsync(params string[] args) => RunWithStdinAsync(string.Empty, args);

        public string Stdout => Out.ToString();
        public string Stderr => Error.ToString();
    }

    private sealed class FakeBackends
    {
        public string? CapturedSecretUtf8 { get; private set; }
        public SandboxCreateCliRequest? CapturedSandboxCreate { get; private set; }
        public EventEmitRequest? CapturedEventEmit { get; private set; }
        public int? CapturedShareExpiresDays { get; private set; }
        public LedgerResolveRequest? CapturedLedgerResolve { get; private set; }
        public bool? CapturedDeleteForce { get; private set; }
        public int? CapturedRotateOverlapHours { get; private set; }
        public int? CapturedInviteTtlHours { get; private set; }
        public string? CapturedInviteRole { get; private set; }

        public DomainCliBackends ToRecord() => new(
            new FakeProjectBackend(),
            new FakeSecretBackend(this),
            new FakeMcpBackend(),
            new FakeSkillBackend(),
            new FakeSandboxBackend(this),
            new FakeImageBackend(),
            new FakeEventsBackend(this),
            new FakeLedgerBackend(this),
            new FakeWorkspaceBackend(this),
            new FakeShareBackend(this));

        private sealed class FakeProjectBackend : IProjectCliBackend
        {
            private static readonly ProjectSummary Sample = new(
                "prj_noe", "noe", "Noe", "https://github.com/MarioGK/Noe.git",
                "ws_main", "main", "teal", Archived: false, FixedNow);

            public ValueTask<DomainCliResult<IReadOnlyList<ProjectSummary>>> ListAsync(string? workspace, CancellationToken ct) =>
                ValueTask.FromResult(DomainCliResult<IReadOnlyList<ProjectSummary>>.Ok([Sample]));

            public ValueTask<DomainCliResult<ProjectSummary>> AddAsync(ProjectAddRequest request, CancellationToken ct) =>
                ValueTask.FromResult(DomainCliResult<ProjectSummary>.Ok(
                    Sample with { Slug = request.Slug, Name = request.Name ?? request.Slug, Repository = request.Repo, Accent = request.Accent ?? "teal" }));

            public ValueTask<DomainCliResult<ProjectSummary>> ShowAsync(string slug, CancellationToken ct) =>
                ValueTask.FromResult(DomainCliResult<ProjectSummary>.Ok(Sample with { Slug = slug }));

            public ValueTask<DomainCliResult<ProjectArchiveResult>> ArchiveAsync(string slug, CancellationToken ct) =>
                ValueTask.FromResult(DomainCliResult<ProjectArchiveResult>.Ok(new ProjectArchiveResult(slug, true, $"Archived '{slug}'.")));
        }

        private sealed class FakeSecretBackend(FakeBackends owner) : ISecretCliBackend
        {
            public ValueTask<DomainCliResult<IReadOnlyList<SecretMetadataView>>> ListAsync(string? scope, CancellationToken ct) =>
                ValueTask.FromResult(DomainCliResult<IReadOnlyList<SecretMetadataView>>.Ok([
                    new SecretMetadataView("sec_1", "agent37-api-key", scope ?? "global", null, 3, "vk_2", FixedNow)
                ]));

            public ValueTask<DomainCliResult<SecretWriteConfirmation>> SetAsync(
                string name, string scope, ReadOnlyMemory<byte> value, CancellationToken ct)
            {
                owner.CapturedSecretUtf8 = Encoding.UTF8.GetString(value.Span);
                return ValueTask.FromResult(DomainCliResult<SecretWriteConfirmation>.Ok(
                    new SecretWriteConfirmation("sec_2", name, scope, null, 1, "vk_2", FixedNow)));
            }

            public ValueTask<DomainCliResult<SecretDeleteResult>> DeleteAsync(string name, string? scope, CancellationToken ct) =>
                ValueTask.FromResult(DomainCliResult<SecretDeleteResult>.Ok(new SecretDeleteResult(name, scope ?? "global", true)));

            public ValueTask<DomainCliResult<SecretRotateResult>> RotateAsync(int overlapHours, CancellationToken ct)
            {
                owner.CapturedRotateOverlapHours = overlapHours;
                return ValueTask.FromResult(DomainCliResult<SecretRotateResult>.Ok(
                    new SecretRotateResult("vk_3", overlapHours, $"Rotated to vk_3 ({overlapHours}h overlap).")));
            }

            public ValueTask<DomainCliResult<IReadOnlyList<SecretGrantView>>> ListGrantsAsync(string? sandbox, CancellationToken ct) =>
                ValueTask.FromResult(DomainCliResult<IReadOnlyList<SecretGrantView>>.Ok([
                    new SecretGrantView("gr_1", sandbox ?? "sbx_1", "agent37-api-key", "global", FixedNow.AddHours(6), false)
                ]));

            public ValueTask<DomainCliResult<SecretGrantRevokeResult>> RevokeGrantAsync(string grantId, CancellationToken ct) =>
                ValueTask.FromResult(DomainCliResult<SecretGrantRevokeResult>.Ok(
                    new SecretGrantRevokeResult(grantId, true, $"Revoked '{grantId}'.")));
        }

        private sealed class FakeMcpBackend : IMcpCliBackend
        {
            public ValueTask<DomainCliResult<IReadOnlyList<McpServerView>>> ListAsync(string? scope, CancellationToken ct) =>
                ValueTask.FromResult(DomainCliResult<IReadOnlyList<McpServerView>>.Ok([
                    new McpServerView("mcp_gh", "github", "http", "https://api.github.com/mcp", scope ?? "global", null)
                ]));

            public ValueTask<DomainCliResult<McpServerView>> AddAsync(McpAddRequest request, CancellationToken ct) =>
                ValueTask.FromResult(DomainCliResult<McpServerView>.Ok(
                    new McpServerView($"mcp_{request.Name}", request.Name, request.Transport, request.Target, request.Scope, null)));

            public ValueTask<DomainCliResult<McpRemoveResult>> RemoveAsync(string name, CancellationToken ct) =>
                ValueTask.FromResult(DomainCliResult<McpRemoveResult>.Ok(new McpRemoveResult(name, true)));

            public ValueTask<DomainCliResult<IReadOnlyList<McpHarnessCompatibilityView>>> GetMatrixAsync(CancellationToken ct) =>
                new DefaultMcpCliBackend().GetMatrixAsync(ct);
        }

        private sealed class FakeSkillBackend : ISkillCliBackend
        {
            private static readonly string SampleSha = new('a', 64);

            public ValueTask<DomainCliResult<IReadOnlyList<SkillView>>> ListAsync(string? origin, CancellationToken ct) =>
                ValueTask.FromResult(DomainCliResult<IReadOnlyList<SkillView>>.Ok([
                    new SkillView("sk_1", "review-pr", origin ?? "builtin", SampleSha, "Approved", ["read:repo"])
                ]));

            public ValueTask<DomainCliResult<SkillView>> InstallAsync(SkillInstallRequest request, CancellationToken ct) =>
                ValueTask.FromResult(DomainCliResult<SkillView>.Ok(
                    new SkillView("sk_2", "custom", "repository", SampleSha, request.ApproveShadowing ? "Approved" : "PendingApproval", [])));

            public ValueTask<DomainCliResult<SkillView>> ApproveAsync(SkillApproveRequest request, CancellationToken ct) =>
                ValueTask.FromResult(DomainCliResult<SkillView>.Ok(
                    new SkillView(request.SkillId, "custom", "repository", request.Sha256, "Approved", [])));

            public ValueTask<DomainCliResult<SkillRevokeResult>> RevokeAsync(string skillId, CancellationToken ct) =>
                ValueTask.FromResult(DomainCliResult<SkillRevokeResult>.Ok(new SkillRevokeResult(skillId, true, $"Revoked '{skillId}'.")));

            public ValueTask<DomainCliResult<SkillVerifyReport>> VerifyAsync(CancellationToken ct) =>
                ValueTask.FromResult(DomainCliResult<SkillVerifyReport>.Ok(
                    new SkillVerifyReport(true, 1, 0, [new SkillVerifyEntry("sk_1", "review-pr", SampleSha, true)])));
        }

        private sealed class FakeSandboxBackend(FakeBackends owner) : ISandboxCliBackend
        {
            public ValueTask<DomainCliResult<IReadOnlyList<SandboxView>>> ListAsync(string? pool, CancellationToken ct) =>
                ValueTask.FromResult(DomainCliResult<IReadOnlyList<SandboxView>>.Ok([
                    new SandboxView("sbx_1", "a37_1", pool ?? "default", "default", "us", "4x16", 40, "Sleeping", true, false, null, FixedNow)
                ]));

            public ValueTask<DomainCliResult<SandboxCreateCliResult>> CreateAsync(SandboxCreateCliRequest request, CancellationToken ct)
            {
                owner.CapturedSandboxCreate = request;
                var monthly = Math.Round(request.DiskGb * SandboxDefaults.DiskUsdPerGbMonth, 2, MidpointRounding.AwayFromZero);
                return ValueTask.FromResult(DomainCliResult<SandboxCreateCliResult>.Ok(new SandboxCreateCliResult(
                    "sbx_2", "a37_2", request.Pool, request.Pool == "vm" ? "vm" : "default",
                    request.DiskGb, SandboxDefaults.DiskUsdPerGbMonth, monthly, "Provisioning",
                    AutoSleep: true, AutoWake: false, AutoDeleteSeconds: null,
                    $"${monthly:0.00}/mo ({request.DiskGb} GB @ $0.08/GB-mo)")));
            }

            public ValueTask<DomainCliResult<SandboxActionResult>> WakeAsync(string id, CancellationToken ct) =>
                ValueTask.FromResult(DomainCliResult<SandboxActionResult>.Ok(new SandboxActionResult(id, "wake", "Running", $"Woke '{id}'.")));

            public ValueTask<DomainCliResult<SandboxActionResult>> SleepAsync(string id, CancellationToken ct) =>
                ValueTask.FromResult(DomainCliResult<SandboxActionResult>.Ok(new SandboxActionResult(id, "sleep", "Sleeping", $"Slept '{id}'.")));

            public ValueTask<DomainCliResult<SandboxActionResult>> DeleteAsync(string id, bool forceAfterEvacuation, CancellationToken ct)
            {
                owner.CapturedDeleteForce = forceAfterEvacuation;
                if (!forceAfterEvacuation)
                {
                    return ValueTask.FromResult(DomainCliResult<SandboxActionResult>.PolicyDenied(
                        "sandbox.evacuation_receipt_required",
                        $"Evacuation receipt required before deleting '{id}'. Re-run with --force-after-evacuation."));
                }

                return ValueTask.FromResult(DomainCliResult<SandboxActionResult>.Ok(
                    new SandboxActionResult(id, "delete", "Deleted", $"Deleted '{id}'.", true, "rcpt_42")));
            }

            public ValueTask<DomainCliResult<SandboxBudgetView>> GetBudgetAsync(CancellationToken ct) =>
                ValueTask.FromResult(DomainCliResult<SandboxBudgetView>.Ok(new SandboxBudgetView(
                    FixedNow.AddDays(-10), FixedNow.AddDays(20), 60m, 80, 100,
                    SandboxDefaults.DiskUsdPerGbMonth, SandboxDefaults.SnapshotUsdPerGbMonth,
                    12.50m, 3.00m, 15.50m, 44.50m, "Nominal")));
        }

        private sealed class FakeImageBackend : IImageCliBackend
        {
            public ValueTask<DomainCliResult<IReadOnlyList<ImageSnapshotView>>> ListAsync(CancellationToken ct) =>
                ValueTask.FromResult(DomainCliResult<IReadOnlyList<ImageSnapshotView>>.Ok([
                    new ImageSnapshotView("snap_1", "a37_b1", "Filesystem", "default", "us", 40, 8_000_000_000, 0.64m, "abc", true, FixedNow)
                ]));

            public ValueTask<DomainCliResult<ImageBuildResult>> BuildAsync(ImageBuildRequest request, CancellationToken ct) =>
                ValueTask.FromResult(DomainCliResult<ImageBuildResult>.Ok(new ImageBuildResult(
                    request.Variant, request.DryRun, "NOE_BUILDER_MODE=1", true,
                    request.DryRun ? null : "snap_new",
                    $"Built {request.Variant} with NOE_BUILDER_MODE=1 (dryRun={request.DryRun}).")));

            public ValueTask<DomainCliResult<ImagePromoteResult>> PromoteAsync(string snapshotId, CancellationToken ct) =>
                ValueTask.FromResult(DomainCliResult<ImagePromoteResult>.Ok(new ImagePromoteResult(snapshotId, true, $"Promoted '{snapshotId}'.")));

            public ValueTask<DomainCliResult<ImageLockVerifyResult>> VerifyLockAsync(CancellationToken ct) =>
                ValueTask.FromResult(DomainCliResult<ImageLockVerifyResult>.Ok(
                    new ImageLockVerifyResult(true, "docker/manifest/toolchain.lock.json", "Lock valid.", [])));
        }

        private sealed class FakeEventsBackend(FakeBackends owner) : IEventsCliBackend
        {
            public ValueTask<DomainCliResult<EventCatalogView>> GetCatalogAsync(CancellationToken ct) =>
                new DefaultEventsCliBackend().GetCatalogAsync(ct);

            public ValueTask<DomainCliResult<IReadOnlyList<EventHandlerView>>> ListHandlersAsync(string? project, CancellationToken ct) =>
                ValueTask.FromResult(DomainCliResult<IReadOnlyList<EventHandlerView>>.Ok([
                    new EventHandlerView("hdl_1", "notify", project ?? "prj_noe", ["pr.merged"], true, 0)
                ]));

            public ValueTask<DomainCliResult<EventEmitResult>> EmitAsync(EventEmitRequest request, CancellationToken ct)
            {
                owner.CapturedEventEmit = request;
                return ValueTask.FromResult(DomainCliResult<EventEmitResult>.Ok(
                    new EventEmitResult("evt_9", request.EventType, "React", true, $"Emitted '{request.EventType}'.")));
            }

            public ValueTask<DomainCliResult<EventReplayResult>> ReplayAsync(string eventId, bool dryRun, CancellationToken ct) =>
                ValueTask.FromResult(DomainCliResult<EventReplayResult>.Ok(
                    new EventReplayResult(eventId, dryRun, 2, $"Replayed '{eventId}' (dryRun={dryRun}).")));

            public ValueTask<DomainCliResult<IReadOnlyList<EventRunView>>> ListRunsAsync(string? handler, int limit, CancellationToken ct) =>
                ValueTask.FromResult(DomainCliResult<IReadOnlyList<EventRunView>>.Ok([
                    new EventRunView("run_1", "evt_9", handler ?? "hdl_1", "custom.deploy", "Succeeded", FixedNow, FixedNow, null)
                ]));
        }

        private sealed class FakeLedgerBackend(FakeBackends owner) : ILedgerCliBackend
        {
            private static readonly LedgerEffectView Sample = new(
                "eff_1", "ik_1", "github.merge", "OutcomeUnknown", 3, 3, 1,
                "prj_noe", "corr_1", "timeout", null, FixedNow, FixedNow);

            public ValueTask<DomainCliResult<IReadOnlyList<LedgerEffectView>>> ListEffectsAsync(string? status, int limit, CancellationToken ct) =>
                ValueTask.FromResult(DomainCliResult<IReadOnlyList<LedgerEffectView>>.Ok([Sample]));

            public ValueTask<DomainCliResult<LedgerEffectView>> ShowEffectAsync(string effectId, CancellationToken ct) =>
                ValueTask.FromResult(DomainCliResult<LedgerEffectView>.Ok(Sample with { EffectId = effectId }));

            public ValueTask<DomainCliResult<IReadOnlyList<LedgerEffectView>>> ListQuarantinedAsync(CancellationToken ct) =>
                ValueTask.FromResult(DomainCliResult<IReadOnlyList<LedgerEffectView>>.Ok([Sample]));

            public ValueTask<DomainCliResult<LedgerResolveResult>> ResolveAsync(LedgerResolveRequest request, CancellationToken ct)
            {
                owner.CapturedLedgerResolve = request;
                var newState = request.Outcome == "succeeded" ? "Confirmed" : "Failed";
                return ValueTask.FromResult(DomainCliResult<LedgerResolveResult>.Ok(
                    new LedgerResolveResult(request.EffectId, "OutcomeUnknown", newState, request.Outcome, request.Reason)));
            }
        }

        private sealed class FakeWorkspaceBackend(FakeBackends owner) : IWorkspaceCliBackend
        {
            public ValueTask<DomainCliResult<IReadOnlyList<WorkspaceView>>> ListAsync(CancellationToken ct) =>
                ValueTask.FromResult(DomainCliResult<IReadOnlyList<WorkspaceView>>.Ok([
                    new WorkspaceView("ws_main", "Home", "usr_1", "teal", FixedNow)
                ]));

            public ValueTask<DomainCliResult<WorkspaceView>> CreateAsync(string name, CancellationToken ct) =>
                ValueTask.FromResult(DomainCliResult<WorkspaceView>.Ok(
                    new WorkspaceView("ws_new", name, "usr_1", "teal", FixedNow)));

            public ValueTask<DomainCliResult<IReadOnlyList<WorkspaceMemberView>>> ListMembersAsync(string? workspace, CancellationToken ct) =>
                ValueTask.FromResult(DomainCliResult<IReadOnlyList<WorkspaceMemberView>>.Ok([
                    new WorkspaceMemberView(workspace ?? "ws_main", "usr_1", "owner", null, FixedNow, null)
                ]));

            public ValueTask<DomainCliResult<WorkspaceInviteResult>> InviteAsync(string role, int ttlHours, CancellationToken ct)
            {
                owner.CapturedInviteRole = role;
                owner.CapturedInviteTtlHours = ttlHours;
                var stepUp = role == "owner";
                return ValueTask.FromResult(DomainCliResult<WorkspaceInviteResult>.Ok(new WorkspaceInviteResult(
                    "inv_1", "ws_main", role, ttlHours, FixedNow.AddHours(ttlHours), "tok_once", stepUp,
                    stepUp ? "Owner invite requires step-up." : "Share once.")));
            }

            public ValueTask<DomainCliResult<WorkspaceMemberRevokeResult>> RevokeMemberAsync(string userId, CancellationToken ct) =>
                ValueTask.FromResult(DomainCliResult<WorkspaceMemberRevokeResult>.Ok(
                    new WorkspaceMemberRevokeResult(userId, true, $"Removed '{userId}'.")));
        }

        private sealed class FakeShareBackend(FakeBackends owner) : IShareCliBackend
        {
            public ValueTask<DomainCliResult<IReadOnlyList<ShareSnapshotView>>> ListAsync(CancellationToken ct) =>
                ValueTask.FromResult(DomainCliResult<IReadOnlyList<ShareSnapshotView>>.Ok([
                    new ShareSnapshotView("shr_1", "ws_main", "ThreadExcerpt", "thr_1", false, 2, FixedNow.AddDays(14), null)
                ]));

            public ValueTask<DomainCliResult<ShareCreateResult>> CreateAsync(string threadId, int expiresDays, CancellationToken ct)
            {
                owner.CapturedShareExpiresDays = expiresDays;
                var expires = FixedNow.AddDays(expiresDays);
                return ValueTask.FromResult(DomainCliResult<ShareCreateResult>.Ok(new ShareCreateResult(
                    "shr_2", threadId, "/s/abc123", expiresDays, expires, false, "no-store",
                    "Read-only snapshot shown once. Served with Cache-Control: no-store.")));
            }

            public ValueTask<DomainCliResult<ShareRevokeResult>> RevokeAsync(string shareId, CancellationToken ct) =>
                ValueTask.FromResult(DomainCliResult<ShareRevokeResult>.Ok(
                    new ShareRevokeResult(shareId, true, $"Revoked '{shareId}'.")));
        }
    }

    // -----------------------------------------------------------------------
    // 1. project
    // -----------------------------------------------------------------------
    [Fact]
    public async Task ProjectCommands_TextAndJson_Work()
    {
        var h = new Harness();
        Assert.Equal(0, await h.RunAsync("project", "list"));
        Assert.Contains("noe", h.Stdout);

        h = new Harness();
        Assert.Equal(0, await h.RunAsync("project", "list", "--workspace", "ws_main", "--json"));
        using var listDoc = JsonDocument.Parse(h.Stdout);
        Assert.Equal("noe", listDoc.RootElement[0].GetProperty("slug").GetString());

        h = new Harness();
        Assert.Equal(0, await h.RunAsync("project", "add", "--repo", "https://example.com/r.git", "--slug", "demo", "--name", "Demo", "--accent", "blue", "--json"));
        using var addDoc = JsonDocument.Parse(h.Stdout);
        Assert.Equal("demo", addDoc.RootElement.GetProperty("slug").GetString());

        h = new Harness();
        Assert.Equal(0, await h.RunAsync("project", "show", "demo"));
        Assert.Contains("slug: demo", h.Stdout);

        h = new Harness();
        Assert.Equal(0, await h.RunAsync("project", "archive", "demo", "--json"));
        Assert.Contains("\"archived\": true", h.Stdout);
    }

    // -----------------------------------------------------------------------
    // 2. secret (SECURITY invariants!)
    // -----------------------------------------------------------------------
    [Fact]
    public async Task SecretSet_ReadsFromStdin_NeverEchoesValue_AndRejectsValueFlag()
    {
        const string sentinelSecret = "sk-super-secret-do-not-leak-9f8e7d";

        var h = new Harness();
        var exit = await h.RunWithStdinAsync($"{sentinelSecret}\n", "secret", "set", "openai-api-key", "--scope", "global", "--value-stdin", "--json");
        Assert.Equal(0, exit);
        Assert.Equal(sentinelSecret, h.Fakes.CapturedSecretUtf8);
        Assert.DoesNotContain(sentinelSecret, h.Stdout);
        Assert.DoesNotContain(sentinelSecret, h.Stderr);

        using var doc = JsonDocument.Parse(h.Stdout);
        Assert.Equal("openai-api-key", doc.RootElement.GetProperty("name").GetString());
        Assert.False(doc.RootElement.TryGetProperty("value", out _));

        // Reject --value argv flag!
        var bad = new Harness();
        var badExit = await bad.RunAsync("secret", "set", "openai-api-key", "--value", sentinelSecret);
        Assert.Equal(DomainCliExitCodes.InvalidArguments, badExit);
        Assert.Null(bad.Fakes.CapturedSecretUtf8);
        Assert.DoesNotContain(sentinelSecret, bad.Stdout);
    }

    [Fact]
    public async Task SecretList_MetadataOnly_AndDeleteRequiresConfirm_AndRotateGrantsWork()
    {
        var h = new Harness();
        Assert.Equal(0, await h.RunAsync("secret", "list", "--scope", "global", "--json"));
        using var doc = JsonDocument.Parse(h.Stdout);
        var entry = doc.RootElement[0];
        Assert.Equal("agent37-api-key", entry.GetProperty("name").GetString());
        Assert.False(entry.TryGetProperty("value", out _));
        Assert.False(entry.TryGetProperty("plaintext", out _));

        h = new Harness();
        Assert.Equal(2, await h.RunAsync("secret", "delete", "agent37-api-key"));
        h = new Harness();
        Assert.Equal(0, await h.RunAsync("secret", "delete", "agent37-api-key", "--confirm"));

        h = new Harness();
        Assert.Equal(0, await h.RunAsync("secret", "rotate", "--overlap-hours", "48", "--json"));
        Assert.Equal(48, h.Fakes.CapturedRotateOverlapHours);

        h = new Harness();
        Assert.Equal(0, await h.RunAsync("secret", "grants", "--sandbox", "sbx_1"));
        Assert.Contains("gr_1", h.Stdout);

        h = new Harness();
        Assert.Equal(0, await h.RunAsync("secret", "revoke-grant", "gr_1", "--json"));
        Assert.Contains("\"revoked\": true", h.Stdout);
    }

    // -----------------------------------------------------------------------
    // 3. mcp
    // -----------------------------------------------------------------------
    [Fact]
    public async Task McpCommands_IncludingSevenHarnessMatrix_Work()
    {
        var h = new Harness();
        Assert.Equal(0, await h.RunAsync("mcp", "list"));
        Assert.Contains("github", h.Stdout);

        h = new Harness();
        Assert.Equal(0, await h.RunAsync("mcp", "add", "--name", "docs", "--transport", "stdio", "--target", "npx docs-mcp", "--scope", "global", "--json"));
        Assert.Contains("\"transport\": \"stdio\"", h.Stdout);

        h = new Harness();
        Assert.Equal(2, await h.RunAsync("mcp", "add", "--name", "bad", "--transport", "grpc", "--target", "localhost"));

        h = new Harness();
        Assert.Equal(0, await h.RunAsync("mcp", "remove", "docs"));

        h = new Harness();
        Assert.Equal(0, await h.RunAsync("mcp", "matrix", "--json"));
        using var doc = JsonDocument.Parse(h.Stdout);
        Assert.Equal(7, doc.RootElement.GetArrayLength());
    }

    // -----------------------------------------------------------------------
    // 4. skill
    // -----------------------------------------------------------------------
    [Fact]
    public async Task SkillCommands_ValidateSha256_Work()
    {
        var sha = new string('b', 64);
        var h = new Harness();
        Assert.Equal(0, await h.RunAsync("skill", "list", "--json"));
        Assert.Contains("review-pr", h.Stdout);

        h = new Harness();
        Assert.Equal(0, await h.RunAsync("skill", "install", "./skills/custom", "--approve-shadowing", "--json"));
        Assert.Contains("Approved", h.Stdout);

        h = new Harness();
        Assert.Equal(2, await h.RunAsync("skill", "approve", "sk_2", "--sha256", "not-a-digest"));

        h = new Harness();
        Assert.Equal(0, await h.RunAsync("skill", "approve", "sk_2", "--sha256", sha, "--json"));
        Assert.Contains(sha, h.Stdout);

        h = new Harness();
        Assert.Equal(0, await h.RunAsync("skill", "revoke", "sk_2"));

        h = new Harness();
        Assert.Equal(0, await h.RunAsync("skill", "verify", "--json"));
        Assert.Contains("\"allValid\": true", h.Stdout);
    }

    // -----------------------------------------------------------------------
    // 5. sandbox (Agent 37 invariants!)
    // -----------------------------------------------------------------------
    [Fact]
    public async Task SandboxCreate_Defaults40Gb_RejectsVmOver100Gb_AndShowsEightCentsRate()
    {
        var h = new Harness();
        Assert.Equal(0, await h.RunAsync("sandbox", "create", "--pool", "default"));
        Assert.NotNull(h.Fakes.CapturedSandboxCreate);
        Assert.Equal(40, h.Fakes.CapturedSandboxCreate!.DiskGb);
        Assert.Contains("$0.08/GB-mo", h.Stdout);
        Assert.Contains("$3.20/mo", h.Stdout);
        Assert.DoesNotContain("$0.09", h.Stdout);

        h = new Harness();
        Assert.Equal(0, await h.RunAsync("sandbox", "create", "--pool", "vm", "--disk-gb", "100", "--json"));
        Assert.Equal(100, h.Fakes.CapturedSandboxCreate!.DiskGb);
        Assert.DoesNotContain("0.09", h.Stdout);

        h = new Harness();
        Assert.Equal(2, await h.RunAsync("sandbox", "create", "--pool", "vm", "--disk-gb", "101", "--json"));
        Assert.Contains("vm_disk_limit_exceeded", h.Stderr);
    }

    [Fact]
    public async Task SandboxLifecycle_DeleteRequiresEvacuation_AndBudgetWorks()
    {
        var h = new Harness();
        Assert.Equal(0, await h.RunAsync("sandbox", "list", "--pool", "default"));
        Assert.Contains("sbx_1", h.Stdout);

        h = new Harness();
        Assert.Equal(0, await h.RunAsync("sandbox", "wake", "sbx_1"));

        h = new Harness();
        Assert.Equal(0, await h.RunAsync("sandbox", "sleep", "sbx_1"));

        h = new Harness();
        Assert.Equal(2, await h.RunAsync("sandbox", "delete", "sbx_1"));
        Assert.Contains("Evacuation receipt", h.Stderr);

        h = new Harness();
        Assert.Equal(0, await h.RunAsync("sandbox", "delete", "sbx_1", "--force-after-evacuation", "--json"));
        Assert.True(h.Fakes.CapturedDeleteForce);
        Assert.Contains("rcpt_42", h.Stdout);

        h = new Harness();
        Assert.Equal(0, await h.RunAsync("sandbox", "budget", "--json"));
        Assert.Contains("0.08", h.Stdout);
        Assert.DoesNotContain("0.09", h.Stdout);
    }

    // -----------------------------------------------------------------------
    // 6. image
    // -----------------------------------------------------------------------
    [Fact]
    public async Task ImageCommands_BuildPrintsBuilderMode_Work()
    {
        var h = new Harness();
        Assert.Equal(0, await h.RunAsync("image", "list", "--json"));
        Assert.Contains("snap_1", h.Stdout);

        h = new Harness();
        Assert.Equal(0, await h.RunAsync("image", "build", "--variant", "default", "--dry-run"));
        Assert.Contains("NOE_BUILDER_MODE=1", h.Stdout);

        h = new Harness();
        Assert.Equal(0, await h.RunAsync("image", "promote", "snap_1", "--json"));
        Assert.Contains("\"promoted\": true", h.Stdout);

        h = new Harness();
        Assert.Equal(0, await h.RunAsync("image", "verify-lock", "--json"));
        Assert.Contains("\"valid\": true", h.Stdout);
    }

    // -----------------------------------------------------------------------
    // 7. events (custom.* only, ZERO user-cron!)
    // -----------------------------------------------------------------------
    [Theory]
    [InlineData("pr.opened")]
    [InlineData("pr.created")]
    [InlineData("cron.daily")]
    [InlineData("schedule.nightly")]
    [InlineData("custom.cron.daily")]
    [InlineData("custom.schedule.hourly")]
    public async Task EventsEmit_RejectsNonCustomAndCronTypes(string eventType)
    {
        var h = new Harness();
        var exit = await h.RunAsync("events", "emit", eventType, "--json");
        Assert.Equal(DomainCliExitCodes.InvalidArguments, exit);
        Assert.Null(h.Fakes.CapturedEventEmit);
    }

    [Fact]
    public async Task EventsCommands_AllowCustomEmit_AndRegisterNoCronOrSchedule()
    {
        var h = new Harness();
        Assert.Equal(0, await h.RunAsync("events", "catalog", "--json"));
        Assert.Contains("pr.created", h.Stdout);

        h = new Harness();
        Assert.Equal(0, await h.RunAsync("events", "handlers", "--project", "prj_noe"));
        Assert.Contains("hdl_1", h.Stdout);

        h = new Harness();
        Assert.Equal(0, await h.RunWithStdinAsync("{\"env\":\"prod\"}", "events", "emit", "custom.deploy.done", "--payload-stdin", "--json"));
        Assert.Equal("custom.deploy.done", h.Fakes.CapturedEventEmit?.EventType);

        h = new Harness();
        Assert.Equal(0, await h.RunAsync("events", "replay", "evt_9", "--dry-run"));
        Assert.Contains("evt_9", h.Stdout);

        h = new Harness();
        Assert.Equal(0, await h.RunAsync("events", "runs", "--limit", "5", "--json"));
        Assert.Contains("run_1", h.Stdout);

        // Verify ZERO cron/schedule commands exist anywhere in the command tree.
        var root = new CommandApp("noe", "test");
        DomainCliCommandGroup.RegisterAll(root, new DomainCliContext(h.Fakes.ToRecord(), TextReader.Null, TextWriter.Null, TextWriter.Null));
        var names = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        CollectCommandNames(root, names);
        Assert.DoesNotContain("cron", names);
        Assert.DoesNotContain("schedule", names);
        Assert.DoesNotContain("scheduled", names);
    }

    // -----------------------------------------------------------------------
    // 8. ledger
    // -----------------------------------------------------------------------
    [Fact]
    public async Task LedgerCommands_ResolveRequiresReasonAndValidOutcome()
    {
        var h = new Harness();
        Assert.Equal(0, await h.RunAsync("ledger", "effects", "--status", "OutcomeUnknown", "--limit", "10", "--json"));
        Assert.Contains("eff_1", h.Stdout);

        h = new Harness();
        Assert.Equal(0, await h.RunAsync("ledger", "show", "eff_1"));
        Assert.Contains("kind: github.merge", h.Stdout);

        h = new Harness();
        Assert.Equal(0, await h.RunAsync("ledger", "quarantined", "--json"));
        Assert.Contains("OutcomeUnknown", h.Stdout);

        h = new Harness();
        Assert.Equal(2, await h.RunAsync("ledger", "resolve", "eff_1", "--outcome", "succeeded"));
        h = new Harness();
        Assert.Equal(2, await h.RunAsync("ledger", "resolve", "eff_1", "--outcome", "maybe", "--reason", "nope"));

        h = new Harness();
        Assert.Equal(0, await h.RunAsync("ledger", "resolve", "eff_1", "--outcome", "succeeded", "--reason", "confirmed on GitHub", "--json"));
        Assert.Equal("succeeded", h.Fakes.CapturedLedgerResolve?.Outcome);
        Assert.Equal("confirmed on GitHub", h.Fakes.CapturedLedgerResolve?.Reason);
    }

    // -----------------------------------------------------------------------
    // 9. workspace
    // -----------------------------------------------------------------------
    [Fact]
    public async Task WorkspaceCommands_OwnerInviteNotesStepUp()
    {
        var h = new Harness();
        Assert.Equal(0, await h.RunAsync("workspace", "list", "--json"));
        Assert.Contains("ws_main", h.Stdout);

        h = new Harness();
        Assert.Equal(0, await h.RunAsync("workspace", "create", "--name", "Team"));
        Assert.Contains("Team", h.Stdout);

        h = new Harness();
        Assert.Equal(0, await h.RunAsync("workspace", "members", "--workspace", "ws_main", "--json"));
        Assert.Contains("usr_1", h.Stdout);

        h = new Harness();
        Assert.Equal(0, await h.RunAsync("workspace", "invite", "--role", "owner", "--ttl-hours", "24"));
        Assert.Equal("owner", h.Fakes.CapturedInviteRole);
        Assert.Equal(24, h.Fakes.CapturedInviteTtlHours);
        Assert.Contains("step-up", h.Stdout);

        h = new Harness();
        Assert.Equal(0, await h.RunAsync("workspace", "revoke-member", "usr_2", "--json"));
        Assert.Contains("\"revoked\": true", h.Stdout);
    }

    // -----------------------------------------------------------------------
    // 10. share (<= 90 days invariant!)
    // -----------------------------------------------------------------------
    [Fact]
    public async Task ShareCreate_DefaultsTo14Days_AndRejectsOver90Days()
    {
        var h = new Harness();
        Assert.Equal(0, await h.RunAsync("share", "list", "--json"));
        Assert.Contains("shr_1", h.Stdout);

        h = new Harness();
        Assert.Equal(0, await h.RunAsync("share", "create", "--thread", "thr_42"));
        Assert.Equal(14, h.Fakes.CapturedShareExpiresDays);
        Assert.Contains("/s/", h.Stdout);
        Assert.Contains("no-store", h.Stdout);

        h = new Harness();
        Assert.Equal(2, await h.RunAsync("share", "create", "--thread", "thr_42", "--expires-days", "91", "--json"));
        Assert.Contains("expiry_out_of_range", h.Stderr);

        h = new Harness();
        Assert.Equal(0, await h.RunAsync("share", "revoke", "shr_2", "--json"));
        Assert.Contains("\"revoked\": true", h.Stdout);
    }

    // -----------------------------------------------------------------------
    // DI registration & help parsing
    // -----------------------------------------------------------------------
    [Fact]
    public async Task DiRegistration_RegistersAllGroupsAndReturnsNotConfiguredWithoutRuntimeServices()
    {
        var services = new ServiceCollection();
        services.AddNoeDomainCli();
        await using var sp = services.BuildServiceProvider();

        var runner = sp.GetRequiredService<DomainCliRunner>();
        Assert.NotNull(runner);

        var outWriter = new StringWriter();
        var errWriter = new StringWriter();
        var ctx = new DomainCliContext(sp.GetRequiredService<DomainCliBackends>(), TextReader.Null, outWriter, errWriter);
        var helpRunner = new DomainCliRunner(ctx);

        Assert.Equal(0, await helpRunner.RunAsync(["--help"]));
        var help = outWriter.ToString();
        foreach (var group in new[] { "project", "secret", "mcp", "skill", "sandbox", "image", "events", "ledger", "workspace", "share" })
        {
            Assert.Contains(group, help);
        }

        // Unmounted runtime service returns exit code 2 (NotConfigured)
        var unmountedErr = new StringWriter();
        var unmountedRunner = new DomainCliRunner(new DomainCliContext(sp.GetRequiredService<DomainCliBackends>(), TextReader.Null, TextWriter.Null, unmountedErr));
        Assert.Equal(2, await unmountedRunner.RunAsync(["project", "list", "--json"]));
        Assert.Contains("service.not_configured", unmountedErr.ToString());
    }

    private static void CollectCommandNames(Command command, HashSet<string> names)
    {
        names.Add(command.Name);
        foreach (var sub in command.SubCommands.Values)
        {
            CollectCommandNames(sub, names);
        }
    }
}
