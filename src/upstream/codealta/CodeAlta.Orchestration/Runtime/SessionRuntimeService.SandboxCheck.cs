namespace CodeAlta.Orchestration.Runtime;

/// <summary>Step contract retained for sandbox check callers.</summary>
public sealed record SandboxCheckStep(string Id, bool Passed, string Detail);

public sealed partial class SessionRuntimeService
{
    // NOE: No backend, worker, probe command or network request is started.
    public (bool IsAvailable, string Reason) GetSandboxAvailability() => (false, SandboxProfiles.Unsupported);

    public IAsyncEnumerable<SandboxCheckStep> CheckSandboxAsync(string profileName, CancellationToken cancellationToken = default)
        => throw new NotSupportedException(SandboxProfiles.Unsupported);

    public string? SandboxWorkerCommandLine
    {
        get => null;
        init
        {
            if (value is not null) throw new NotSupportedException(SandboxProfiles.Unsupported);
        }
    }
}
