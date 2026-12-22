using Microsoft.AspNetCore.Components;
using Microsoft.AspNetCore.Components.Forms;
using Microsoft.AspNetCore.Components.Rendering;
using Microsoft.AspNetCore.Components.Web;
using Microsoft.JSInterop;
using BlazorBlueprint.Components;
using Noe.Abstractions.Ui;
using Noe.Contracts.Ui;
using Noe.Primitives;
using Noe.Web.Blazor.State;

namespace Noe.Web.Blazor.Components;

public partial class VoiceComposer
{
    internal static readonly VoiceInputTier[] TierOrder = [VoiceInputTier.ModelAudio, VoiceInputTier.BrowserStt, VoiceInputTier.HomeLabSttProxy];
    internal static readonly string[] EffortLevels = ["Low", "Medium", "High", "XHigh"];

    private static readonly IReadOnlySet<NoeStateArea> Areas = new HashSet<NoeStateArea>
    {
        NoeStateArea.Teams,
        NoeStateArea.Navigation,
        NoeStateArea.Workboard,
        NoeStateArea.Soul,
        NoeStateArea.Stream
    };

    private static readonly QuickCommandOption[] BuiltInCommands =
    [
        new("/compact", "Compact context", "fold-vertical"),
        new("/mission", "Plan or update mission", "list-checks"),
        new("/soul", "Open Bot Soul & rules", "bot"),
        new("/fleet", "Fleet & Spend view", "server")
    ];

    private static readonly IReadOnlyList<NoeComposerSlashCommand> ContextCommands =
        BuiltInCommands.Select(static c => new NoeComposerSlashCommand(c.Token, c.Description, c.Icon)).ToArray();

    private const long MaxSnippetBytes = 256 * 1024;
    private const int MaxAttachments = 8;

    private readonly string _inputId = "noe-composer-" + Guid.NewGuid().ToString("N")[..8];
    private readonly string _pickerId = "noe-model-picker-" + Guid.NewGuid().ToString("N")[..8];
    private readonly string _quickBarId = "noe-quickbar-" + Guid.NewGuid().ToString("N")[..8];
    private readonly string _compactMenuId = "noe-compact-menu-" + Guid.NewGuid().ToString("N")[..8];
    private readonly List<NoeComposerAttachment> _attachments = [];
    private BbTextarea? _input;
    private ComposerVoiceControls? _voiceControls;
    private ElementReference TextareaElement => _input?.Element ?? default;
    private DotNetObjectReference<VoiceComposer>? _self;
    private bool _recording;
    private bool _disposed;
    private string _scope = string.Empty;
    private bool IsCurrent => !_disposed && _scope == State.ProjectScope;
    private bool _autoSend;
    private bool _sending;
    private bool? _browserStt;
    private long _pressedAt;
    private bool _holdStarted;
    private VoiceInputTier? _transcribedBy;
    private VoiceInputTier? _preferredTier;
    private bool _savingModel;
    private bool _compactMenuOpen;
    private bool _quickBarPinned;
    private string? _quickBarDismissedText;
    private bool CanChooseModel => !_savingModel && State.Viewer?.Role is WorkspaceRole.Owner or WorkspaceRole.Collaborator;
    private string _effort = "Medium";
    private bool _planMode;
    private bool _lastStreaming;
    private bool _refreshingModels;
    private string? _modelRefreshStatus;
    private bool? _modelRefreshOk;

    private string _text = string.Empty;

    /// <summary>Composer text. Edits are mirrored into the durable per-project draft (coalesced server-side).</summary>
    public string Text
    {
        get => _text;
        set
        {
            _text = value ?? string.Empty;
            if (!_disposed && _scope.Length > 0)
                State.UpdateDraft(_scope, _text);
        }
    }

    /// <summary>Explicit capabilities (tests); otherwise loaded from <see cref="INoeVoiceCapabilityService"/>.</summary>
    [Parameter] public VoiceCapabilitiesDto? Capabilities { get; set; }
    [Parameter] public bool? BrowserSttAvailable { get; set; }
    [Parameter] public bool AutoSendVoice { get; set; }
    [Parameter] public string Placeholder { get; set; } = "Message the Project Bot…  / for commands";
    [Parameter] public EventCallback<NoeSendResult> OnSent { get; set; }
    [Parameter] public bool PickerInitiallyOpen { get; set; }
    [Parameter] public bool CompactMenuInitiallyOpen { get; set; }
    [Parameter] public bool QuickBarInitiallyOpen { get; set; }
    [Parameter] public bool? IsStreamingOverride { get; set; }
    [Parameter] public string DefaultEffort { get; set; } = "Medium";
    [Parameter] public bool PlanModeInitially { get; set; }

    public string SelectedEffort => _effort;
    public bool IsPlanMode => _planMode;

    public NoeTurnSelection CurrentTurn => new(State.BotModel?.Provider, State.BotModel?.Model,
        _effort.ToLowerInvariant(), CurrentMode);

    private string CurrentMode => _planMode ? NoeTurnSelection.Plan : NoeTurnSelection.Build;
    public TeamModelOptionDto? SelectedModel => State.ActiveModel;

