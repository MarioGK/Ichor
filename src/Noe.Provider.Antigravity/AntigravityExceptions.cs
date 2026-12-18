using Noe.Contracts.Providers;
using Noe.Primitives;

namespace Noe.Provider.Antigravity;

/// <summary>
/// Raised when a caller asks for behaviour the probed Antigravity generation does not support (for example steering
/// on agy &lt; 1.5.0). The adapter never emulates the capability instead.
/// </summary>
public sealed class AntigravityCapabilityNotSupportedException : NotSupportedException
{
    public AntigravityCapabilityNotSupportedException(ProviderCapabilities capability, string message)
        : base(message)
    {
        Capability = capability;
        Error = new NoeError(NoeErrorCode.CapabilityNotSupported, message);
    }

    public ProviderCapabilities Capability { get; }

    public NoeError Error { get; }
}

/// <summary>Raised for adapter-level refusals such as a stale owner epoch or an unknown session.</summary>
public sealed class AntigravityAdapterException : InvalidOperationException
{
    public AntigravityAdapterException(NoeError error)
        : base(error.Message)
    {
        Error = error;
    }

    public NoeError Error { get; }
}

/// <summary>Raised when the agent violates the NDJSON JSON-RPC 2.0 contract. The connection fails closed.</summary>
public sealed class AntigravityProtocolException : Exception
{
    public AntigravityProtocolException(string message) : base(message) { }

    public AntigravityProtocolException(string message, Exception innerException) : base(message, innerException) { }
}

/// <summary>A JSON-RPC error response returned by the agent.</summary>
public sealed class AntigravityRpcException : Exception
{
    public AntigravityRpcException(string method, int code, string errorMessage)
        : base($"Antigravity ACP '{method}' failed ({code}): {errorMessage}")
    {
        Method = method;
        Code = code;
        ErrorMessage = errorMessage;
    }

    public string Method { get; }

    public int Code { get; }

    public string ErrorMessage { get; }
}
