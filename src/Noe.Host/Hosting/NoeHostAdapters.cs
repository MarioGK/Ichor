using System.Runtime.CompilerServices;
using System.Text;
using Noe.Abstractions.Policy;
using Noe.Abstractions.Queues;
using Noe.Abstractions.Sandboxes;
using Noe.Agents.Orchestration;
using Noe.Abstractions.Ui;
using Noe.Compaction.Background;
using Noe.Compaction.Claude;
using Noe.Compaction.Handoff;
using Noe.Compaction.Transfer;
using Noe.Contracts.Events;
using Noe.Contracts.Mesh;
using Noe.Contracts.Policy;
using Noe.Contracts.Providers;
using Noe.Contracts.Queues;
using Noe.Contracts.Sandboxes;
using Noe.Contracts.Ui;
using Noe.Data.Journals;
using Noe.Execution.Admission;
using Noe.Execution.Events;
using Noe.GitHub.Ingress;
using Noe.GitHub.Merge;
using Noe.Host.Config;
using Noe.Identity.Multiplayer;
using Noe.Identity.Shares;
using Noe.Mesh.Oplog;
using Noe.Mesh.Transport;
using Noe.Primitives;
using Noe.Providers.Claude.Compaction;
using Noe.Queues.Stream;
using Noe.Sandboxes.Lifecycle;
using Noe.Secrets.Service;
using Noe.Web.Projections.Live;
using Noe.Web.Streaming;

namespace Noe.Host.Hosting;

/// <summary>Rebuilds the project instructions and open mission checklist for each compaction.</summary>
internal sealed class ProjectBotMemoryProvider(BotIntelligenceService bots, INoeWorkboardService workboard)
{
    public async Task<string> ReadAsync(WorkspaceId workspace, ProjectId project, CancellationToken ct)
    {
        // Background compaction has no user session. Only request a read-only digest in the supplied workspace.
        var viewer = new ViewerContext(new UserId("project-bot"), "Project Bot", "project-bot", workspace, WorkspaceRole.Viewer);
        var digest = await workboard.BuildBotDigestAsync(viewer, project, ct).ConfigureAwait(false);
        return digest is null ? string.Empty : $"{bots.BuildPromptContext(workspace, project).TrimEnd()}\n\n{digest.DigestMarkdown}";
    }
}

/// <summary>Reports the committed head of the SQLite <c>noe-stream.db</c> event stream to the web layer.</summary>
public sealed class SqliteEventStreamPositionAdapter(SqliteEventStream stream) : INoeStreamPosition
{
    private readonly SqliteEventStream _stream = stream ?? throw new ArgumentNullException(nameof(stream));

    public long HeadSeq => _stream.HeadSeq;
}

/// <summary>
/// Projects committed sandbox lifecycle state into the mesh reconnect checker. Only the in-memory checker accepts
/// writes; any other registered checker owns its own state, so the observer leaves it untouched.
/// </summary>
public sealed class SandboxPeerStateObserverAdapter(IPeerStateChecker checker) : ISandboxPeerStateObserver
{
    private readonly IPeerStateChecker _checker = checker ?? throw new ArgumentNullException(nameof(checker));

    public void OnPeerStateChanged(PeerId peer, PeerConnectionState state)
    {
        if (_checker is InMemoryPeerStateChecker inMemory)
        {
            inMemory.SetPeerState(peer, state);
        }
    }
}

/// <summary>
/// Redacts share-snapshot content with the vault's registered secret masks. Every call takes a fresh
/// <see cref="VaultService.CreateSnapshotMasker"/> so cross-chunk state never leaks between fields.
/// </summary>
public sealed class VaultServiceSecretRedactor : ISecretRedactor
{
    private readonly DelegateSecretRedactor _inner;

    public VaultServiceSecretRedactor(VaultService vault)
    {
        ArgumentNullException.ThrowIfNull(vault);
        Vault = vault;
        _inner = new DelegateSecretRedactor(vault.CreateSnapshotMasker);
    }

    public VaultService Vault { get; }

    public bool IsConfigured => true;

    public ValueTask<string> RedactAsync(string input, CancellationToken ct) => _inner.RedactAsync(input, ct);
}