    protected override IReadOnlySet<NoeStateArea>? ObservedAreas => Areas;

    private bool _pastingImages;
    private bool CanSend => !_pastingImages && !_savingModel && !_sending && !_recording && (!string.IsNullOrWhiteSpace(Text) || _attachments.Count > 0);
    private bool IsBotStreaming => IsStreamingOverride ?? (State.BotHasActiveRun || State.Stream.Any(static e => e.IsStreaming));
    private bool ShouldSteer => IsBotStreaming && _attachments.Count == 0;
    private bool ShowPrimaryStop => IsBotStreaming && !CanSend;

    private string ActiveVoiceMode => ActiveTier switch
    {
        VoiceInputTier.ModelAudio => "Model voice",
        VoiceInputTier.BrowserStt => "Browser voice",
        VoiceInputTier.HomeLabSttProxy => "Voice proxy",
        _ => "—"
    };

    private static string ShortEffort(string effort) => effort switch
    {
        "Medium" => "Med",
        _ => effort
    };

    /// <summary>Effort as a 1–4 level for the gauge bars (Low … XHigh).</summary>
    internal static int EffortRank(string effort) => Math.Max(1, Array.IndexOf(EffortLevels, effort) + 1);

    internal static RenderFragment EffortGauge(string effort) => (RenderTreeBuilder builder) =>
    {
        builder.OpenElement(0, "span");
        builder.AddAttribute(1, "class", "noe-effort-gauge");
        builder.AddAttribute(2, "data-level", EffortRank(effort));
        builder.AddAttribute(3, "aria-hidden", "true");
        builder.AddMarkupContent(4, "<span></span><span></span><span></span><span></span>");
        builder.CloseElement();
    };

    /// <summary>Voice tier icons: model audio (sound), browser speech (globe), HomeLab proxy (server).</summary>
    internal static string TierIcon(VoiceInputTier tier) => tier switch
    {
        VoiceInputTier.ModelAudio => "audio-lines",
        VoiceInputTier.BrowserStt => "globe",
        VoiceInputTier.HomeLabSttProxy => "server",
        _ => "mic-off"
    };

    /// <summary>Chips show the file name; the full path stays in the title.</summary>
    private static string ChipName(string name)
    {
        var trimmed = name.TrimEnd('/');
        var slash = trimmed.LastIndexOf('/');
        return slash >= 0 && slash < trimmed.Length - 1 && !name.Contains("://", StringComparison.Ordinal) ? trimmed[(slash + 1)..] : name;
    }

    private IEnumerable<TeamModelOptionDto> EnabledModels =>
        State.Catalog?.EnabledModels.Where(m => m.Enabled)
            .OrderBy(m => ModelProviderLabel(m.ProviderKey), StringComparer.OrdinalIgnoreCase)
            .ThenBy(m => m.DisplayName, StringComparer.OrdinalIgnoreCase).AsEnumerable() ?? [];

    private bool HasOpenCodeModels => State.Catalog?.Subscriptions.Any(s =>
        s.Enabled && s.Kind == TeamSubscriptionKind.OpenCodeCli) == true;

    private bool HasDiscoverableModels => State.Catalog?.Subscriptions.Any(s =>
        s.Enabled && s.Kind is (TeamSubscriptionKind.CodexCli or TeamSubscriptionKind.OpenCodeCli)) == true;

    public sealed record PooledModelGroup(string Key, string Label, string ProviderType,
        HashSet<string> ProviderKeys, IReadOnlyList<TeamModelOptionDto> Models);

    private IReadOnlyList<PooledModelGroup> PooledModelGroups()
    {
        var enabledModels = EnabledModels.ToArray();
        if (enabledModels.Length == 0) return [];
        var subs = State.Catalog?.Subscriptions.Where(s => s.Enabled).ToDictionary(s => s.ProviderKey, StringComparer.Ordinal) ?? [];
        var grouped = new List<PooledModelGroup>();
        var byPool = enabledModels.GroupBy(m => subs.TryGetValue(m.ProviderKey, out var sub)
            ? Noe.Web.Projections.Live.AccountPoolKey.From(sub).ToString()
            : "key:" + m.ProviderKey, StringComparer.Ordinal);

        foreach (var bucket in byPool)
        {
            var keys = new HashSet<string>(bucket.Select(m => m.ProviderKey), StringComparer.Ordinal);
            var primary = bucket.FirstOrDefault(m => m.IsDefault)?.ProviderKey
                ?? (SelectedModel is { } sel && keys.Contains(sel.ProviderKey) ? sel.ProviderKey : null)
                ?? bucket.First().ProviderKey;
            var providerType = ModelProviderType(primary);
            var baseLabel = keys.Count == 1 ? ModelProviderLabel(primary) : PoolDisplayName(subs.GetValueOrDefault(primary), primary);
            var label = keys.Count > 1 ? $"{baseLabel} · {keys.Count} accounts" : baseLabel;
            var deduped = bucket
                .GroupBy(m => m.ModelId, StringComparer.Ordinal)
                .Select(mg => mg.FirstOrDefault(m => m.IsDefault)
                    ?? mg.FirstOrDefault(m => m.ProviderKey == primary)
                    ?? mg.First())
                .OrderBy(m => m.DisplayName, StringComparer.OrdinalIgnoreCase)
                .ToArray();
            grouped.Add(new(primary, label, providerType, keys, deduped));
        }

        return grouped.OrderBy(g => g.Label, StringComparer.OrdinalIgnoreCase).ToArray();
    }

