namespace Noe.Events.Runtime;

/// <summary>Base type of every typed failure the <c>@noe/events</c> runtime raises. Scripts can never catch these.</summary>
public abstract class NoeEventsException(string message, Exception? inner = null) : Exception(message, inner);

/// <summary>A script failed to compile: transpile error, disallowed import/export/require, or an invalid <c>meta</c>.</summary>
public sealed class EventScriptCompileException(string message, Exception? inner = null) : NoeEventsException(message, inner);

/// <summary>A host-effect call (<c>emit</c>, <c>bot.*</c>, …) was made while handlers were being registered.</summary>
public sealed class RegistrationSideEffectException(string operation)
    : NoeEventsException($"RegistrationPhaseError: '{operation}' was called while registering handlers; host calls are only allowed inside a handler callback.")
{
    public string Operation { get; } = operation;
}

/// <summary>The handler version's capability manifest does not grant the capability a call needs.</summary>
public sealed class CapabilityDeniedException(string operation, string capability)
    : NoeEventsException($"CapabilityDenied: '{operation}' requires capability '{capability}', which meta.capabilities does not grant.")
{
    public string Operation { get; } = operation;

    public string Capability { get; } = capability;
}

/// <summary>A script tried to emit into a reserved system namespace; scripts may emit <c>custom.*</c> only.</summary>
public sealed class ReservedNamespaceException(string type)
    : NoeEventsException($"emit: '{type}' is not a valid custom.* event type; system namespaces are reserved for trusted C#.")
{
    public string EventType { get; } = type;
}

/// <summary>A facade call broke the calling convention (not exactly one plain object, missing <c>stepKey</c>, …).</summary>
public sealed class FacadeCallException(string operation, string problem)
    : NoeEventsException($"{operation}: {problem}")
{
    public string Operation { get; } = operation;
}

/// <summary>An aggregate whole-run limit (Astra M18) or a per-slice Jint limit was exceeded.</summary>
public sealed class ResourceLimitExceededException(string limit, string message, Exception? inner = null)
    : NoeEventsException(message, inner)
{
    /// <summary>The limit name, e.g. <c>MaxHostCalls</c>, <c>MaxCpuTime</c>, <c>MemoryPerSlice</c>.</summary>
    public string Limit { get; } = limit;
}