/// <summary>
/// The share-snapshot redactor of a node without a vault. It is not <see cref="ISecretRedactor.IsConfigured"/>, so
/// <see cref="ShareSnapshotFreezer"/> refuses to freeze, and it throws if anything calls it anyway: content is never
/// published unredacted (unlike <see cref="NoOpSecretRedactor"/>, which returns its input).
/// </summary>
public sealed class UnconfiguredSecretRedactor : ISecretRedactor
{
    public const string Message = "Vault is not configured; refusing to freeze unredacted share snapshot.";

    public static UnconfiguredSecretRedactor Instance { get; } = new();

    public bool IsConfigured => false;

    public ValueTask<string> RedactAsync(string input, CancellationToken ct) => throw new InvalidOperationException(Message);
}

internal sealed class UnconfiguredVaultHealthProbe : IVaultHealthProbe
{
    public bool IsReady => false;
}

/// <summary>Resolve instance secrets on use so onboarding and rotation work after host startup.</summary>
internal sealed class VaultIntegrationSecrets(NoeConfig config, IVaultService? vault = null)
    : IGitHubWebhookSecretSource, IGitHubAppPrivateKeySource
{
    public async ValueTask<IReadOnlyList<byte[]>> GetSecretsAsync(CancellationToken ct)
    {
        var secret = await ReadAsync(config.GitHub.WebhookSecret ?? "GITHUB_WEBHOOK_SECRET", bytes => bytes.ToArray(), ct);
        return secret is { Length: > 0 } ? [secret] : [];
    }

    public async ValueTask<string> GetPrivateKeyPemAsync(CancellationToken ct) =>
        await ReadAsync(config.GitHub.PrivateKeySecret ?? "GITHUB_APP_PRIVATE_KEY", Encoding.UTF8.GetString, ct)
            is { Length: > 0 } pem ? pem : throw new GitHubAppAuthenticationException("GitHub App private key is not configured.");

    // Agent37ClientOptions accepts a synchronous, per-request key provider.
    public string GetAgent37Key()
    {
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(3));
        return ReadAsync("AGENT37_MANAGEMENT_TOKEN", Encoding.UTF8.GetString, timeout.Token)
            .AsTask().WaitAsync(timeout.Token).GetAwaiter().GetResult() ?? string.Empty;
    }

    private async ValueTask<T?> ReadAsync<T>(string name, Func<ReadOnlySpan<byte>, T> decode, CancellationToken ct) where T : class
    {
        if (vault is null) return null;
        var actor = new Principal(PrincipalKind.System);
        var entries = await vault.ListAsync(actor, SecretScope.Global, null, ct);
        if (!entries.IsSuccess || entries.Value.FirstOrDefault(m => m.Name == name) is not { } key) return null;
        T? value = null;
        var read = await vault.ReadAsync(actor, key.Scope, key.ScopeId, key.SecretId, bytes => value = decode(bytes), ct);
        return read.IsSuccess ? value : null;
    }
}

/// <summary>
/// Exposes <see cref="ClaudeCompactionBridge"/> to the Claude Code provider through
/// <see cref="IClaudeTranscriptCompactionSeam"/>, with the exact CLI-version allowlist the bridge was built with.
/// </summary>
public sealed class ClaudeTranscriptCompactionSeamAdapter : IClaudeTranscriptCompactionSeam
{
    private readonly ClaudeCompactionBridge _bridge;
    private readonly IClaudeSessionPointers _pointers;

    /// <param name="bridge">The transcript bridge.</param>
    /// <param name="pointers">Durable, owner-epoch-fenced native session pointers.</param>
    /// <param name="verifiedCliVersions">The same allowlist that was passed to <paramref name="bridge"/>.</param>
    public ClaudeTranscriptCompactionSeamAdapter(
        ClaudeCompactionBridge bridge,
        IClaudeSessionPointers pointers,
        IEnumerable<string> verifiedCliVersions)
    {
        ArgumentNullException.ThrowIfNull(bridge);
        ArgumentNullException.ThrowIfNull(pointers);
        ArgumentNullException.ThrowIfNull(verifiedCliVersions);
        _bridge = bridge;
        _pointers = pointers;
        VerifiedCliVersions = verifiedCliVersions.ToHashSet(StringComparer.Ordinal);
    }

    public IReadOnlyCollection<string> VerifiedCliVersions { get; }