    private static string PoolDisplayName(TeamSubscriptionSummaryDto? sub, string fallback) => sub?.Kind switch
    {
        TeamSubscriptionKind.CodexCli => "Codex CLI",
        TeamSubscriptionKind.ClaudeCodeCli => "Claude Code CLI",
        TeamSubscriptionKind.AntigravityCli => "Antigravity CLI",
        TeamSubscriptionKind.OpenCodeCli => "OpenCode CLI",
        TeamSubscriptionKind.ApiKey => sub.ProviderType switch
        {
            "openai-responses" or "openai-chat" => "OpenAI",
            "anthropic" => "Anthropic",
            "google-genai" => "Google Gemini",
            "mistral" => "Mistral",
            "xai" => "xAI",
            _ => sub.DisplayName
        },
        _ => sub?.DisplayName ?? fallback
    };

    private string ModelProviderType(string key) =>
        State.Catalog?.Subscriptions.FirstOrDefault(s => s.ProviderKey == key)?.ProviderType ?? key;

    private string ModelProviderLabel(string key) =>
        State.Catalog?.Subscriptions.FirstOrDefault(s => s.ProviderKey == key)?.DisplayName ?? key;

    private async Task RefreshModelsAsync()
    {
        if (_refreshingModels || !IsCurrent) return;
        _refreshingModels = true;
        _modelRefreshStatus = null;
        _modelRefreshOk = null;
        try
        {
            var refreshed = await State.RefreshModelsAsync();
            if (IsCurrent)
            {
                _modelRefreshOk = refreshed;
                _modelRefreshStatus = refreshed ? "Models refreshed." : "Couldn’t refresh. Showing saved models.";
            }
        }
        finally { _refreshingModels = false; }
    }

    private bool HasModels => State.Catalog?.EnabledModels.Any(m => m.Enabled) == true;
    private string ActiveModelLabel => State.BotModelUnavailable ? "Choose model" :
        SelectedModel?.DisplayName ?? (State.Catalog is null ? Capabilities?.ActiveModelId : null) ?? "Connect model";
    private string ActiveProviderKey => SelectedModel?.ProviderKey ?? "Workspace";
    private bool ActiveModelSupportsAudio => SelectedModel?.SupportsAudioInput ?? Capabilities?.ModelSupportsAudio ?? false;

    private bool ShowQuickBar
    {
        get
        {
            if (_recording)
                return false;
            if (_quickBarPinned)
                return true;
            if (_quickBarDismissedText is not null && string.Equals(_quickBarDismissedText, Text, StringComparison.Ordinal))
                return false;
            // "/" and "@" open ComposerContext's slash (commands + skills) and @file menus; "$" stays here.
            return DetectQuickTrigger().Kind == QuickTriggerKind.Skill;
        }
    }

    /// <summary>Strict 1 → 2 → 3 resolution: model audio, then browser STT, then the HomeLab proxy (with optional user preference).</summary>
    public VoiceInputTier ActiveTier
    {
        get
        {
            if (_preferredTier is { } preferred && IsTierAvailable(preferred))
                return preferred;

            if (SelectedModel is null && Capabilities is null && _browserStt is null && BrowserSttAvailable is null)
                return State.ActiveModel?.SupportsAudioInput == true ? VoiceInputTier.ModelAudio : VoiceInputTier.Unavailable;
            foreach (var tier in TierOrder)
            {
                if (IsTierAvailable(tier))
                    return tier;
            }

            return VoiceInputTier.Unavailable;
        }
    }

    internal bool IsTierAvailable(VoiceInputTier tier) => tier switch
    {
        VoiceInputTier.ModelAudio => ActiveModelSupportsAudio,
        VoiceInputTier.BrowserStt => BrowserSttAvailable ?? _browserStt
            ?? Capabilities?.RecommendedTier == VoiceInputTier.BrowserStt,
        VoiceInputTier.HomeLabSttProxy => Capabilities?.HomeLabProxyConfigured ?? false,
        _ => false
    };

    protected override async Task OnInitializedAsync()
    {
        _scope = State.ProjectScope;
        if (_text.Length == 0 && State.DraftFor(_scope) is { Length: > 0 } restored)
            _text = restored;
        _autoSend = AutoSendVoice;
        _compactMenuOpen = CompactMenuInitiallyOpen;
        _quickBarPinned = QuickBarInitiallyOpen;
        _lastStreaming = IsBotStreaming;
        _planMode = PlanModeInitially;
        _effort = EffortLevels.FirstOrDefault(e => string.Equals(e, State.BotModel?.Effort ?? DefaultEffort,
            StringComparison.OrdinalIgnoreCase)) ?? "Medium";

        if (Capabilities is null && State.Viewer is { } viewer && Optional<INoeVoiceCapabilityService>() is { } voice)
        {
            try
            {
                Capabilities = await voice.GetCapabilitiesAsync(viewer, State.FocusedProject?.BotThreadId);
            }
            catch (Exception ex) when (ex is InvalidOperationException or HttpRequestException)
            {
            }
        }
    }

