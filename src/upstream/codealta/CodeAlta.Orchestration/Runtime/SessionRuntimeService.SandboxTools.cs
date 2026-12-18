using System.Text.Json;
using CodeAlta.Agent;
using CodeAlta.Agent.Runtime;
using CodeAlta.Agent.Runtime.Tools;
using CodeAlta.Catalog;
using CodeAlta.Orchestration.Jobs;

namespace CodeAlta.Orchestration.Runtime;

public sealed partial class SessionRuntimeService
{
    // NOE: Unknown sessions have no host execution grant. Recheck at run admission and on each tool call.
    private async Task<string?> SandboxRefusalAsync(string sessionId, CancellationToken cancellationToken)
        => await TryGetSessionSandboxAsync(sessionId, cancellationToken).ConfigureAwait(false) is { IsSandboxed: false }
            ? null : SandboxProfiles.Unsupported;

    /// <summary>No worker is available. A null refusal leaves the runtime job service to check and start the command.</summary>
    public async Task<(ShellCommandStarter? Starter, IDisposable? Unused, string? Refusal)> GetJobStarterAsync(string sessionId, CancellationToken cancellationToken = default)
        => (null, null, await SandboxRefusalAsync(sessionId, cancellationToken).ConfigureAwait(false));

    // NOE: Start is synchronous. Resolve before its lock and before either a custom or a default starter can run.
    private SessionJobStart? RefuseJobStart(string sessionId)
        => SandboxRefusalAsync(sessionId, CancellationToken.None).GetAwaiter().GetResult() is { } refusal
            ? new(SandboxProfiles.CapabilityNotSupported, null, refusal) : null;

    /// <summary>Only known, unrestricted sessions can use host plugins.</summary>
    public async ValueTask<IReadOnlyList<string>?> GetSandboxMcpServersAsync(string sessionId, CancellationToken cancellationToken = default)
    {
        var sandbox = await TryGetSessionSandboxAsync(sessionId, cancellationToken).ConfigureAwait(false);
        if (sandbox is null) return [];
        SandboxProfiles.RequireOff(sandbox.Profile);
        return null;
    }

    // Refuse before building instructions, resolving secrets, or attaching a provider. A change of
    // model cannot discard the sandbox of the previous model.
    private async Task EnsureUnrestrictedSessionAsync(SessionViewDescriptor session, SessionExecutionOptions options, CancellationToken cancellationToken)
    {
        SandboxProfiles.RequireOff(options.Sandbox);
        bool starts;
        lock (_identityGate) starts = _newSessionIds.Contains(session.SessionId);
        var own = starts ? session.Sandbox
            : (await ReadLatestLocalStateAsync(session.SessionId, session.CreatedAt, cancellationToken).ConfigureAwait(false))?.Sandbox ?? session.Sandbox;
        var sandbox = await ResolveSandboxAsync(own, options.ProviderKey ?? session.ResolvedProviderKey, options.Model,
            session.ProjectRef, session.SpaceId, cancellationToken).ConfigureAwait(false);
        SandboxProfiles.RequireOff(sandbox.Profile);
        if (!starts && own is null)
            SandboxProfiles.RequireOff((await GetSessionSandboxAsync(session.SessionId, cancellationToken).ConfigureAwait(false)).Profile);
    }

    /// <summary>Only an unrestricted session can keep script sources on the host.</summary>
    public async ValueTask<string?> GetScriptSourcesAsync(string sessionId, CancellationToken cancellationToken = default)
    {
        if (await SandboxRefusalAsync(sessionId, cancellationToken).ConfigureAwait(false) is { } refusal)
            throw new NotSupportedException(refusal);
        return Path.Combine(ScriptSourcesRoot, sessionId);
    }

    public string ScriptSourcesRoot => Path.Combine(ScratchpadRoot, "codemode");

    // A previously sandboxed session explicitly changed to off still needs the updated instructions.
    private async Task<(string Text, string Noted)?> SandboxNoteForAsync(RuntimeSessionEntry entry, string? modelOverride, CancellationToken cancellationToken)
    {
        if (await SandboxRefusalAsync(entry.SessionId, cancellationToken).ConfigureAwait(false) is { } refusal)
            throw new NotSupportedException(refusal);
        if (modelOverride is not null)
        {
            var sandbox = await ResolveSandboxAsync(entry.OwnSandbox, entry.ProviderKey, modelOverride, entry.ProjectId, entry.SpaceId, cancellationToken).ConfigureAwait(false);
            SandboxProfiles.RequireOff(sandbox.Profile);
        }

        return entry.SandboxNoted is null or SandboxProfiles.Off ? null
            : ("<codealta-context>Sandbox: off. Commands and file tools run on this computer, as the permissions of the session allow.</codealta-context>", SandboxProfiles.Off);
    }

