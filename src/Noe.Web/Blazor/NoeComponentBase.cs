using Microsoft.AspNetCore.Components;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.JSInterop;
using Noe.Web.Blazor.State;

namespace Noe.Web.Blazor;

/// <summary>
/// Base for Noe Blazor components: resolves every dependency optionally (isolated <c>HtmlRenderer</c> renders never
/// fail on missing DI), subscribes to <see cref="NoeAppState.Changed"/> and re-renders through
/// <c>InvokeAsync(StateHasChanged)</c>, and loads ES modules lazily with disconnect-safe interop helpers.
/// </summary>
public abstract class NoeComponentBase : ComponentBase, IAsyncDisposable
{
    private NoeAppState? _state;
    private NoeAppState? _ownedState;
    private readonly Dictionary<string, Task<IJSObjectReference?>> _modules = new(StringComparer.Ordinal);
    private bool _subscribed;
    private bool _disposing;

    [Inject] protected IServiceProvider Services { get; set; } = default!;

    /// <summary>Optional explicit state (tests); otherwise the circuit's scoped <see cref="NoeAppState"/>.</summary>
    [Parameter] public NoeAppState? AppState { get; set; }

    [CascadingParameter] private NoeAppState? CascadedState { get; set; }
    [CascadingParameter] private BrowserTime? CascadedTime { get; set; }

    protected BrowserTime LocalTime => CascadedTime ?? BrowserTime.Fallback;

    protected NoeAppState State => AppState ?? CascadedState
        ?? (_state ??= Services.GetService<NoeAppState>() ?? (_ownedState = new NoeAppState(Services)));

    protected IJSRuntime? Js
    {
        get
        {
            if (_disposing)
                return null;
            try
            {
                return Services.GetService<IJSRuntime>();
            }
            catch (ObjectDisposedException)
            {
                return null;
            }
        }
    }

    protected NavigationManager? Nav => Services.GetService<NavigationManager>();

    protected T? Optional<T>() where T : class => Services.GetService<T>();

    /// <summary>
    /// Areas that trigger a re-render; <c>null</c> means every change except <see cref="NoeStateArea.Stream"/>, an empty set
    /// means none. Stream changes arrive many times per second while a bot replies, so a component must ask for them.
    /// </summary>
    protected virtual IReadOnlySet<NoeStateArea>? ObservedAreas => null;

    protected override void OnInitialized()
    {
        // An empty ObservedAreas set means "never re-render on state changes": skip the subscription entirely.
        if (!_subscribed && ObservedAreas is not { Count: 0 })
        {
            State.Changed += HandleStateChanged;
            _subscribed = true;
        }
    }

    private void HandleStateChanged(NoeStateChange change)
    {
        if (_disposing)
            return;

        if (ObservedAreas is { } areas ? !areas.Contains(change.Area) : change.Area == NoeStateArea.Stream)
            return;

        _ = InvokeAsync(async () =>
        {
            if (_disposing)
                return;

            await OnStateChangedAsync(change);
            if (!_disposing && ShouldRenderOnStateChange(change))
                StateHasChanged();
        });
    }

    protected virtual Task OnStateChangedAsync(NoeStateChange change) => Task.CompletedTask;

    protected virtual bool ShouldRenderOnStateChange(NoeStateChange change) => true;

    protected Task<IJSObjectReference?> ImportAsync(string path)
    {
        if (_disposing)
        {
            return _modules.TryGetValue(path, out var existing)
                ? existing
                : Task.FromResult<IJSObjectReference?>(null);
        }

        if (!_modules.TryGetValue(path, out var task))
        {
            task = LoadModuleAsync(path);
            _modules[path] = task;
        }

        return task;
    }

    private async Task<IJSObjectReference?> LoadModuleAsync(string path)
    {
        if (Js is not { } js)
            return null;

        try
        {
            return await js.InvokeAsync<IJSObjectReference>("import", path);
        }
        catch (Exception ex) when (IsInteropUnavailable(ex))
        {
            _modules.Remove(path);
            return null;
        }
    }

    protected async Task InvokeModuleVoidAsync(string path, string identifier, params object?[] args)
    {
        if (await ImportAsync(path) is not { } module)
            return;

        try
        {
            await module.InvokeVoidAsync(identifier, args);
        }
        catch (Exception ex) when (IsInteropUnavailable(ex))
        {
        }
    }

    protected async Task<T?> InvokeModuleAsync<T>(string path, string identifier, params object?[] args)
    {
        if (await ImportAsync(path) is not { } module)
            return default;

        try
        {
            return await module.InvokeAsync<T>(identifier, args);
        }
        catch (Exception ex) when (IsInteropUnavailable(ex))
        {
            return default;
        }
    }

    protected static bool IsInteropUnavailable(Exception ex) =>
        ex is JSDisconnectedException or JSException or InvalidOperationException or TaskCanceledException or ObjectDisposedException;

    protected virtual ValueTask DisposeCoreAsync() => ValueTask.CompletedTask;

    public async ValueTask DisposeAsync()
    {
        _disposing = true;
        if (_subscribed)
        {
            State.Changed -= HandleStateChanged;
            _subscribed = false;
        }

        try
        {
            await DisposeCoreAsync();
        }
        catch (Exception ex) when (IsInteropUnavailable(ex))
        {
        }

        foreach (var task in _modules.Values)
        {
            try
            {
                if (await task is { } module)
                    await module.DisposeAsync();
            }
            catch (Exception ex) when (IsInteropUnavailable(ex))
            {
            }
        }

        _modules.Clear();
        if (_ownedState is not null)
            await _ownedState.DisposeAsync();

        GC.SuppressFinalize(this);
    }
}