    protected override bool ShouldRenderOnStateChange(NoeStateChange change)
    {
        var streaming = IsBotStreaming;
        if (change.Area == NoeStateArea.Stream && streaming == _lastStreaming)
            return false;

        _lastStreaming = streaming;
        return true;
    }

    protected override Task OnStateChangedAsync(NoeStateChange change)
    {
        if (change.Area == NoeStateArea.Teams && State.BotModel is { } model)
            _effort = EffortLevels.FirstOrDefault(e => string.Equals(e, model.Effort, StringComparison.OrdinalIgnoreCase)) ?? "Medium";
        return Task.CompletedTask;
    }

    protected override async Task OnAfterRenderAsync(bool firstRender)
    {
        if (!firstRender)
            return;

        _self = DotNetObjectReference.Create(this);
        var draft = await InvokeModuleAsync<string?>("/js/noe-ui.js", "bindComposer", TextareaElement, _self, _scope);
        if (IsCurrent && State.FocusedProject is { } project)
        {
            _imageThread = project.BotThreadId.Value;
            await InvokeModuleVoidAsync("/js/composer-images.js", "bindImagePaste", TextareaElement, _self, _imageThread, State.MaxImageBytes);
            var saved = await InvokeModuleAsync<NoePastedImage[]>("/js/composer-images.js", "savedImages", _imageThread) ?? [];
            if (saved.Length > 0 && IsCurrent)
            {
                foreach (var image in saved.Where(ValidImage).Take(MaxAttachments - _attachments.Count))
                    _attachments.Add(ToAttachment(image));
                StateHasChanged();
            }
        }
        if (PickerInitiallyOpen)
            await InvokeModuleVoidAsync("/js/noe-ui.js", "openBotPicker", _pickerId);
        var probe = await InvokeModuleAsync<VoiceProbe?>("/js/noe-ui.js", "voiceProbe");
        if (!IsCurrent)
            return;
        if (probe is not null)
            _browserStt = probe.SpeechRecognition;
        if (!string.IsNullOrEmpty(draft) && string.IsNullOrEmpty(Text))
            Text = draft;
        if (probe is not null || !string.IsNullOrEmpty(draft))
            StateHasChanged();
        if (HasDiscoverableModels)
            await State.DiscoverModelsAsync();
    }

    [JSInvokable]
    public async Task SubmitFromKeyboard(string value, bool queue)
    {
        if (!IsCurrent || _sending) return;
        Text = value;
        await SendTurnAsync(false, forceNextTurn: queue);
        // JSInvokable callbacks do not get the render scheduled by a Blazor event.
        if (IsCurrent) StateHasChanged();
    }

    private Task SubmitAsync() => SendTurnAsync(false);

    private Task QueueDraftAsync() => SendTurnAsync(true);

    private async Task SendTurnAsync(bool queue, bool forceNextTurn = false)
    {
        if (!IsCurrent || !CanSend)
            return;

        _compactMenuOpen = false;
        _quickBarPinned = false;
        _quickBarDismissedText = null;

        if (!queue && !forceNextTurn && _attachments.Count == 0 && await TryExecuteQuickCommandAsync(Text.Trim()))
            return;

        if (State.BotModelUnavailable)
        {
            await InvokeModuleVoidAsync("/js/noe-ui.js", "openBotPicker", _pickerId);
            return;
        }
        _sending = true;
        // Keyboard sends arrive through JS interop, which gets no automatic render: show the pending state now.
        StateHasChanged();
        var text = Text;
        var attachments = _attachments.ToArray();
        var tier = _transcribedBy ?? (attachments.Any(static a => a.Kind == "audio") ? VoiceInputTier.ModelAudio : null);
        try
        {
            var result = await State.SendMessageAsync(text, attachments, tier is { } t ? NoeUiFormat.TierLabel(t) : null,
                mode: queue ? "queue" : !forceNextTurn && ShouldSteer ? "steer" : "send", turn: CurrentTurn);
            if (result.Accepted)
            {
                // A dispatch can finish after the user has started the next draft.
                if (Text == text)
                {
                    await ClearDraftAsync(text);
                }
                foreach (var attachment in attachments) _attachments.Remove(attachment);
                if (attachments.Any(static a => a.Kind == "image")) await SaveImagesAsync();
                _transcribedBy = null;
                await InvokeModuleVoidAsync("/js/noe-ui.js", "followLatest");
            }

            await OnSent.InvokeAsync(result);
        }
        finally
        {
            _sending = false;
        }
    }