    public ClaudeSeamResult<ClaudeTranscriptFork> Prepare(string cliVersion, ThreadId threadId, OwnerEpoch ownerEpoch,
        Guid sourceSessionId, Guid? copySessionId)
    {
        var result = _bridge.Prepare(cliVersion, threadId, ownerEpoch, sourceSessionId, copySessionId);
        return result is { IsSuccess: true, Value: { } fork }
            ? ClaudeSeamResult<ClaudeTranscriptFork>.Ok(new ClaudeTranscriptFork(
                fork.CopySessionId, fork.SourceSessionId, fork.CliVersion, fork.CutPoint, fork.SourceDigest, fork.ForkDigest))
            : ClaudeSeamResult<ClaudeTranscriptFork>.Fail(Reason(result.Reason));
    }

    public ClaudeSeamResult<ClaudeTranscriptTail> Preview(Guid copySessionId)
    {
        var result = _bridge.Preview(copySessionId);
        return result is { IsSuccess: true, Value: { } tail }
            ? ClaudeSeamResult<ClaudeTranscriptTail>.Ok(ToTail(tail))
            : ClaudeSeamResult<ClaudeTranscriptTail>.Fail(Reason(result.Reason));
    }

    public async Task<ClaudeSeamResult<ClaudeTranscriptStaged>> StageAsync(Guid copySessionId, Guid settledCursor,
        Func<Guid, CancellationToken, Task<bool>> closeAndConfirmExit, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(closeAndConfirmExit);
        var result = await _bridge.StageAsync(copySessionId, settledCursor, closeAndConfirmExit, ct).ConfigureAwait(false);
        if (result is not { IsSuccess: true, Value: { } staged })
        {
            return ClaudeSeamResult<ClaudeTranscriptStaged>.Fail(Reason(result.Reason));
        }

        var intent = staged.Intent;
        return ClaudeSeamResult<ClaudeTranscriptStaged>.Ok(new ClaudeTranscriptStaged(
            intent.IntentId,
            intent.SplicedPath,
            intent.SettledCursor,
            intent.SourceDigest,
            intent.CopyDigest,
            intent.SplicedDigest,
            ToTail(staged.Tail)));
    }

    /// <summary>
    /// Commits through the bridge's recovery for the staged intent. Only <see cref="ClaudeRecoveryDecision.MarkAdopted"/>
    /// is a durable pointer swap; every other decision, and any non-cancellation exception, is reported as a failure so
    /// the caller treats the commit as uncertain. Cancellation propagates.
    /// </summary>
    public Task<ClaudeSeamResult<ClaudeTranscriptCommitted>> CommitAsync(ClaudeTranscriptStaged staged, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(staged);
        ct.ThrowIfCancellationRequested();
        try
        {
            var decision = _bridge.Recover(staged.IntentId, _pointers);
            return Task.FromResult(decision == ClaudeRecoveryDecision.MarkAdopted
                ? ClaudeSeamResult<ClaudeTranscriptCommitted>.Ok(new ClaudeTranscriptCommitted(staged.IntentId, staged.SplicedPath))
                : ClaudeSeamResult<ClaudeTranscriptCommitted>.Fail(decision.ToString()));
        }
        catch (OperationCanceledException)
        {
            throw;
        }
        catch (Exception ex) when (ex is not OutOfMemoryException)
        {
            return Task.FromResult(ClaudeSeamResult<ClaudeTranscriptCommitted>.Fail($"Commit uncertain: {ex.GetType().Name}."));
        }
    }

    private static ClaudeTranscriptTail ToTail(ClaudeTail tail) => new(tail.TailSourceUuids, tail.CopyHeadUuid);

    private static string Reason(FallbackReason reason) =>
        reason == FallbackReason.None ? "EmptyResult" : reason.ToString();
}

/// <summary>
/// Emergency-freeze reads for auto-merge. No freeze store is wired into the host yet, so both reads report
/// "frozen": the merge executor then blocks every merge instead of acting on an unknown freeze state.
/// </summary>
public sealed class HostFreezeStateProvider : IFreezeStateProvider
{
    public ValueTask<bool> IsLocallyFrozenAsync(ProjectId project, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        return ValueTask.FromResult(true);
    }

