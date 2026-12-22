using System.Diagnostics;
using Jint;
using Jint.Runtime;
using Noe.Events.Replay;

namespace Noe.Events.Runtime;

/// <summary>
/// Per-slice and aggregate whole-run resource budget tracker (Astra M18, T15-H2, FX-EVSEC3/4).
/// A slice is one synchronous stretch of script on the engine thread: a top-level engine entry
/// (evaluate, execute, invoke) or one promise job, where the script resumes after an await.
/// Every slice is measured from its first to its last instant and charged to the whole-run CPU
/// and allocation totals; each slice's own budget is the per-slice limit capped by what remains
/// of the run's budget.
/// </summary>
internal sealed class SliceBudgetTracker
{
    private readonly EventRuntimeLimits _limits;
    private readonly long _maxCpuTicks;
    private readonly long _sliceTimeoutTicks;
    private readonly TimeSpan _maxWall;
    private readonly bool _isRegistration;
    private readonly CancellationToken _callerToken;
    private readonly CancellationTokenSource _hostCts;
    private readonly CancellationTokenSource _cts;
    private readonly Lock _gate = new();
    private readonly Stopwatch _wall = Stopwatch.StartNew();
    private volatile Exception? _fatal;

    // Whole-run totals of finished slices (guarded by _gate).
    private long _cpuTicks;
    private long _allocated;
    private int _slices;

    // The open slice (engine thread only).
    private int _sliceDepth;
    private bool _implicitSlice;
    private int _sliceThread;
    private long _sliceStartTicks;
    private long _sliceAllocBase;
    private long _sliceAllocSeen;
    private long _sliceAllocCarried;
    private long _sliceAllocBudget;
    private long _sliceTimeBudgetTicks;
    private bool _sliceAllocRunBound;
    private bool _sliceTimeRunBound;
    private Exception? _pendingAbort;

    public SliceBudgetTracker(
        EventRuntimeLimits limits,
        bool isRegistration,
        CancellationToken callerToken,
        CancellationTokenSource hostCts,
        CancellationTokenSource cts)
    {
        _limits = limits;
        _isRegistration = isRegistration;
        _callerToken = callerToken;
        _hostCts = hostCts;
        _cts = cts;
        _maxCpuTicks = ToStopwatchTicks(limits.MaxCpuTime);
        _sliceTimeoutTicks = ToStopwatchTicks(limits.TimeoutPerSlice);

        // Registration is bounded as well (FX-EVSEC3 B1): PublishVersionAsync and ScheduleAsync call it synchronously.
        _maxWall = isRegistration ? limits.MaxRegistrationTime : limits.MaxWallTime;
        hostCts.CancelAfter(_maxWall);
    }

    public Exception? Fatal => _fatal;

    public void ThrowIfFatal()
    {
        if (_fatal is { } fatal)
        {
            throw fatal;
        }
    }

    /// <summary>
    /// Record an error the script must not observe or catch, and stop the engine. A waitFor suspend stops only the
    /// script: host calls already begun keep their token, finish and record their outcome (RNEW4-M15). Every other
    /// fatal outcome cancels the host calls too.
    /// </summary>
    /// <param name="supersedeSuspend">Replace a recorded suspend (a drain timeout leaves calls needing reconciliation).</param>
    public void SetFatal(Exception error, bool supersedeSuspend = false)
    {
        lock (_gate)
        {
            if (_fatal is null || (supersedeSuspend && _fatal is SuspendForWaitException))
            {
                _fatal = error;
            }
        }

        Cancel(_cts);
        if (error is not SuspendForWaitException)
        {
            Cancel(_hostCts);
        }
    }

    public Constraint CreateConstraint() => new AggregateConstraint(this);

    public JobCallbackHooks CreateJobHooks() => new SliceHooks(this);

    public RunUsage StopAndBuildUsage(int hostCalls, long responseBytes)
    {
        _wall.Stop();
        lock (_gate)
        {
            return new RunUsage(hostCalls, Stopwatch.GetElapsedTime(0, _cpuTicks), _wall.Elapsed, responseBytes, _allocated, _slices);
        }
    }