    /// <summary>
    /// Empties the composer once its text was used. Both saved copies go before the box looks empty: the server's now
    /// rather than at its next coalesced write, so a reload right after sending can't bring the message back.
    /// </summary>
    private async Task ClearDraftAsync(string? submitted = null)
    {
        Text = string.Empty;
        await State.FlushUiStateAsync();
        if (submitted is null)
            await InvokeModuleVoidAsync("/js/noe-ui.js", "clearDraft", _scope);
        else
            await InvokeModuleVoidAsync("/js/noe-ui.js", "clearDraft", _scope, submitted);
    }

    private async Task<bool> TryExecuteQuickCommandAsync(string trimmed)
    {
        if (string.Equals(trimmed, "/compact", StringComparison.OrdinalIgnoreCase))
        {
            if (await State.ControlAsync("compact"))
            {
                await ClearDraftAsync();
            }

            return true;
        }

        if (string.Equals(trimmed, "/fleet", StringComparison.OrdinalIgnoreCase) && Nav is not null)
        {
            await ClearDraftAsync();
            Nav.NavigateTo("/settings/fleet");
            return true;
        }

        if (string.Equals(trimmed, "/soul", StringComparison.OrdinalIgnoreCase) && State.FocusedProject is not null)
        {
            await ClearDraftAsync();
            State.OpenSidePane(NoeSidePaneTab.Soul);
            return true;
        }

        if (string.Equals(trimmed, "/mission", StringComparison.OrdinalIgnoreCase) && State.FocusedProject is not null)
        {
            await ClearDraftAsync();
            State.OpenSidePane(NoeSidePaneTab.Checklist);
            return true;
        }

        return false;
    }

    private Task StopAsync() => State.ControlAsync("interrupt");

    private async Task SteerAsync()
    {
        if (string.IsNullOrWhiteSpace(Text))
            return;
        var text = Text;
        if (await State.ControlAsync("steer", text.Trim()) && Text == text)
        {
            await ClearDraftAsync(text);
        }
    }

    private Task CompactAsync() => State.ControlAsync("compact");

    private void SetAutoSend(bool value) => _autoSend = value;

    private void OnTextInput(string? value) => Text = value ?? string.Empty;

    // ------------------------------------------------------------------ compact mobile controls menu

    private void ToggleCompactMenu()
    {
        _compactMenuOpen = !_compactMenuOpen;
        if (_compactMenuOpen)
        {
            _quickBarPinned = false;
        }
    }

    private void CloseCompactMenu() => _compactMenuOpen = false;

    private void SelectVoiceTier(VoiceInputTier? tier)
    {
        if (tier is { } requested && !IsTierAvailable(requested))
            return;

        _preferredTier = tier;
        _compactMenuOpen = false;
    }

    private async Task CompactStopAsync()
    {
        _compactMenuOpen = false;
        await StopAsync();
    }

    private async Task CompactSteerAsync()
    {
        _compactMenuOpen = false;
        await SteerAsync();
    }

    private async Task CompactContextAsync()
    {
        _compactMenuOpen = false;
        await CompactAsync();
    }

    private Task TriggerCommandPrefixAsync() => TriggerQuickPrefixAsync("/");
    private Task TriggerRepoPrefixAsync() => TriggerQuickPrefixAsync("@");
    private Task TriggerSkillPrefixAsync() => TriggerQuickPrefixAsync("$");

    private async Task TriggerQuickPrefixAsync(string prefix)
    {
        _compactMenuOpen = false;
        if (string.IsNullOrWhiteSpace(Text))
            Text = prefix;
        else if (char.IsWhiteSpace(Text[^1]))
            Text = string.Concat(Text, prefix);
        else
            Text = string.Concat(Text, " ", prefix);

        _quickBarPinned = false;
        _quickBarDismissedText = null;
        try
        {
            await TextareaElement.FocusAsync();
        }
        catch (Exception ex) when (IsInteropUnavailable(ex))
        {
        }
    }

    // ------------------------------------------------------------------ model & effort picker

    private async Task SelectModelAsync(TeamModelOptionDto? model)
    {
        if (!CanChooseModel || !IsCurrent) return;
        _savingModel = true;
        try
        {
            if (await State.ChooseBotModelAsync(_scope, model, _effort) && IsCurrent)
                await InvokeModuleVoidAsync("/js/noe-ui.js", "closeBotPicker", _pickerId);
        }
        finally { _savingModel = false; }
    }

    private async Task SelectEffortAsync(string level)
    {
        if (!CanChooseModel || !IsCurrent || State.BotModelUnavailable) return;
        _savingModel = true;
        try
        {
            if (await State.ChooseBotModelAsync(_scope, State.BotModel?.Model is null ? null : SelectedModel, level))
                _effort = level;
        }
        finally { _savingModel = false; }
    }

    private void TogglePlanMode() => _planMode = !_planMode;

    // ------------------------------------------------------------------ quick command / context bar

    private void ToggleQuickBar()
    {
        _quickBarPinned = !_quickBarPinned;
        _quickBarDismissedText = null;
        if (_quickBarPinned)
        {
            _compactMenuOpen = false;
        }
    }

    private void DismissQuickBar()
    {
        _quickBarPinned = false;
        _quickBarDismissedText = Text;
    }

