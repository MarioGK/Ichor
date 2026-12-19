using System.Buffers;
using System.IO.Pipelines;
using Microsoft.AspNetCore.Components;
using Noe.Abstractions.Ui;
using Noe.Contracts.Ui;
using Noe.Primitives;

namespace Noe.Web.Sse;

/// <summary>
/// <see cref="IDatastarStream"/> with the extras the Noe transport needs: pre-formatted frame fan-out and
/// explicit flush batching.
/// </summary>
public interface IDatastarFrameStream : IDatastarStream
{
    /// <summary>When <see langword="true"/> (default) every frame is flushed as soon as it is written.</summary>
    bool AutoFlush { get; set; }

    /// <summary>
    /// Writes complete, already formatted SSE frame bytes (see <see cref="DatastarSseFormatter"/>) without re-rendering
    /// or re-formatting, so one rendered frame can be shared by N viewers. <paramref name="eventId"/> must match the
    /// <c>id:</c> inside the frame (if any) and only updates <see cref="IDatastarStream.LastEventId"/>.
    /// </summary>
    ValueTask WriteRawFrameAsync(ReadOnlyMemory<byte> preRenderedFrame, long? eventId, CancellationToken ct);
}

/// <summary>Thrown when a flush does not complete within the flush timeout (a stalled or very slow client).</summary>
public sealed class SseFlushTimeoutException(TimeSpan timeout)
    : TimeoutException($"SSE flush did not complete within {timeout.TotalMilliseconds:0} ms; closing the stream.")
{
    public TimeSpan Timeout { get; } = timeout;
}

/// <summary>
/// Zero-dependency Datastar 1.0.5 SSE emitter writing straight into a <see cref="PipeWriter"/> (plan §18.5, F01:
/// 0 B/frame, sub-microsecond per frame). Not thread-safe: one writer loop owns an instance.
/// </summary>
public sealed class PipeDatastarStream : IDatastarFrameStream
{
    private readonly PipeWriter _output;
    private readonly IRazorFragmentRenderer? _renderer;
    private readonly TimeSpan _flushTimeout;
    private readonly TimeProvider _timeProvider;
    private readonly bool _leaveOpen;
    private long _lastEventId;
    private int _disposed;

    /// <param name="output">The SSE body (usually <c>HttpResponse.BodyWriter</c>).</param>
    /// <param name="renderer">Renders <see cref="PatchElementsAsync{TComponent}"/> components; optional.</param>
    /// <param name="flushTimeout">Maximum time a flush may block; <see cref="Timeout.InfiniteTimeSpan"/> disables it.</param>
    /// <param name="timeProvider">Clock for the flush timeout.</param>
    /// <param name="initialEventId">Seed for <see cref="LastEventId"/> (the resume cursor).</param>
    /// <param name="leaveOpen">When <see langword="false"/>, disposal completes <paramref name="output"/>.</param>
    public PipeDatastarStream(
        PipeWriter output,
        IRazorFragmentRenderer? renderer = null,
        TimeSpan? flushTimeout = null,
        TimeProvider? timeProvider = null,
        long initialEventId = 0,
        bool leaveOpen = true)
    {
        ArgumentNullException.ThrowIfNull(output);
        TimeSpan timeout = flushTimeout ?? NoeWebOptions.DefaultFlushTimeout;
        if (timeout != Timeout.InfiniteTimeSpan)
            ArgumentOutOfRangeException.ThrowIfLessThanOrEqual(timeout, TimeSpan.Zero, nameof(flushTimeout));

        _output = output;
        _renderer = renderer;
        _flushTimeout = timeout;
        _timeProvider = timeProvider ?? TimeProvider.System;
        _lastEventId = initialEventId;
        _leaveOpen = leaveOpen;
    }

    public long LastEventId => Volatile.Read(ref _lastEventId);

    public bool AutoFlush { get; set; } = true;

    public TimeSpan FlushTimeout => _flushTimeout;

    public ValueTask PatchElementsAsync(PatchElements patch, long? eventId, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(patch);
        return PatchElementsDirectAsync(patch.Html.Span, patch.Selector, patch.Mode, patch.UseViewTransition, eventId, ct);
    }

    internal ValueTask PatchElementsDirectAsync(
        ReadOnlySpan<byte> htmlUtf8,
        string? selector,
        PatchMode mode,
        bool useViewTransition,
        long? eventId,
        CancellationToken ct)
    {
        ThrowIfUnusable(ct);
        DatastarSseFormatter.WritePatchElements(_output, htmlUtf8, selector, mode, useViewTransition, eventId);
        return Complete(eventId, ct);
    }