    /// <summary>Map an engine failure to the runtime's typed outcome (a limit, a caller cancellation or itself).</summary>
    public Exception? Translate(Exception? error, CancellationToken callerToken) => error switch
    {
        null => null,
        OperationCanceledException when callerToken.IsCancellationRequested => error,
        ExecutionCanceledException when callerToken.IsCancellationRequested => new OperationCanceledException(error.Message, error, callerToken),
        OperationCanceledException or ExecutionCanceledException when WallTimerFired || _wall.Elapsed >= _maxWall => WallLimit(error),
        MemoryLimitExceededException => new ResourceLimitExceededException("MemoryPerSlice", $"A slice allocated more than {_limits.MemoryBytesPerSlice / (1024 * 1024)} MiB.", error),
        TimeoutException => new ResourceLimitExceededException("TimeoutPerSlice", $"A slice ran longer than {_limits.TimeoutPerSlice}.", error),
        StatementsCountOverflowException => new ResourceLimitExceededException("MaxStatements", $"A slice ran more than {_limits.MaxStatementsPerSlice} statements.", error),
        RecursionDepthOverflowException => new ResourceLimitExceededException("MaxRecursion", $"Recursion deeper than {_limits.MaxRecursionDepth}.", error),
        _ => error,
    };

    /// <summary>
    /// Open a slice. Nested openings (a job drained inside an open job) belong to the outermost slice. Returns
    /// <c>true</c> when this call opened the outermost slice.
    /// </summary>
    private bool BeginSlice(bool implicitSlice)
    {
        if (_sliceDepth++ > 0)
        {
            return false;
        }

        long cpuTicks;
        long allocated;
        int slices;
        lock (_gate)
        {
            cpuTicks = _cpuTicks;
            allocated = _allocated;
            slices = ++_slices;
        }

        _implicitSlice = implicitSlice;
        var remainingBytes = Math.Max(0, _limits.MaxAllocatedBytes - allocated);
        _sliceAllocRunBound = remainingBytes < _limits.MemoryBytesPerSlice;
        _sliceAllocBudget = Math.Min(_limits.MemoryBytesPerSlice, remainingBytes);
        var remainingTicks = Math.Max(0, _maxCpuTicks - cpuTicks);
        _sliceTimeRunBound = remainingTicks < _sliceTimeoutTicks;
        _sliceTimeBudgetTicks = Math.Min(_sliceTimeoutTicks, remainingTicks);
        if (slices > _limits.MaxSlicesPerRun)
        {
            // Recorded here; thrown by the job hook (EnterJob) or by the implicit slice's first constraint check.
            var limit = new ResourceLimitExceededException("MaxSlicesPerRun", $"The run ran more than {_limits.MaxSlicesPerRun} script slices (awaits).");
            _pendingAbort ??= limit;
            SetFatal(limit);
        }

        _sliceThread = Environment.CurrentManagedThreadId;
        _sliceAllocBase = GC.GetAllocatedBytesForCurrentThread();
        _sliceAllocSeen = _sliceAllocBase;
        _sliceAllocCarried = 0;
        _sliceStartTicks = Stopwatch.GetTimestamp();
        return true;
    }

    /// <summary>Close a slice: charge its whole duration and allocation to the run and enforce the run's totals.</summary>
    private void EndSlice()
    {
        if (_sliceDepth == 0 || --_sliceDepth > 0)
        {
            return;
        }

        var ticks = Math.Max(0, Stopwatch.GetTimestamp() - _sliceStartTicks);
        var bytes = SliceAllocation();
        _implicitSlice = false;
        long cpuTicks;
        long allocated;
        lock (_gate)
        {
            cpuTicks = _cpuTicks = SaturatingAdd(_cpuTicks, ticks);
            allocated = _allocated = SaturatingAdd(_allocated, bytes);
        }

        // The last statement of a slice is checked by no later constraint check: enforce the run's totals and this
        // slice's own budget here (FX-EVSEC3 M1), even when it was the handler's last statement. A hook must not throw
        // (Exit runs in a finally), so the run is stopped through its fatal outcome; the pending abort makes the next
        // statement check or promise job throw it, and Finish reports it instead of Completed.
        ResourceLimitExceededException? limit = null;
        if (cpuTicks > _maxCpuTicks)
        {
            limit = CpuLimit();
        }
        else if (allocated > _limits.MaxAllocatedBytes)
        {
            limit = AllocationLimit();
        }
        else if (bytes > _sliceAllocBudget)
        {
            limit = _sliceAllocRunBound ? AllocationLimit() : SliceMemoryLimit();
        }
        else if (ticks > _sliceTimeBudgetTicks)
        {
            limit = _sliceTimeRunBound ? CpuLimit() : SliceTimeLimit();
        }

        if (limit is not null)
        {
            _pendingAbort ??= limit;
            SetFatal(limit);
        }
    }