    private QuickTrigger DetectQuickTrigger()
    {
        if (string.IsNullOrEmpty(Text))
            return default;

        var trimmedStart = Text.TrimStart();
        if (trimmedStart.StartsWith('/'))
        {
            var firstWs = trimmedStart.IndexOfAny([' ', '\t', '\r', '\n']);
            if (firstWs < 0)
            {
                var startIdx = Text.Length - trimmedStart.Length;
                return new QuickTrigger(QuickTriggerKind.Command, trimmedStart[1..], startIdx);
            }
        }

        if (char.IsWhiteSpace(Text[^1]))
            return default;

        var lastWs = Text.LastIndexOfAny([' ', '\t', '\r', '\n']);
        var tokenStart = lastWs + 1;
        var token = Text[tokenStart..];
        if (token.Length > 0)
        {
            if (token[0] == '@')
                return new QuickTrigger(QuickTriggerKind.Repo, token[1..], tokenStart);
            if (token[0] == '$')
                return new QuickTrigger(QuickTriggerKind.Skill, token[1..], tokenStart);
        }

        return default;
    }

    private IReadOnlyList<QuickCommandOption> MatchingCommands(QuickTrigger trigger)
    {
        if (trigger.Kind is QuickTriggerKind.Repo or QuickTriggerKind.Skill)
            return [];
        if (trigger.Kind == QuickTriggerKind.Command && !string.IsNullOrEmpty(trigger.Query))
            return BuiltInCommands.Where(c => c.Token[1..].Contains(trigger.Query, StringComparison.OrdinalIgnoreCase)
                || c.Description.Contains(trigger.Query, StringComparison.OrdinalIgnoreCase)).ToArray();
        return BuiltInCommands;
    }

    private IReadOnlyList<ProjectRepoSummary> MatchingRepos(QuickTrigger trigger)
    {
        if (trigger.Kind is QuickTriggerKind.Command or QuickTriggerKind.Skill)
            return [];
        var repos = State.Workboard?.Repositories;
        if (repos is not { Count: > 0 })
            return [];
        if (trigger.Kind == QuickTriggerKind.Repo && !string.IsNullOrEmpty(trigger.Query))
            return repos.Where(r => r.Alias.Contains(trigger.Query, StringComparison.OrdinalIgnoreCase)
                || r.DefaultBranch.Contains(trigger.Query, StringComparison.OrdinalIgnoreCase)).ToArray();
        return repos;
    }

    private IReadOnlyList<LearnedSkillSummary> MatchingSkills(QuickTrigger trigger)
    {
        if (trigger.Kind is QuickTriggerKind.Command or QuickTriggerKind.Repo)
            return [];
        var enabled = State.Skills.Where(static s => s.Enabled).ToArray();
        if (enabled.Length == 0)
            return [];
        if (trigger.Kind == QuickTriggerKind.Skill && !string.IsNullOrEmpty(trigger.Query))
            return enabled.Where(s => s.Slug.Contains(trigger.Query, StringComparison.OrdinalIgnoreCase)
                || s.Name.Contains(trigger.Query, StringComparison.OrdinalIgnoreCase)).ToArray();
        return enabled;
    }

    internal static string QuickTriggerToken(QuickTriggerKind kind) => kind switch
    {
        QuickTriggerKind.Command => "command",
        QuickTriggerKind.Repo => "repo",
        QuickTriggerKind.Skill => "skill",
        _ => "all"
    };

    internal static string QuickBarIcon(QuickTriggerKind kind) => kind switch
    {
        QuickTriggerKind.Command => "square-slash",
        QuickTriggerKind.Repo => "folder-git-2",
        QuickTriggerKind.Skill => "wand-sparkles",
        _ => "at-sign"
    };

    internal static string QuickBarHeading(QuickTriggerKind kind) => kind switch
    {
        QuickTriggerKind.Command => "Commands",
        QuickTriggerKind.Repo => "Project repositories",
        QuickTriggerKind.Skill => "Learned skills",
        _ => "Quick commands, repos & skills"
    };

    private async Task InsertQuickTokenAsync(string token)
    {
        var trigger = DetectQuickTrigger();
        if (trigger.Kind != QuickTriggerKind.None && trigger.StartIndex >= 0 && trigger.StartIndex <= Text.Length)
        {
            Text = string.Concat(Text[..trigger.StartIndex], token, " ");
        }
        else if (string.IsNullOrWhiteSpace(Text))
        {
            Text = token + " ";
        }
        else if (char.IsWhiteSpace(Text[^1]))
        {
            Text = string.Concat(Text, token, " ");
        }
        else
        {
            Text = string.Concat(Text, " ", token, " ");
        }

        _quickBarPinned = false;
        _quickBarDismissedText = null;
        try
        {
            await TextareaElement.FocusAsync();
        }
        catch (Exception ex) when (IsInteropUnavailable(ex))
        {
        }
    }