    public ValueTask<bool> IsAuthoritativelyFrozenAsync(ProjectId project, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        return ValueTask.FromResult(true);
    }
}

/// <summary>
/// Merge context without a project binding: no workspace (the executor refuses a missing binding), an unknown
/// App-bypass decision (denies direct merge), no Noe-owned branch, no contributor authorization, no owning threads and
/// no local repository path.
/// </summary>
public sealed class HostMergeContextProvider : IMergeContextProvider
{
    public ValueTask<MergeContext> GetAsync(ProjectId project, GitHubPullRequestState pullRequest,
        string? headRepository, string headRef, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        return ValueTask.FromResult(new MergeContext(
            WorkspaceId: default,
            AppBypassesProtection: null,
            NoeOwnedBranch: false,
            ContributorAuthorizedUpdate: false,
            OwningThreads: [],
            LocalRepositoryPath: null));
    }
}

/// <summary>Owner-side compaction session lookup with no live sessions: nothing is current, and unknown means unused = false.</summary>
public sealed class HostCompactionSessionSource : ICompactionSessionSource
{
    public ValueTask<CompactionContext?> GetCurrentAsync(ThreadId threadId, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        return ValueTask.FromResult<CompactionContext?>(null);
    }

    public ValueTask<bool> IsUnusedAsync(PreparedCompactionHandle copy, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        return ValueTask.FromResult(false);
    }
}

/// <summary>
/// Read-only projections for a production node until the durable projection readers land: an empty workspace with
/// no projects, threads, sandboxes, events or audit entries. Pages render their empty states; nothing is invented.
/// </summary>
public sealed class EmptyNoeProjectionReader(string workspaceName = "Noe") : INoeProjectionReader
{
    private readonly string _workspaceName = string.IsNullOrWhiteSpace(workspaceName) ? "Noe" : workspaceName;

    public ValueTask<ShellProjection> GetShellAsync(WorkspaceId workspaceId, CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        return ValueTask.FromResult(new ShellProjection(
            workspaceId,
            _workspaceName,
            Revision: 0,
            EmptySidebar,
            OpenNeedsYouCount: 0,
            AuthorityHealthy: false,
            AuthorityMode.AnchorAuthoritative,
            OnlineMembers: []));
    }

    public ValueTask<SidebarProjection> GetSidebarAsync(WorkspaceId workspaceId, CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        return ValueTask.FromResult(EmptySidebar);
    }

    public ValueTask<ChatPageProjection?> GetChatPageAsync(ProjectId projectId, ThreadId threadId, long? beforeSeq = null,
        int limit = 100, CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        return ValueTask.FromResult<ChatPageProjection?>(null);
    }

    public ValueTask<SandboxesPageProjection> GetSandboxesPageAsync(WorkspaceId workspaceId, CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        return ValueTask.FromResult(new SandboxesPageProjection([], 0m, 0m, 0, 0, Revision: 0));
    }

    public ValueTask<IReadOnlyList<RecoverabilityTileProjection>> GetRecoverabilityTilesAsync(WorkspaceId workspaceId,
        CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        return ValueTask.FromResult<IReadOnlyList<RecoverabilityTileProjection>>([]);
    }

    public ValueTask<EventsPageProjection> GetEventsPageAsync(WorkspaceId workspaceId, ProjectId? projectId = null,
        CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        return ValueTask.FromResult(new EventsPageProjection(projectId, [], [], 0, 0, Revision: 0));
    }

    public ValueTask<SettingsPageProjection> GetSettingsPageAsync(WorkspaceId workspaceId, CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        return ValueTask.FromResult(new SettingsPageProjection(
            workspaceId,
            _workspaceName,
            AuthorityMode.AnchorAuthoritative,
            AutoMergeEnabled: false,
            AutoMergeFrozen: true,
            DefaultProtectedPaths: [],
            DefaultTheme: "oled",
            ConnectedPeerCount: 0,
            ConfiguredProviderCount: 0,
            InstalledSkillCount: 0,
            ConfiguredMcpCount: 0,
            Revision: 0));
    }

    public ValueTask<AnalyticsPageProjection> GetAnalyticsPageAsync(WorkspaceId workspaceId, DateTimeOffset windowStart,
        DateTimeOffset windowEnd, CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        return ValueTask.FromResult(new AnalyticsPageProjection(windowStart, windowEnd, 0, 0, 0, 0, 0, 0m, 0, [], Revision: 0));
    }