    /// <summary>Bytes allocated on the engine thread since the open slice began.</summary>
    private long SliceAllocation()
    {
        var thread = Environment.CurrentManagedThreadId;
        var current = GC.GetAllocatedBytesForCurrentThread();
        if (thread != _sliceThread)
        {
            // A slice runs synchronously on one thread; should it ever move, keep what was measured and go on here.
            _sliceAllocCarried = SaturatingAdd(_sliceAllocCarried, Math.Max(0, _sliceAllocSeen - _sliceAllocBase));
            _sliceAllocBase = current;
            _sliceThread = thread;
        }

        _sliceAllocSeen = current;
        return SaturatingAdd(_sliceAllocCarried, Math.Max(0, current - _sliceAllocBase));
    }

    // Called on the engine thread before every statement (an exact, never amortized constraint). The prelude makes
    // every native loop over an iterator step through a script function (FX-EVSEC4 B1), so this also runs between
    // any two steps of Promise.all, a typed array built from an iterable, a Set method and the like.
    private void CheckActivity()
    {
        if (_pendingAbort is { } pending)
        {
            throw pending;
        }

        if (_sliceDepth == 0)
        {
            // Script outside a promise job runs inside a top-level entry; the entry's closing reset ends the slice.
            BeginSlice(implicitSlice: true);
            if (_pendingAbort is { } overSlices)
            {
                throw overSlices;
            }
        }

        var elapsed = Stopwatch.GetTimestamp() - _sliceStartTicks;
        if (SliceAllocation() > _sliceAllocBudget)
        {
            Abort(_sliceAllocRunBound ? AllocationLimit() : SliceMemoryLimit());
        }

        if (elapsed > _sliceTimeBudgetTicks)
        {
            Abort(_sliceTimeRunBound ? CpuLimit() : SliceTimeLimit());
        }

        if (_wall.Elapsed > _maxWall)
        {
            Abort(WallLimit());
        }
    }

    // The engine resets its constraints when a top-level entry starts and ends: the end closes the entry's slice.
    private void OnConstraintsReset()
    {
        if (_implicitSlice && _sliceDepth == 1)
        {
            EndSlice();
        }
    }

    /// <summary>
    /// Enter a promise job (FX-EVSEC3 B1). A job may run no statement at all: a promise loop built from native
    /// functions (<c>obj.then = Promise.prototype.then.bind(p)</c>) re-queues itself forever without one, and Jint's
    /// drain loop checks no constraint between jobs, so the statement check never sees a pending abort, a fatal outcome,
    /// a cancellation or the wall clock. This hook runs before every job: it refuses to run one once the run must stop,
    /// and throwing here ends Jint's drain (the exception leaves <c>RunAvailableContinuations</c> and the engine entry
    /// that drained it). Nothing is opened before a refusal, so the slice bookkeeping stays balanced without the
    /// <c>Exit</c> Jint skips when <c>Enter</c> throws.
    /// </summary>
    private void EnterJob(Engine engine)
    {
        if (_implicitSlice)
        {
            // A job drained inside a top-level entry: the entry's slice ends here, the job is a slice of its own.
            EndSlice();
        }

        ThrowIfStopping();
        if (BeginSlice(implicitSlice: false))
        {
            // Jint's own per-slice limits (statements, memory, time) restart with each outermost slice; the run
            // budget does not, and this slice's budget is already capped by what is left of it.
            engine.Constraints.Reset();
        }

        if (_pendingAbort is { } overSlices)
        {
            // BeginSlice found the run past MaxSlicesPerRun: close the slice just opened, then refuse the job.
            EndSlice();
            throw overSlices;
        }
    }