    [JSInvokable]
    public int BeginImagePaste(int count)
    {
        if (!IsCurrent || _recording || _sending || count <= 0)
            return 0;
        if (_pastingImages)
        {
            State.ShowToast("info", "Uploading images", "Wait for the current upload to finish before pasting again.");
            return 0;
        }

        var slots = Math.Max(0, MaxAttachments - _attachments.Count);
        if (count > slots)
            State.ShowToast("warning", "Too many files", $"A message can hold {MaxAttachments} attachments. The extra images were left out.");
        if (slots == 0)
            return 0;

        _pastingImages = true;
        StateHasChanged();
        return Math.Min(slots, count);
    }

    [JSInvokable]
    public void AddPastedImage(NoePastedImage image)
    {
        if (!IsCurrent || !_pastingImages)
            return;
        if (_attachments.Count >= MaxAttachments)
        {
            State.ShowToast("warning", "Too many files", $"A message can hold {MaxAttachments} attachments.");
            return;
        }
        if (!ValidImage(image))
        {
            State.ShowToast("error", "Image not attached", "The uploaded image or preview is invalid. Try pasting it again.");
            return;
        }

        _attachments.Add(ToAttachment(image));
        StateHasChanged();
        _ = SaveImagesAsync();
    }

    private string? _imageThread;

    private bool ValidImage(NoePastedImage image) =>
        !string.IsNullOrWhiteSpace(image.Id) && !string.IsNullOrWhiteSpace(image.Name)
        && image.Name.Length <= 255 && NoeAppState.SupportedImageType(image.MediaType)
        && image.SizeBytes >= 12 && image.SizeBytes <= State.MaxImageBytes
        && image.Preview is { Length: > 0 and <= 24576 }
        && image.Preview.StartsWith("data:image/jpeg;base64,", StringComparison.Ordinal);

    private static NoeComposerAttachment ToAttachment(NoePastedImage image) =>
        new("att-" + Guid.NewGuid().ToString("N")[..10], image.Name, "image", MediaType: image.MediaType,
            SizeBytes: image.SizeBytes, UploadId: image.Id, Preview: image.Preview);

    /// <summary>Mirrors the attached images into the tab, so a reload or a visit to another page keeps them.</summary>
    private Task SaveImagesAsync() => _imageThread is null ? Task.CompletedTask : InvokeModuleVoidAsync(
        "/js/composer-images.js", "saveImages", _imageThread, _attachments.Where(static a => a.Kind == "image")
            .Select(static a => new { id = a.UploadId, name = a.Name, mediaType = a.MediaType, sizeBytes = a.SizeBytes, preview = a.Preview }).ToArray());

    [JSInvokable]
    public void ImagePasteFailed(string message)
    {
        if (IsCurrent && _pastingImages)
            State.ShowToast("error", "Image not attached", message);
    }

    [JSInvokable]
    public void EndImagePaste()
    {
        _pastingImages = false;
        if (IsCurrent)
            StateHasChanged();
    }

    private async Task AttachFilesAsync(InputFileChangeEventArgs e)
    {
        // GetMultipleFiles throws when the picker returned more files than its limit.
        var files = e.GetMultipleFiles(Math.Max(1, e.FileCount));
        if (files.Count > MaxAttachments - _attachments.Count)
            State.ShowToast("warning", "Too many files", $"A message can hold {MaxAttachments} attachments. The extra files were left out.");

        foreach (var file in files)
        {
            if (_attachments.Count >= MaxAttachments)
                break;
            if (file.Size > MaxSnippetBytes)
            {
                State.ShowToast("warning", "File too large", $"{file.Name} is over {NoeUiFormat.Bytes(MaxSnippetBytes)}; attach a smaller snippet.");
                continue;
            }

            string text;
            try
            {
                await using var stream = file.OpenReadStream(MaxSnippetBytes);
                using var reader = new StreamReader(stream);
                text = await reader.ReadToEndAsync();
            }
            catch (Exception ex) when (IsInteropUnavailable(ex) || ex is IOException or OperationCanceledException)
            {
                if (_disposed)
                    return;
                State.ShowToast("error", "File not attached", $"{file.Name} couldn't be read. Try adding it again.");
                continue;
            }

            if (_disposed)
                return;
            _attachments.Add(new NoeComposerAttachment("att-" + Guid.NewGuid().ToString("N")[..10], file.Name, "file", text,
                MediaType: file.ContentType, SizeBytes: file.Size));
        }
    }

    private Task Remove(string id)
    {
        _attachments.RemoveAll(a => a.Id == id);
        return SaveImagesAsync();
    }

    // ------------------------------------------------------------------ composer context (@file, slash skills, stash)

    private async Task OnContextTextChangedAsync(string value)
    {
        Text = value;
        _quickBarDismissedText = null;
        try
        {
            await TextareaElement.FocusAsync();
        }
        catch (Exception ex) when (IsInteropUnavailable(ex))
        {
        }
    }

    private void OnContextAttach(NoeComposerAttachment attachment)
    {
        if (_attachments.Count >= MaxAttachments || _attachments.Any(a => a.Kind == "file" && a.Name == attachment.Name))
            return;
        _attachments.Add(attachment);
    }

    // ------------------------------------------------------------------ voice

