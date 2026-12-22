using Noe.Abstractions.Ui;
using Noe.Contracts.Ui;
using Noe.Primitives;
using Noe.Web.Projections.Live;

namespace Noe.Web.Voice;

public sealed class VoiceCapabilityService(VoiceOptions options, HomeLabSttProxyClient proxy,
    Func<ThreadId?, CancellationToken, Task<(string? ProviderId, string? ModelId, bool SupportsAudio)>>? resolveModel = null,
    INoeProjectionReader? projects = null,
    SqliteLiveWorkspaceStore? store = null) : INoeVoiceCapabilityService
{
    public async Task<VoiceCapabilitiesDto> GetCapabilitiesAsync(ViewerContext viewer, ThreadId? threadId, CancellationToken ct = default)
    {
        // A thread id in the query is untrusted. Only inspect sessions visible in this workspace.
        if (threadId is { } thread && !await VisibleAsync(viewer.WorkspaceId, thread, ct).ConfigureAwait(false)) threadId = null;
        var active = resolveModel is null ? default : await resolveModel(threadId, ct).ConfigureAwait(false);
        return new(active.SupportsAudio, active.ProviderId, active.ModelId, options.Configured,
            options.Configured ? options.Model : null, options.MaxAudioBytes, VoiceSnippetStore.SupportedMediaTypes,
            Recommend(active.SupportsAudio, true, options.Configured));
    }

    private async Task<bool> VisibleAsync(WorkspaceId workspace, ThreadId thread, CancellationToken ct)
    {
        if (projects is SqliteNoeProjectionReader && store is not null)
        {
            ct.ThrowIfCancellationRequested();
            return store.Read(db => db.Thread(thread.Value, workspace) is not null);
        }

        if (projects is null) return false;
        var sidebar = await projects.GetSidebarAsync(workspace, ct).ConfigureAwait(false);
        foreach (var project in sidebar.Projects.OrderByDescending(p => p.BotThreadId == thread))
        {
            if (project.BotThreadId == thread) return true;
            if (await projects.GetChatPageAsync(project.ProjectId, thread, null, 1, ct).ConfigureAwait(false) is { } chat &&
                chat.ProjectId == project.ProjectId && chat.ThreadId == thread) return true;
        }
        return false;
    }

    public static VoiceInputTier Recommend(bool modelAudio, bool browserStt, bool proxyConfigured) =>
        modelAudio ? VoiceInputTier.ModelAudio : browserStt ? VoiceInputTier.BrowserStt :
        proxyConfigured ? VoiceInputTier.HomeLabSttProxy : VoiceInputTier.Unavailable;

    public Task<VoiceProxyStatusDto> TestHomeLabProxyAsync(CancellationToken ct = default) => proxy.CheckHealthAsync(ct);
}
