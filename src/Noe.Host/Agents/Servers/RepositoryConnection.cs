using System.Text.Json;
using System.Text.Json.Serialization;
using System.Threading.Channels;
using Noe.Contracts.Ui;
using Noe.Identity.Shares;
using Noe.Primitives;
using Noe.Web.Features.Projects;

namespace Noe.Host.Agents.Servers;

/// <summary>No server can hold the repository of this turn. Nothing was changed.</summary>
internal sealed class RepositoryUnavailableException(string message, Exception? inner = null) : Exception(message, inner)
{
    /// <summary>A server was there but did not open it this time. A worker update or a busy machine can cause that.</summary>
    public bool Retry { get; init; }
}

/// <summary>One message about a turn's repository. It travels in both directions while the call runs.</summary>
internal sealed record RepositoryMessage(string Op)
{
    public string? Name { get; init; }
    public string? Text { get; init; }
    public bool Flag { get; init; }
    public WorkspaceRole? Role { get; init; }
    public string? Workspace { get; init; }
    public string? Project { get; init; }
    public string? Thread { get; init; }
    public string[]? Scope { get; init; }

    /// <summary>What a person does in a panel.</summary>
    public ProjectCall? Call { get; init; }

    public TerminalCall? Terminal { get; init; }

    /// <summary>Set in the first message when the project does not publish itself.</summary>
    public CheckoutRequest? Checkout { get; init; }

    /// <summary>The state that a server saves.</summary>
    public RepositoryCopy? Copy { get; init; }

    /// <summary>Where the wanted part of a file begins.</summary>
    public long Offset { get; init; }

    /// <summary>Sent as raw bytes after the message.</summary>
    [JsonIgnore]
    public ReadOnlyMemory<byte> Payload { get; init; }
}

/// <summary>The coordinator's end of a call that keeps the files of a project open on one server.</summary>
internal sealed class RepositoryConnection : IAsyncDisposable
{
    private readonly CancellationTokenSource _life = new();
    private readonly Channel<RepositoryMessage> _incoming = Channel.CreateUnbounded<RepositoryMessage>(new() { SingleReader = true });
    private readonly ServerLease _lease;
    private readonly Task _pump;
    private int _disposed;

    public RepositoryConnection(ServerLease lease, RepositoryMessage begin, ProjectCheckouts.Opening? files)
    {
        (_lease, Files) = (lease, files);
        _pump = PumpAsync(begin);
    }

    /// <summary>Null when the project publishes itself.</summary>
    public ProjectCheckouts.Opening? Files { get; }

    public ServerIdentity Server => _lease.Server;

    /// <summary>Where the files are on the server.</summary>
    public string? Directory { get; set; }

    public bool IsLost => _incoming.Reader.Completion.IsCompleted;

    public Task SendAsync(RepositoryMessage message, CancellationToken ct) => _lease.SendAsync(ServerProtocol.Pipe, message, ct, message.Payload);

    /// <summary>The next answer. Questions of the server that come before it are answered.</summary>
    /// <param name="answer">Answers what is not about the files. Without it such a question is refused.</param>
    /// <exception cref="IOException">The connection was lost.</exception>
    public async Task<RepositoryMessage> ReceiveAsync(CancellationToken ct, Func<RepositoryMessage, CancellationToken, Task<RepositoryMessage>>? answer = null)
    {
        try
        {
            while (true)
            {
                var message = await _incoming.Reader.ReadAsync(ct);
                if (message.Op != "ask") return message;
                await SendAsync(Files is { } files && ProjectCheckouts.Opening.Handles(message.Name) ? await files.AnswerAsync(message, ct)
                    : answer is null ? new("answer") : await answer(message, ct), ct);
            }
        }
        catch (ChannelClosedException ex) { throw new IOException("Disconnected.", ex); }
    }

    private async Task PumpAsync(RepositoryMessage begin)
    {
        Exception? error = null;
        try
        {
            await foreach (var frame in _lease.RunAsync(ServerProtocol.Repository, begin, static (_, _) => default, _life.Token))
                if (frame.Type == ServerProtocol.Pipe) _incoming.Writer.TryWrite(frame.Read<RepositoryMessage>() with { Payload = frame.Payload });
        }
        catch (Exception ex) when (ex is ServerLostException or NoeModelException or OperationCanceledException or JsonException or InvalidDataException)
        {
            error = ex;
        }
        _incoming.Writer.TryComplete(error);
    }

    public async ValueTask DisposeAsync()
    {
        if (Interlocked.Exchange(ref _disposed, 1) != 0) return;
        await _life.CancelAsync();
        await _pump;
        Files?.Dispose();
        _lease.Dispose();
        _life.Dispose();
    }
}

/// <summary>Questions of a server to the coordinator. They go out one at a time, inside a request of the coordinator.</summary>
internal sealed class CoordinatorLink(Func<RepositoryMessage, CancellationToken, Task> send)
{
    private TaskCompletionSource<RepositoryMessage>? _question;

    /// <summary>The user sent a message during the request.</summary>
    public volatile bool Steered;

    public Task<RepositoryMessage> AskAsync(string name, string? text, CancellationToken ct) => AskAsync(new("ask") { Name = name, Text = text }, ct);

    public async Task<RepositoryMessage> AskAsync(RepositoryMessage message, CancellationToken ct)
    {
        var question = new TaskCompletionSource<RepositoryMessage>(TaskCreationOptions.RunContinuationsAsynchronously);
        Volatile.Write(ref _question, question);
        await send(message, ct);
        return await question.Task.WaitAsync(ct);
    }

    public void Answer(RepositoryMessage message) => Interlocked.Exchange(ref _question, null)?.TrySetResult(message);

    public async Task RequireWriteAsync(CancellationToken ct)
    {
        if (!(await AskAsync("write", null, ct)).Flag) throw new InvalidOperationException("The run lost its write authority.");
    }
}
