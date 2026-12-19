using Noe.Abstractions.Ui;
using Noe.Contracts.Ui;
using Noe.Primitives;

namespace Noe.Web.Voice;

public sealed class VoiceCapabilityService(VoiceOptions options, HomeLabSttProxyClient proxy,
    Func<ThreadId?, CancellationToken, Task<(string? ProviderId, string? ModelId, bool SupportsAudio)>>? resolveModel = null,
    INoeProjectionReader? projects = null) : INoeVoiceCapabilityService
{
    public async Task<VoiceCapabilitiesDto> GetCapabilitiesAsync(ViewerContext viewer, ThreadId? threadId, CancellationToken ct = default)
    {
        // A thread id in the query is untrusted. Only inspect sessions visible in this workspace.
        if (threadId is { } thread && !await VisibleAsync(viewer.WorkspaceId, thread, ct)) threadId = null;
        var active = resolveModel is null ? default : await resolveModel(threadId, ct);
        return new(active.SupportsAudio, active.ProviderId, active.ModelId, options.Configured,
            options.Configured ? options.Model : null, options.MaxAudioBytes, VoiceSnippetStore.SupportedMediaTypes,
            Recommend(active.SupportsAudio, true, options.Configured));
    }

    private async Task<bool> VisibleAsync(WorkspaceId workspace, ThreadId thread, CancellationToken ct)
    {
        if (projects is null) return false;
        var sidebar = await projects.GetSidebarAsync(workspace, ct);
        foreach (var project in sidebar.Projects.OrderByDescending(p => p.BotThreadId == thread))
        {
            if (project.BotThreadId == thread) return true;
            if (await projects.GetChatPageAsync(project.ProjectId, thread, null, 1, ct) is { } chat &&
                chat.ProjectId == project.ProjectId && chat.ThreadId == thread) return true;
        }
        return false;
    }

    public static VoiceInputTier Recommend(bool modelAudio, bool browserStt, bool proxyConfigured) =>
        modelAudio ? VoiceInputTier.ModelAudio : browserStt ? VoiceInputTier.BrowserStt :
        proxyConfigured ? VoiceInputTier.HomeLabSttProxy : VoiceInputTier.Unavailable;

    public Task<VoiceProxyStatusDto> TestHomeLabProxyAsync(CancellationToken ct = default) => proxy.CheckHealthAsync(ct);
}