    public ValueTask<IReadOnlyList<AuditEntryProjection>> GetAuditEntriesAsync(WorkspaceId workspaceId, int limit = 100,
        CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        return ValueTask.FromResult<IReadOnlyList<AuditEntryProjection>>([]);
    }

    public ValueTask<ShareSnapshotProjection?> GetShareSnapshotAsync(ShareSnapshotId snapshotId, CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        return ValueTask.FromResult<ShareSnapshotProjection?>(null);
    }

    public ValueTask<IReadOnlyList<CommandPaletteItem>> SearchCommandPaletteAsync(WorkspaceId workspaceId, string query,
        int limit = 20, CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        return ValueTask.FromResult<IReadOnlyList<CommandPaletteItem>>([]);
    }

    public ValueTask<IReadOnlyList<PresenceMember>> GetPresenceAsync(WorkspaceId workspaceId, ProjectId? projectId = null,
        CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        return ValueTask.FromResult<IReadOnlyList<PresenceMember>>([]);
    }

    private static SidebarProjection EmptySidebar => new([], [], 0, 0, 0, 0, Revision: 0);
}

/// <summary>
/// Oplog delta replay for a node without a domain state applier: every replicated delta fails (operational failure,
/// so the whole replication transaction rolls back) instead of being acknowledged without being applied.
/// </summary>
public sealed class UnconfiguredOplogDeltaReplayer : IOplogDeltaReplayer, ISnapshotStateApplier
{
    public ValueTask<bool> ReplayAsync(IWriteUnit unit, OplogEntry entry, CancellationToken ct) =>
        throw new InvalidOperationException("No oplog domain replayer is configured on this node; replication is disabled.");

    public ValueTask ApplyAsync(IWriteUnit unit, ReadOnlyMemory<byte> statePayload, CancellationToken ct) =>
        throw new InvalidOperationException("No oplog snapshot state applier is configured on this node; snapshot install is disabled.");
}

/// <summary>Peer wire dialer for a node without a mesh transport: every dial fails, so no peer is ever reached.</summary>
public sealed class UnconfiguredPeerWireDialer : IPeerWireDialer
{
    public ValueTask<IPeerWireChannel> DialAsync(PeerIncarnation local, PeerId remotePeerId, long connectionGeneration,
        CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        throw new InvalidOperationException("No peer wire transport is configured on this node.");
    }
}

/// <summary>
/// Session bridge for a node without a live provider session actor: admitted commands are refused with
/// <see cref="SessionBridgeStatus.Failed"/> and nothing is ever submitted to a provider.
/// </summary>
public sealed class UnconfiguredSessionBridgeDispatcher : ISessionBridgeDispatcher
{
    public const string NotConfiguredCode = "session_bridge.not_configured";

    public Task<SessionBridgeResult> SubmitAsync(AdmittedCommand command, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(command);
        ct.ThrowIfCancellationRequested();
        return Task.FromResult(new SessionBridgeResult(
            command.Command.CommandId.Value,
            SessionId: string.Empty,
            command.OwnerEpoch.Value,
            SessionBridgeStatus.Failed,
            NotConfiguredCode));
    }

    public Task<IReadOnlyList<UpstreamResumeRecord>> ExportPendingResumesAsync(CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        return Task.FromResult<IReadOnlyList<UpstreamResumeRecord>>([]);
    }
}

/// <summary>
/// Creates the schemas of the SQLite stores whose modules leave initialization to the host (journal references,
/// multiplayer, execution state, handoff delivery). Registered before every module, so it runs right after the
/// lifecycle service takes <c>noe.lock</c> and before any hosted worker touches those tables. Every call is idempotent.
/// </summary>
public sealed class NoeSqliteStoreSchemaInitializer(IServiceProvider services) : IHostedService
{
    public async Task StartAsync(CancellationToken cancellationToken)
    {
        if (services.GetService<SqliteEventStream>() is { } stream)
        {
            await stream.InitializeAsync(cancellationToken).ConfigureAwait(false);
        }

        if (services.GetService<IJournalReferenceStore>() is SqliteJournalReferenceStore journals)
        {
            await journals.EnsureSchemaAsync(cancellationToken).ConfigureAwait(false);
        }

        if (services.GetService<IMultiplayerStore>() is SqliteMultiplayerStore multiplayer)
        {
            await multiplayer.InitializeAsync(cancellationToken).ConfigureAwait(false);
        }

        if (services.GetService<SqliteExecutionEventStateStore>() is { } executionState)
        {
            await executionState.InitializeAsync(cancellationToken).ConfigureAwait(false);
        }

        if (services.GetService<IHandoffDeliveryStore>() is SqliteHandoffDeliveryStore handoff)
        {
            await handoff.EnsureSchemaAsync(cancellationToken).ConfigureAwait(false);
        }
    }

