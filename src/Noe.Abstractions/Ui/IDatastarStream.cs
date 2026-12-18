using Microsoft.AspNetCore.Components;
using Noe.Contracts.Ui;
using Noe.Primitives;

namespace Noe.Abstractions.Ui;

public interface IDatastarStream : IAsyncDisposable
{
    long LastEventId { get; }

    ValueTask PatchElementsAsync(PatchElements patch, long? eventId, CancellationToken ct);

    ValueTask PatchElementsAsync<TComponent>(string? selector, PatchMode mode, ParameterView parameters,
        long? eventId, CancellationToken ct) where TComponent : IComponent;

    ValueTask PatchSignalsAsync(ReadOnlyMemory<byte> signalsJson, bool onlyIfMissing, long? eventId, CancellationToken ct);

    ValueTask CommentAsync(string text, CancellationToken ct);

    ValueTask FlushAsync(CancellationToken ct);
}