    /// <summary>Throw when the run must not run another promise job (pending abort, fatal outcome, wall time, cancellation).</summary>
    private void ThrowIfStopping()
    {
        if (_pendingAbort is { } pending)
        {
            throw pending;
        }

        if (_fatal is { } fatal)
        {
            throw fatal;
        }

        if (_wall.Elapsed > _maxWall || WallTimerFired)
        {
            Abort(WallLimit());
        }

        if (_cts.IsCancellationRequested)
        {
            throw new OperationCanceledException(_cts.Token);
        }
    }

    /// <summary>
    /// Whether the wall-time timer (<see cref="CancellationTokenSource.CancelAfter(TimeSpan)"/> on <c>_hostCts</c>) has
    /// fired. Only the caller, a fatal outcome (recorded first) or that timer cancel the host token, so this needs no
    /// clock comparison: a timer may fire slightly before the stopwatch reaches the limit.
    /// </summary>
    private bool WallTimerFired => _fatal is null && _hostCts.IsCancellationRequested && !_callerToken.IsCancellationRequested;

    private ResourceLimitExceededException WallLimit(Exception? inner = null) => _isRegistration
        ? new("MaxRegistrationTime", $"Registration exceeded its {_limits.MaxRegistrationTime} wall-time limit.", inner)
        : new("MaxWallTime", $"The run exceeded its {_limits.MaxWallTime} wall-time limit.", inner);

    private ResourceLimitExceededException CpuLimit() =>
        new("MaxCpuTime", $"The run used more than {_limits.MaxCpuTime} of script CPU time.");

    private ResourceLimitExceededException AllocationLimit() =>
        new("MaxAllocatedBytes", $"The run allocated more than {_limits.MaxAllocatedBytes} bytes in total.");

    private ResourceLimitExceededException SliceMemoryLimit() =>
        new("MemoryPerSlice", $"A slice allocated more than {_limits.MemoryBytesPerSlice / (1024 * 1024)} MiB.");

    private ResourceLimitExceededException SliceTimeLimit() =>
        new("TimeoutPerSlice", $"A slice ran longer than {_limits.TimeoutPerSlice}.");

    private void Abort(Exception error)
    {
        _pendingAbort ??= error;
        SetFatal(error);
        throw error;
    }

    private static void Cancel(CancellationTokenSource source)
    {
        try
        {
            source.Cancel();
        }
        catch (ObjectDisposedException)
        {
        }
    }

    private static long SaturatingAdd(long a, long b)
    {
        var sum = a + b;
        return ((a ^ sum) & (b ^ sum)) < 0 ? long.MaxValue : sum;
    }

    /// <summary><see cref="Stopwatch"/> ticks of a limit; an infinite or out-of-range limit means no limit.</summary>
    private static long ToStopwatchTicks(TimeSpan limit)
    {
        if (limit == Timeout.InfiniteTimeSpan)
        {
            return long.MaxValue;
        }

        var ticks = limit.TotalSeconds * Stopwatch.Frequency;
        return ticks >= long.MaxValue ? long.MaxValue : Math.Max(0, (long)ticks);
    }

    private sealed class AggregateConstraint(SliceBudgetTracker tracker) : Constraint
    {
        public override void Check() => tracker.CheckActivity();

        public override void Reset() => tracker.OnConstraintsReset();
    }

    // A promise job is where the script resumes after an await: a new slice.
    private sealed class SliceHooks(SliceBudgetTracker tracker) : JobCallbackHooks
    {
        private static readonly object Slice = new();

        protected override object? Capture(Engine engine) => Slice;

        protected override object? Enter(Engine engine, object hostDefined)
        {
            tracker.EnterJob(engine);
            return null;
        }

        protected override void Exit(Engine engine, object? token) => tracker.EndSlice();
    }
}