    public Task StopAsync(CancellationToken cancellationToken) => Task.CompletedTask;
}

/// <summary>
/// Sandbox drain for a node without a live journal/connection drain: every drain fails, so the lifecycle arbiter never
/// sleeps, evacuates or deletes a sandbox on the assumption that its journals were flushed.
/// </summary>
public sealed class UnconfiguredSandboxDrainHook : ISandboxDrainHook
{
    public ValueTask<JournalGeneration> FlushAndCloseConnectionsAsync(SandboxId sandboxId, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        throw new InvalidOperationException("No sandbox drain hook is configured on this node; sandbox drains are refused.");
    }
}

/// <summary>Specialist branch runner for a node without a live provider session: every branch fails without running.</summary>
public sealed class UnconfiguredBranchRunner : IBranchRunner
{
    public const string NotConfiguredMessage = "No branch runner is configured on this node; specialist branches do not run.";

    public Task<BranchRunResult> RunAsync(BranchRunContext context, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        return Task.FromResult(new BranchRunResult(string.Empty, Succeeded: false, Summary: NotConfiguredMessage,
            ErrorMessage: NotConfiguredMessage));
    }
}

/// <summary>
/// Transfer source for a node without a workspace runtime: admission is never frozen (the transfer is refused before
/// anything moves), and an unfreeze of a freeze that never happened is a no-op.
/// </summary>
public sealed class UnconfiguredTransferSourceRuntime : ITransferSourceRuntime
{
    private const string Message = "No thread-transfer source runtime is configured on this node.";

    public ValueTask<NoeResult<bool>> FreezeAdmissionAsync(TransferFence fence, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        return ValueTask.FromResult(NoeResult<bool>.Failure(NoeErrorCode.CapabilityNotSupported, Message));
    }

    public ValueTask CancelCompactionAsync(TransferFence fence, CancellationToken ct) => throw new InvalidOperationException(Message);

    public ValueTask DrainAsync(TransferFence fence, CancellationToken ct) => throw new InvalidOperationException(Message);

    public ValueTask<FrozenWorkspace> SnapshotAsync(TransferRequest request, CancellationToken ct) => throw new InvalidOperationException(Message);

    public ValueTask UnfreezeAsync(TransferFence fence, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        return ValueTask.CompletedTask;
    }

    public ValueTask RetireAsync(TransferFence fence, CancellationToken ct) => throw new InvalidOperationException(Message);
}

/// <summary>
/// Transfer destination for a node without a workspace runtime: it never wakes, never reports an activation and refuses
/// every activation before delivery.
/// </summary>
public sealed class UnconfiguredTransferDestinationRuntime : ITransferDestinationRuntime
{
    public ValueTask<GuestReadiness> EnsureAwakeAsync(TransferFence fence, CancellationToken ct) =>
        throw new InvalidOperationException("No thread-transfer destination runtime is configured on this node.");

    public ValueTask<bool> IsActivatedAsync(TransferId id, OwnerEpoch epoch, Sha256Digest packageDigest, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        return ValueTask.FromResult(false);
    }

    public ValueTask<bool> ActivateAsync(TransferActivation activation, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        return ValueTask.FromResult(false);
    }
}

/// <summary>
/// Queue for the in-memory demo node, which has no durable queue: enqueues are refused (nothing is silently dropped),
/// nothing is ever leased, and lease operations report a lost lease.
/// </summary>
public sealed class DemoUnavailableNoeQueue : INoeQueue
{
    private const string Message = "The demo node has no durable queue; queued work is disabled.";

    public ValueTask<EnqueueResult> EnqueueAsync(QueueName queue, EnqueueRequest request, CancellationToken ct) =>
        throw new InvalidOperationException(Message);

