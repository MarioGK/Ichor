// Ported from CodeAlta (089bd434, BSD-2-Clause), Copyright (c) Alexandre Mutel.

namespace Noe.Upstream.Extract;

/// <summary>Stable exit codes for live-tool command surfaces.</summary>
public static class LiveToolExitCodes
{
    /// <summary>Command completed successfully.</summary>
    public const int Success = 0;

    /// <summary>Command failed because of a runtime, validation, or provider error.</summary>
    public const int Failure = 1;

    /// <summary>Command-line parse or usage error.</summary>
    public const int Usage = 2;

    /// <summary>Target project, session, skill, or command was not found.</summary>
    public const int NotFound = 3;

    /// <summary>Permission or policy denied.</summary>
    public const int PolicyDenied = 4;

    /// <summary>Required in-process service or context is unavailable.</summary>
    public const int ServiceUnavailable = 5;

    /// <summary>Timeout or cancellation.</summary>
    public const int TimeoutOrCancellation = 6;

    /// <summary>Unsupported capability in the current provider or runtime.</summary>
    public const int Unsupported = 7;
}
