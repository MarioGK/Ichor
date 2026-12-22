using System.Collections.Concurrent;
using System.Text;
using Noe.Abstractions.Policy;
using Noe.Abstractions.Sandboxes;
using Noe.Abstractions.Ui;
using Noe.Compaction.Claude;
using Noe.Compaction.Handoff;
using Noe.Contracts.Mesh;
using Noe.Contracts.Policy;
using Noe.Contracts.Ui;
using Noe.Data.Journals;
using Noe.Execution.Events;
using Noe.GitHub.Ingress;
using Noe.Host.Config;
using Noe.Identity.Multiplayer;
using Noe.Identity.Shares;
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

/// <summary>Resolve instance secrets on use so onboarding and rotation work after host startup.</summary>
internal sealed class VaultIntegrationSecrets(NoeConfig config, IVaultService? vault = null)
    : IGitHubWebhookSecretSource, IGitHubAppPrivateKeySource
{
    private const string Agent37SecretName = "AGENT37_MANAGEMENT_TOKEN";
    private readonly ConcurrentDictionary<string, SecretId> _cachedSecretIds = new(StringComparer.Ordinal);

    public async ValueTask<IReadOnlyList<byte[]>> GetSecretsAsync(CancellationToken ct)
    {
        var secret = await ReadAsync(config.GitHub.WebhookSecret ?? "GITHUB_WEBHOOK_SECRET", bytes => bytes.ToArray(), ct)
            .ConfigureAwait(false);
        return secret is { Length: > 0 } ? [secret] : [];
    }

    public async ValueTask<string> GetPrivateKeyPemAsync(CancellationToken ct) =>
        await ReadAsync(config.GitHub.PrivateKeySecret ?? "GITHUB_APP_PRIVATE_KEY", Encoding.UTF8.GetString, ct)
            .ConfigureAwait(false)
            is { Length: > 0 } pem ? pem : throw new GitHubAppAuthenticationException("GitHub App private key is not configured.");

    // Agent37ClientOptions accepts a synchronous, per-request key provider.
    public string GetAgent37Key()
    {
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(3));
        return ReadAsync(Agent37SecretName, Encoding.UTF8.GetString, timeout.Token)
            .AsTask().WaitAsync(timeout.Token).GetAwaiter().GetResult() ?? string.Empty;
    }

    private async ValueTask<T?> ReadAsync<T>(string name, Func<ReadOnlySpan<byte>, T> decode, CancellationToken ct) where T : class
    {
        if (vault is null) return null;
        var actor = new Principal(PrincipalKind.System);
        T? value = null;

        // Fast path: reuse cached secret ID so per-request lookups skip scanning all global secrets.
        // Vault upserts preserve SecretId; if a secret was deleted and recreated, fall through and refresh.
        if (_cachedSecretIds.TryGetValue(name, out var cachedId))
        {
            var cachedRead = await vault.ReadAsync(actor, SecretScope.Global, null, cachedId, bytes => value = decode(bytes), ct)
                .ConfigureAwait(false);
            if (cachedRead.IsSuccess) return value;
            _cachedSecretIds.TryRemove(KeyValuePair.Create(name, cachedId));
        }

        var entries = await vault.ListAsync(actor, SecretScope.Global, null, ct).ConfigureAwait(false);
        if (!entries.IsSuccess || entries.Value.FirstOrDefault(m => m.Name == name) is not { } key) return null;
        _cachedSecretIds[name] = key.SecretId;
        var read = await vault.ReadAsync(actor, key.Scope, key.ScopeId, key.SecretId, bytes => value = decode(bytes), ct)
            .ConfigureAwait(false);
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