    public ValueTask<IReadOnlyList<EnqueueResult>> EnqueueBatchAsync(QueueName queue, IReadOnlyList<EnqueueRequest> batch,
        CancellationToken ct) => throw new InvalidOperationException(Message);

    public void Enqueue(IWriteUnit unit, QueueName queue, EnqueueRequest request) => throw new InvalidOperationException(Message);

    public ValueTask<IReadOnlyList<QueueLease>> DequeueAsync(QueueName queue, QueueLane lane, int max, TimeSpan visibility,
        CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        return ValueTask.FromResult<IReadOnlyList<QueueLease>>([]);
    }

    public async IAsyncEnumerable<QueueLease> ConsumeAsync(QueueName queue, QueueLane lane, ConsumeOptions options,
        [EnumeratorCancellation] CancellationToken ct)
    {
        await Task.Delay(Timeout.Infinite, ct).ConfigureAwait(false);
        yield break;
    }

    public ValueTask<bool> AckAsync(QueueLease lease, CancellationToken ct) => ValueTask.FromResult(false);

    public ValueTask<NackOutcome> NackAsync(QueueLease lease, QueueFailure failure, CancellationToken ct) =>
        ValueTask.FromResult(NackOutcome.LeaseLost);

    public ValueTask<bool> ExtendAsync(QueueLease lease, TimeSpan visibility, CancellationToken ct) => ValueTask.FromResult(false);

    public ValueTask<bool> CancelByKeyAsync(QueueName queue, string idempotencyKey, CancellationToken ct) => ValueTask.FromResult(false);
}

/// <summary>
/// Guest heartbeat for a node without the Agent 37 provider (no <c>AGENT37_API_KEY</c>): no guest is reachable, so every
/// heartbeat reports failure and nothing is kept awake on the assumption that it answered.
/// </summary>
public sealed class UnconfiguredSandboxHeartbeat : ISandboxHeartbeat
{
    public Task<bool> SendAsync(SandboxExternalId id, int port, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        return Task.FromResult(false);
    }
}

/// <summary>
/// The <c>managed</c> sandbox provider of a node without Agent 37 (no <c>AGENT37_API_KEY</c>). Every call, reads included,
/// throws: a missing sandbox must never be read as "deleted" or "asleep" by a reconciler or the lifecycle arbiter.
/// </summary>
public sealed class UnconfiguredSandboxProvider : ISandboxProvider
{
    private const string Message = "No managed sandbox provider is configured on this node (set AGENT37_API_KEY).";

    public string Name => "unconfigured";

    public SandboxProviderCapabilities Capabilities => SandboxProviderCapabilities.None;

    public Task<SandboxCreateOutcome> CreateAsync(SandboxCreateRequest request, string idempotencyKey, CancellationToken ct) => Refuse<SandboxCreateOutcome>();

    public Task<SandboxInfo?> GetAsync(SandboxExternalId id, CancellationToken ct) => Refuse<SandboxInfo?>();

    public Task<IReadOnlyList<SandboxInfo>> ListByMetadataAsync(IReadOnlyDictionary<string, string> metadata, CancellationToken ct) =>
        Refuse<IReadOnlyList<SandboxInfo>>();

    public Task<WakeOutcome> StartAsync(SandboxExternalId id, CancellationToken ct) => Refuse<WakeOutcome>();

    public Task SleepAsync(SandboxExternalId id, CancellationToken ct) => Refuse<bool>();

    public Task DeleteAsync(SandboxExternalId id, DeletionReceiptId receipt, CancellationToken ct) => Refuse<bool>();

    public Task<SnapshotOutcome> SnapshotAsync(SandboxExternalId id, SnapshotMode mode, CancellationToken ct) => Refuse<SnapshotOutcome>();

    public Task<ExecOutcome> RunFixedRecoveryAsync(SandboxExternalId id, FixedRecoveryAction action, CancellationToken ct) =>
        Refuse<ExecOutcome>();

    public Task<GuestReadiness> GetReadinessAsync(SandboxExternalId id, CancellationToken ct) => Refuse<GuestReadiness>();

    private static Task<T> Refuse<T>() => Task.FromException<T>(new InvalidOperationException(Message));
}
