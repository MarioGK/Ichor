using Noe.Primitives;

namespace Noe.Sandboxes.Lifecycle;

/// <summary>
/// Reference-counted per-sandbox async mutual exclusion gate pool.
/// Prevents unbounded dictionary growth for deleted and idle sandboxes while guaranteeing
/// that a semaphore is never removed or disposed while any holder or waiter references it.
/// </summary>
internal sealed class SandboxGatePool
{
    private const int MaxPooledEntries = 64;

    private readonly Lock _lock = new();
    private readonly Dictionary<SandboxId, GateEntry> _gates = new();
    private readonly Stack<GateEntry> _pool = new();

    internal int ActiveGateCount
    {
        get
        {
            lock (_lock)
                return _gates.Count;
        }
    }

    public ValueTask<GateLease> AcquireAsync(SandboxId id, CancellationToken ct)
    {
        if (ct.IsCancellationRequested)
            return ValueTask.FromCanceled<GateLease>(ct);

        GateEntry entry;
        lock (_lock)
        {
            if (!_gates.TryGetValue(id, out entry!))
            {
                entry = _pool.Count > 0 ? _pool.Pop() : new GateEntry();
                _gates.Add(id, entry);
            }

            entry.RefCount++;
        }

        Task waitTask;
        try
        {
            waitTask = entry.Semaphore.WaitAsync(ct);
        }
        catch
        {
            Release(id, entry, releaseSemaphore: false);
            throw;
        }

        if (waitTask.IsCompletedSuccessfully)
            return ValueTask.FromResult(new GateLease(this, id, entry));

        return WaitSlowAsync(id, entry, waitTask);
    }

    private async ValueTask<GateLease> WaitSlowAsync(SandboxId id, GateEntry entry, Task waitTask)
    {
        try
        {
            await waitTask.ConfigureAwait(false);
            return new GateLease(this, id, entry);
        }
        catch
        {
            Release(id, entry, releaseSemaphore: false);
            throw;
        }
    }

    private void Release(SandboxId id, GateEntry entry, bool releaseSemaphore)
    {
        if (releaseSemaphore)
            entry.Semaphore.Release();

        bool shouldDispose = false;
        lock (_lock)
        {
            entry.RefCount--;
            if (entry.RefCount == 0 && _gates.TryGetValue(id, out GateEntry? current) && ReferenceEquals(current, entry))
            {
                _gates.Remove(id);
                if (_pool.Count < MaxPooledEntries && entry.Semaphore.CurrentCount == 1)
                    _pool.Push(entry);
                else
                    shouldDispose = true;
            }
        }

        if (shouldDispose)
            entry.Semaphore.Dispose();
    }

    internal sealed class GateEntry
    {
        public readonly SemaphoreSlim Semaphore = new(1, 1);
        public int RefCount;
    }

    internal struct GateLease : IDisposable
    {
        private SandboxGatePool? _owner;
        private SandboxId _id;
        private GateEntry? _entry;

        internal GateLease(SandboxGatePool owner, SandboxId id, GateEntry entry)
        {
            _owner = owner;
            _id = id;
            _entry = entry;
        }

        public void Dispose()
        {
            GateEntry? entry = _entry;
            SandboxGatePool? owner = _owner;
            if (entry is null || owner is null)
                return;

            _entry = null;
            _owner = null;
            owner.Release(_id, entry, releaseSemaphore: true);
        }
    }
}