    // What the agent was told is kept with the session, so that a session that comes back is not told twice.
    private async Task RecordSandboxNotedAsync(SessionViewDescriptor session, RuntimeSessionEntry entry, string noted)
    {
        entry.SandboxNoted = noted;
        try
        {
            await GetActorForWork(session.SessionId).QueryAsync(async actorCancellationToken =>
            {
                var localState = await ReadLatestLocalStateAsync(session.SessionId, session.CreatedAt, actorCancellationToken).ConfigureAwait(false);
                if (localState is not null && localState.SandboxNoted != noted)
                {
                    localState.SandboxNoted = noted;
                    await _sessionViewCatalog.JournalStore.AppendStateAsync(session, localState, actorCancellationToken).ConfigureAwait(false);
                }

                return true;
            }, CancellationToken.None).ConfigureAwait(false);
        }
        catch (Exception exception) when (exception is IOException or UnauthorizedAccessException or ObjectDisposedException or OperationCanceledException)
        {
            // The next run of a session that comes back tells it again, which is harmless.
        }
    }

    /// <summary>
    /// Gets the folder of a session's tool output, in the folder of its attachments, beside its journal: where the whole of
    /// a long output of a command or a long result of <c>exec</c> is kept, and goes with the session.
    /// </summary>
    /// <param name="sessionId">The session.</param>
    /// <param name="cancellationToken">Cancellation token.</param>
    /// <returns>The folder, which may not exist yet; null for a session without journal.</returns>
    internal async ValueTask<string?> GetToolOutputDirectoryAsync(string sessionId, CancellationToken cancellationToken)
        => await GetAttachmentDirectoryAsync(sessionId, cancellationToken).ConfigureAwait(false) is { } folder
            ? Path.Combine(folder, AgentBuiltInToolOptions.ToolOutputFolderName)
            : null;

    private ValueTask<string?> GetAttachmentDirectoryAsync(string sessionId, CancellationToken cancellationToken)
        => _sessionViewCatalog.JournalStore.CreateSessionStore().GetAttachmentDirectoryAsync(sessionId, cancellationToken);

    internal IAgentBuiltInToolRouter CreateSandboxToolRouter(string sessionId)
        => new SandboxToolRouter(token => SandboxRefusalAsync(sessionId, token));

    /// <summary>Creates host tools for a script only if its resolved sandbox permits host execution.</summary>
    public async Task<(IReadOnlyList<AgentToolDefinition>? Tools, string? Refusal)> CreateUnattendedToolsAsync(string runId, SessionSandbox sandbox, AgentBuiltInToolOptions options,
        IReadOnlyList<string> projectRoots, CancellationToken cancellationToken = default)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(runId);
        ArgumentNullException.ThrowIfNull(sandbox);
        ArgumentNullException.ThrowIfNull(options);
        ArgumentNullException.ThrowIfNull(projectRoots);
        var router = new SandboxToolRouter(_ => Task.FromResult(_managedPolicies.Current.SandboxRequired ? SandboxProfiles.Unsupported : sandbox.Problem));
        if (await router.RefuseRunAsync(providerRunsItsOwnTools: false, cancellationToken).ConfigureAwait(false) is { } refusal) return (null, refusal);
        return (router.Route(options, AgentBuiltInToolFactory.CreateDefaultTools(options)), null);
    }

    /// <summary>Unrestricted tools hold no workers.</summary>
    public void ReleaseUnattendedTools(string runId) => ArgumentException.ThrowIfNullOrWhiteSpace(runId);

    // NOE: Deny outside requests even on an unrestricted session. Never strip the argument and call the host.
    private sealed class SandboxToolRouter(Func<CancellationToken, Task<string?>> refusalOf) : IAgentBuiltInToolRouter
    {
        public IAgentProcessHost? ProcessHost => null;

        public ValueTask<string?> RefuseRunAsync(bool providerRunsItsOwnTools, CancellationToken cancellationToken)
            => new(refusalOf(cancellationToken));

        public IReadOnlyList<AgentToolDefinition> Route(AgentBuiltInToolOptions options, IReadOnlyList<AgentToolDefinition> tools)
            => [.. tools.Select(tool => tool with { Handler = (call, token) => InvokeAsync(tool, call, token) })];

        private async Task<AgentToolResult> InvokeAsync(AgentToolDefinition tool, AgentToolInvocation call, CancellationToken token)
        {
            if (tool.Spec.Name == "shell_command" && call.Arguments.ValueKind == JsonValueKind.Object
                && call.Arguments.TryGetProperty("outside_sandbox", out _))
                return new(false, [], SandboxProfiles.Unsupported);
            if (await refusalOf(token).ConfigureAwait(false) is { } refusal) return new(false, [], refusal);
            return await tool.Handler(call, token).ConfigureAwait(false);
        }
    }
}