    public async ValueTask PatchElementsAsync<TComponent>(
        string? selector,
        PatchMode mode,
        ParameterView parameters,
        long? eventId,
        CancellationToken ct)
        where TComponent : IComponent
    {
        if (_renderer is null)
            throw new InvalidOperationException("This Datastar stream was created without an IRazorFragmentRenderer.");

        ThrowIfUnusable(ct);
        using PooledHtml html = await _renderer.RenderToBufferAsync<TComponent>(parameters, ct).ConfigureAwait(false);
        ThrowIfUnusable(ct);
        DatastarSseFormatter.WritePatchElements(_output, html.Span, selector, mode, useViewTransition: false, eventId);
        await Complete(eventId, ct).ConfigureAwait(false);
    }

    public ValueTask PatchSignalsAsync(ReadOnlyMemory<byte> signalsJson, bool onlyIfMissing, long? eventId, CancellationToken ct) =>
        PatchSignalsDirectAsync(signalsJson.Span, onlyIfMissing, eventId, ct);

    internal ValueTask PatchSignalsDirectAsync(
        ReadOnlySpan<byte> signalsJsonUtf8,
        bool onlyIfMissing,
        long? eventId,
        CancellationToken ct)
    {
        ThrowIfUnusable(ct);
        DatastarSseFormatter.WritePatchSignals(_output, signalsJsonUtf8, onlyIfMissing, eventId);
        return Complete(eventId, ct);
    }

    public ValueTask CommentAsync(string text, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(text);
        ThrowIfUnusable(ct);
        DatastarSseFormatter.WriteComment(_output, text);
        return Complete(eventId: null, ct);
    }

    public ValueTask WriteRawFrameAsync(ReadOnlyMemory<byte> preRenderedFrame, long? eventId, CancellationToken ct)
    {
        ThrowIfUnusable(ct);
        if (!preRenderedFrame.IsEmpty)
            _output.Write(preRenderedFrame.Span);
        return Complete(eventId, ct);
    }

    public ValueTask FlushAsync(CancellationToken ct)
    {
        ObjectDisposedException.ThrowIf(Volatile.Read(ref _disposed) != 0, this);
        return FlushCore(eventId: null, ct);
    }

    public ValueTask DisposeAsync()
    {
        if (Interlocked.Exchange(ref _disposed, 1) != 0 || _leaveOpen)
            return ValueTask.CompletedTask;

        return _output.CompleteAsync();
    }

    private ValueTask Complete(long? eventId, CancellationToken ct)
    {
        if (!AutoFlush)
        {
            if (eventId is { } id)
                Volatile.Write(ref _lastEventId, id);
            return ValueTask.CompletedTask;
        }

        return FlushCore(eventId, ct);
    }

    private ValueTask FlushCore(long? eventId, CancellationToken ct)
    {
        ValueTask<FlushResult> flush = _output.FlushAsync(ct);
        if (flush.IsCompletedSuccessfully)
        {
            ThrowIfFlushFailed(flush.Result, ct);
            if (eventId is { } id)
                Volatile.Write(ref _lastEventId, id);
            return ValueTask.CompletedTask;
        }

        return AwaitFlushAsync(flush, eventId, ct);
    }

    private async ValueTask AwaitFlushAsync(ValueTask<FlushResult> flush, long? eventId, CancellationToken ct)
    {
        FlushResult result;
        if (flush.IsCompleted || _flushTimeout == Timeout.InfiniteTimeSpan)
        {
            result = await flush.ConfigureAwait(false);
        }
        else
        {
            Task<FlushResult> pending = flush.AsTask();
            if (pending.IsCompleted)
            {
                result = await pending.ConfigureAwait(false);
            }
            else
            {
                try
                {
                    result = await pending.WaitAsync(_flushTimeout, _timeProvider, ct).ConfigureAwait(false);
                }
                catch (TimeoutException)
                {
                    // Unblock the writer, observe the cancelled flush, and report the stalled client.
                    _output.CancelPendingFlush();
                    try
                    {
                        await pending.ConfigureAwait(false);
                    }
                    catch (Exception)
                    {
                        // The flush is abandoned either way.
                    }

                    throw new SseFlushTimeoutException(_flushTimeout);
                }
            }
        }

        ThrowIfFlushFailed(result, ct);
        if (eventId is { } id)
            Volatile.Write(ref _lastEventId, id);
    }

    private static void ThrowIfFlushFailed(FlushResult result, CancellationToken ct)
    {
        if (result.IsCanceled)
        {
            ct.ThrowIfCancellationRequested();
            throw new OperationCanceledException("The SSE flush was cancelled.");
        }

        if (result.IsCompleted)
            throw new OperationCanceledException("The SSE client is gone (the response reader completed).");
    }

    private void ThrowIfUnusable(CancellationToken ct)
    {
        ObjectDisposedException.ThrowIf(Volatile.Read(ref _disposed) != 0, this);
        ct.ThrowIfCancellationRequested();
    }
}
