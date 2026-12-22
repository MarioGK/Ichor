namespace Noe.Web.Projections.Live;

/// <summary>
/// Wakes bots that wait for workers. It is pulsed after a work item or a message is committed. Take
/// <see cref="Next"/> before reading state, so a commit between the read and the wait is never missed.
/// </summary>
internal sealed class LiveWorkSignal
{
    private TaskCompletionSource _next = Create();

    internal Task Next => Volatile.Read(ref _next).Task;

    internal void Pulse() => Interlocked.Exchange(ref _next, Create()).TrySetResult();

    private static TaskCompletionSource Create() => new(TaskCreationOptions.RunContinuationsAsynchronously);
}
