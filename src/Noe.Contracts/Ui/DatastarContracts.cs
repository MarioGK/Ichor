using System.Buffers;
using System.Text;
using Noe.Contracts.Queues;
using Noe.Primitives;

namespace Noe.Contracts.Ui;

/// <summary>
/// Thread-safe, double-dispose-safe handle over pooled UTF-8 HTML bytes.
/// Always dispose after flushing the rendered fragment to the response stream.
/// </summary>
public sealed class PooledHtml : IDisposable
{
    public static PooledHtml Empty { get; } = new(null, null, 0, isPoolOwned: false);

    private byte[]? _rentedArray;
    private IMemoryOwner<byte>? _owner;
    private int _disposed;

    private PooledHtml(byte[]? rentedArray, IMemoryOwner<byte>? owner, int length, bool isPoolOwned)
    {
        ArgumentOutOfRangeException.ThrowIfNegative(length);
        _rentedArray = rentedArray;
        _owner = owner;
        Length = length;
        _disposed = isPoolOwned ? 0 : -1;
    }

    public int Length { get; }
    public bool IsDisposed => Volatile.Read(ref _disposed) == 1;

    public ReadOnlyMemory<byte> Memory
    {
        get
        {
            ThrowIfDisposed();
            if (Length == 0)
                return ReadOnlyMemory<byte>.Empty;

            if (_owner is { } owner)
                return owner.Memory[..Length];

            return _rentedArray!.AsMemory(0, Length);
        }
    }

    public ReadOnlySpan<byte> Span
    {
        get
        {
            ThrowIfDisposed();
            if (Length == 0)
                return ReadOnlySpan<byte>.Empty;

            if (_owner is { } owner)
                return owner.Memory.Span[..Length];

            return _rentedArray!.AsSpan(0, Length);
        }
    }

    public static PooledHtml Rent(byte[] rentedArray, int length)
    {
        ArgumentNullException.ThrowIfNull(rentedArray);
        ArgumentOutOfRangeException.ThrowIfNegative(length);
        ArgumentOutOfRangeException.ThrowIfGreaterThan(length, rentedArray.Length);
        return new PooledHtml(rentedArray, null, length, isPoolOwned: true);
    }

    public static PooledHtml FromOwner(IMemoryOwner<byte> owner, int length)
    {
        ArgumentNullException.ThrowIfNull(owner);
        ArgumentOutOfRangeException.ThrowIfNegative(length);
        ArgumentOutOfRangeException.ThrowIfGreaterThan(length, owner.Memory.Length);
        return new PooledHtml(null, owner, length, isPoolOwned: true);
    }

    public static PooledHtml FromUtf8(ReadOnlySpan<byte> utf8)
    {
        if (utf8.IsEmpty)
            return Empty;

        byte[] buffer = ArrayPool<byte>.Shared.Rent(utf8.Length);
        utf8.CopyTo(buffer);
        return new PooledHtml(buffer, null, utf8.Length, isPoolOwned: true);
    }

    public static PooledHtml FromString(string html)
    {
        ArgumentNullException.ThrowIfNull(html);
        if (html.Length == 0)
            return Empty;

        int maxBytes = Encoding.UTF8.GetMaxByteCount(html.Length);
        byte[] buffer = ArrayPool<byte>.Shared.Rent(maxBytes);
        int written = Encoding.UTF8.GetBytes(html, buffer);
        return new PooledHtml(buffer, null, written, isPoolOwned: true);
    }

    public string ToHtmlString()
    {
        ReadOnlySpan<byte> span = Span;
        return span.IsEmpty ? string.Empty : Encoding.UTF8.GetString(span);
    }

    public void Dispose()
    {
        if (Interlocked.CompareExchange(ref _disposed, 1, 0) != 0)
            return;

        byte[]? rented = Interlocked.Exchange(ref _rentedArray, null);
        IMemoryOwner<byte>? owner = Interlocked.Exchange(ref _owner, null);

        if (rented is not null)
            ArrayPool<byte>.Shared.Return(rented);

        owner?.Dispose();
    }

    private void ThrowIfDisposed() => ObjectDisposedException.ThrowIf(IsDisposed, this);
}

public sealed record PatchElements(
    ReadOnlyMemory<byte> Html,
    string? Selector = null,
    PatchMode Mode = PatchMode.Outer,
    bool UseViewTransition = false)
{
    public static PatchElements FromHtml(
        string html,
        string? selector = null,
        PatchMode mode = PatchMode.Outer,
        bool useViewTransition = false)
    {
        ArgumentNullException.ThrowIfNull(html);
        return new PatchElements(Encoding.UTF8.GetBytes(html), selector, mode, useViewTransition);
    }

    public static PatchElements FromPooled(
        PooledHtml html,
        string? selector = null,
        PatchMode mode = PatchMode.Outer,
        bool useViewTransition = false)
    {
        ArgumentNullException.ThrowIfNull(html);
        return new PatchElements(html.Memory, selector, mode, useViewTransition);
    }
}

public sealed record PushNotificationMessage(
    string Title,
    string Body,
    string Url,
    string? Tag = null,
    NeedsYouKind? Kind = null,
    RequestId? RequestId = null,
    bool Urgent = false,
    DateTimeOffset? EscalateAt = null);

public sealed record PushSubscriptionRecord(
    UserId UserId,
    string Endpoint,
    string P256dh,
    string Auth,
    string? DeviceLabel = null,
    DateTimeOffset CreatedAt = default)
{
    public override string ToString()
    {
        string origin = Uri.TryCreate(Endpoint, UriKind.Absolute, out Uri? uri)
            ? uri.GetLeftPart(UriPartial.Authority)
            : "[invalid]";
        return $"PushSubscriptionRecord {{ UserId = {UserId.Value}, Origin = {origin}, DeviceLabel = {DeviceLabel}, P256dh = [REDACTED], Auth = [REDACTED], CreatedAt = {CreatedAt} }}";
    }
}

public sealed record TopicConnectionState(
    string ConnectionId,
    WorkspaceId WorkspaceId,
    UserId UserId,
    TopicSet Topics,
    long CursorSeq,
    ProjectId? FocusedProjectId = null,
    ThreadId? FocusedThreadId = null,
    DateTimeOffset ConnectedAt = default,
    DateTimeOffset LastSeenAt = default);
