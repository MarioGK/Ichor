using System.Buffers;
using System.Collections.Concurrent;
using System.Text;
using System.Text.Json;
using Noe.Abstractions.Ui;
using Noe.Primitives;

namespace Noe.Execution.Events;

/// <summary>
/// Answers "is anyone looking at this thread right now?" for demand-driven token streaming (§5.8, §18.6). Token
/// deltas are written to the stream only while at least one connection focuses the thread.
/// </summary>
public interface IThreadFocusChecker
{
    bool HasFocusedViewer(ThreadId threadId);
}

/// <summary>Default checker for hosts without a connection manager: every thread counts as focused.</summary>
public sealed class AlwaysFocusedThreadFocusChecker : IThreadFocusChecker
{
    public static AlwaysFocusedThreadFocusChecker Instance { get; } = new();

    public bool HasFocusedViewer(ThreadId threadId) => true;
}

/// <summary>Focus checker backed by the SSE <see cref="ITopicConnectionManager"/>.</summary>
public sealed class TopicConnectionThreadFocusChecker(ITopicConnectionManager connections) : IThreadFocusChecker
{
    private readonly ITopicConnectionManager _connections = connections ?? throw new ArgumentNullException(nameof(connections));

    public bool HasFocusedViewer(ThreadId threadId) => _connections.HasThreadFocus(threadId);
}

/// <summary>Workspace/project a thread's stream rows belong to.</summary>
public sealed record ThreadStreamScope(WorkspaceId WorkspaceId, ProjectId? ProjectId = null);

/// <summary>Resolves a thread's stream scope; unresolved threads use the fallback workspace.</summary>
public interface IThreadStreamScopeResolver
{
    ThreadStreamScope? Resolve(ThreadId threadId);
}

/// <summary>Thread-safe in-memory scope registry.</summary>
public sealed class InMemoryThreadStreamScopeRegistry : IThreadStreamScopeResolver
{
    private readonly ConcurrentDictionary<ThreadId, ThreadStreamScope> _scopes = new();

    public void Register(ThreadId threadId, ThreadStreamScope scope)
    {
        OwnerEpochTracker.RequireThread(threadId);
        ArgumentNullException.ThrowIfNull(scope);
        _scopes[threadId] = scope;
    }

    public bool Remove(ThreadId threadId) => _scopes.TryRemove(threadId, out _);

    public ThreadStreamScope? Resolve(ThreadId threadId) => _scopes.TryGetValue(threadId, out var scope) ? scope : null;
}

/// <summary>Stream row kinds produced by the execution event sink (<c>stream_events.kind</c>).</summary>
public static class ExecutionStreamKinds
{
    public const string TokenDelta = "token.delta";
    public const string Status = "status";
    public const string BlockFinal = "block.final";
    public const string ToolStarted = "tool.started";
    public const string ToolCompleted = "tool.completed";
    public const string TurnCompleted = "turn.completed";
    public const string TurnFailed = "turn.failed";
    public const string CompactionTriggered = "compaction.triggered";
    public const string SubagentSpawned = "subagent.spawned";

    /// <summary>Topic of a thread's stream rows: <c>thread:{id}</c>.</summary>
    public static TopicKey ThreadTopic(ThreadId threadId) => new($"thread:{threadId.Value}");
}

/// <summary>
/// Reflection-free UTF-8 JSON builder (AOT-safe) pooled per thread via <see cref="ThreadStaticAttribute"/>
/// and <see cref="Utf8JsonWriter.Reset(IBufferWriter{byte})"/> so hot-path token delta serialization avoids
/// per-event buffer and writer allocations.
/// </summary>
internal sealed class JsonBuffer : IDisposable
{
    private const int InitialCapacity = 256;
    private const int MaxRetainedCapacity = 16 * 1024;

    [ThreadStatic]
    private static JsonBuffer? t_cached;

    private ArrayBufferWriter<byte> _buffer = new(InitialCapacity);

    public JsonBuffer() => Writer = new Utf8JsonWriter(_buffer);

    public Utf8JsonWriter Writer { get; }

    public string ToUtf8String()
    {
        Writer.Flush();
        return Encoding.UTF8.GetString(_buffer.WrittenSpan);
    }

    public void Dispose() => Writer.Dispose();

    private void PrepareForReuse()
    {
        if (_buffer.Capacity > MaxRetainedCapacity)
        {
            _buffer = new ArrayBufferWriter<byte>(InitialCapacity);
        }
        else
        {
            _buffer.ResetWrittenCount();
        }

        Writer.Reset(_buffer);
    }

    public static string Build<TState>(TState state, Action<Utf8JsonWriter, TState> write)
    {
        var pooled = t_cached;
        if (pooled is not null)
        {
            t_cached = null;
            pooled.PrepareForReuse();
        }
        else
        {
            pooled = new JsonBuffer();
        }

        try
        {
            pooled.Writer.WriteStartObject();
            write(pooled.Writer, state);
            pooled.Writer.WriteEndObject();
            return pooled.ToUtf8String();
        }
        finally
        {
            if (pooled._buffer.Capacity <= MaxRetainedCapacity)
            {
                pooled._buffer.ResetWrittenCount();
                pooled.Writer.Reset(pooled._buffer);
                t_cached = pooled;
            }
            else
            {
                pooled.Dispose();
            }
        }
    }
}
