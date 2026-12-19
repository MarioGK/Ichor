using CodeAlta.Agent;
using Noe.Abstractions.Policy;

namespace Noe.CodeAlta.Bridge;

public sealed class CodeAltaBridgeOptions
{
    public required string DataDir { get; init; }
    public string? DefaultWorkspaceRoot { get; init; }
    public string? DefaultProvider
    {
        get => CodeAltaProviderConfiguration.Canonical(field ?? Lookup("NOE_DEFAULT_PROVIDER"));
        init;
    }
    public string? DefaultModel
    {
        get => (field ?? Lookup("NOE_DEFAULT_MODEL"))?.Trim() is { Length: > 0 } model ? model : null;
        init;
    }
    public bool ReadsUserHome { get; init; }
    public bool EnableCodexCliPlugin { get; init; }
    public bool EnableGitPlugin { get; init; }
    public bool EnableMcpPlugin { get; init; }
    public Func<string, string?>? EnvironmentLookup { get; init; }
    public IVaultService? Vault { get; init; }

    /// <summary>Register additional upstream providers, including offline executors.</summary>
    public Action<ModelProviderRegistry>? ConfigureModelProviders { get; init; }

    internal string? Lookup(string name) => (EnvironmentLookup ?? Environment.GetEnvironmentVariable)(name);
    internal bool UseCodexCli => EnableCodexCliPlugin || DefaultProvider == "codex-cli";
    internal string Root => Path.Combine(Path.GetFullPath(DataDir), "codealta");
    internal string CodexHome => Path.Combine(Root, "codex");
    internal string Workspace => Path.GetFullPath(DefaultWorkspaceRoot ?? Path.Combine(Root, "workspace"));
}