    private async Task MicDownAsync(PointerEventArgs e)
    {
        if (_recording)
        {
            await StopRecordingAsync();
            return;
        }

        _pressedAt = Environment.TickCount64;
        _holdStarted = await StartRecordingAsync();
    }

    private async Task MicUpAsync(PointerEventArgs e)
    {
        // Hold-to-talk: releasing after a deliberate hold stops; a quick tap keeps recording until the next tap.
        if (_recording && _holdStarted && Environment.TickCount64 - _pressedAt > 350)
            await StopRecordingAsync();
        _holdStarted = false;
    }

    private async Task MicKeyAsync(KeyboardEventArgs e)
    {
        if (e.Key is not ("Enter" or " "))
            return;
        if (_recording)
            await StopRecordingAsync();
        else
            await StartRecordingAsync();
    }

    private async Task<bool> StartRecordingAsync()
    {
        var tier = ActiveTier;
        if (tier == VoiceInputTier.Unavailable)
            return false;

        _compactMenuOpen = false;
        _quickBarPinned = false;
        _self ??= DotNetObjectReference.Create(this);
        var started = await InvokeModuleAsync<bool>("/js/noe-ui.js", "voiceStart", _self, new
        {
            tier = (int)tier,
            meter = _voiceControls?.MeterElement ?? default,
            timer = _voiceControls?.TimerElement ?? default,
            owner = _inputId,
            proxyAvailable = Capabilities?.HomeLabProxyConfigured ?? false,
            maxAudioBytes = Capabilities?.MaxAudioBytes ?? 10 * 1024 * 1024,
            threadId = State.FocusedProject?.BotThreadId.Value
        });
        if (!IsCurrent)
        {
            await InvokeModuleVoidAsync("/js/noe-ui.js", "voiceCancel", _inputId);
            return false;
        }
        _recording = started;
        if (!started)
            State.ShowToast("warning", "Microphone unavailable", "Allow microphone access or type your message.");
        return started;
    }

    private async Task StopRecordingAsync()
    {
        if (!_recording)
            return;

        _recording = false;
        var result = await InvokeModuleAsync<NoeVoiceResult?>("/js/noe-ui.js", "voiceStop");
        await ApplyVoiceResultAsync(result);
    }

    private async Task CancelRecordingAsync()
    {
        _recording = false;
        await InvokeModuleVoidAsync("/js/noe-ui.js", "voiceCancel");
    }

    /// <summary>Applies a finished recording: Tier 1 attaches a playable snippet, Tiers 2 / 3 fill the textarea.</summary>
    public async Task ApplyVoiceResultAsync(NoeVoiceResult? result)
    {
        if (!IsCurrent)
            return;
        if (result is null || result.Error is { Length: > 0 })
        {
            State.ShowToast("error", "Voice input failed", result?.Error ?? "No audio was captured.");
            return;
        }

        if (result.Kind == "audio" && result.PlaybackUrl is { Length: > 0 } url)
        {
            if (string.IsNullOrWhiteSpace(result.SnippetId))
            {
                State.ShowToast("error", "Voice input failed", "The upload did not return a snippet ID.");
                return;
            }
            _attachments.Add(new NoeComposerAttachment(result.SnippetId,
                "voice snippet", "audio", null, url, result.MediaType, result.SizeBytes, result.DurationSeconds));
        }
        else if (result.Text is { Length: > 0 } text)
        {
            Text = string.IsNullOrWhiteSpace(Text) ? text.Trim() : $"{Text.TrimEnd()} {text.Trim()}";
            _transcribedBy = result.Tier;
        }
        else
        {
            State.ShowToast("info", "Nothing heard", "Try again a little closer to the microphone.");
            return;
        }

        if (_autoSend)
            await SubmitAsync();
        StateHasChanged();
    }

    [JSInvokable]
    public Task OnVoiceEnded(NoeVoiceResult? result) => InvokeAsync(async () =>
    {
        if (!_recording)
            return;
        _recording = false;
        await ApplyVoiceResultAsync(result);
    });

    protected override async ValueTask DisposeCoreAsync()
    {
        _disposed = true;
        _attachments.Clear();
        Text = string.Empty;
        // First: once the textarea leaves the DOM its reference resolves to null and its window listeners would leak.
        await InvokeModuleVoidAsync("/js/composer-images.js", "unbindImagePaste", TextareaElement);
        await InvokeModuleVoidAsync("/js/noe-ui.js", "unbindComposer", TextareaElement);
        if (State.ProjectScope != _scope)
            await InvokeModuleVoidAsync("/js/noe-ui.js", "clearDraft", _scope);
        await InvokeModuleVoidAsync("/js/noe-ui.js", "voiceCancel", _inputId);
        _self?.Dispose();
    }

    private sealed record VoiceProbe(bool SpeechRecognition, bool MediaRecorder, bool SecureContext);
    public sealed record QuickCommandOption(string Token, string Description, string Icon);
    public enum QuickTriggerKind { None, Command, Repo, Skill }
    internal readonly record struct QuickTrigger(QuickTriggerKind Kind, string Query, int StartIndex);
}
