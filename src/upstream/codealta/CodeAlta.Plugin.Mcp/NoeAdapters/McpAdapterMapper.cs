// NOE: C08e internal mapper between CodeAlta.Plugin.Mcp internal models and public NoeAdapters DTOs.
using System.Collections.ObjectModel;

namespace CodeAlta.Plugin.Mcp.NoeAdapters;

internal static class McpAdapterMapper
{
    public static NoeMcpConfigScope ToPublic(McpConfigScope scope) => scope switch
    {
        McpConfigScope.Global => NoeMcpConfigScope.Global,
        McpConfigScope.Project => NoeMcpConfigScope.Project,
        _ => throw new ArgumentOutOfRangeException(nameof(scope), scope, "Unsupported MCP config scope."),
    };

    public static McpConfigScope ToInternal(NoeMcpConfigScope scope) => scope switch
    {
        NoeMcpConfigScope.Global => McpConfigScope.Global,
        NoeMcpConfigScope.Project => McpConfigScope.Project,
        _ => throw new ArgumentOutOfRangeException(nameof(scope), scope, "Unsupported MCP config scope."),
    };

    public static NoeMcpConfigFlavor ToPublic(McpConfigFlavor flavor) => flavor switch
    {
        McpConfigFlavor.CodeAlta => NoeMcpConfigFlavor.CodeAlta,
        McpConfigFlavor.Copilot => NoeMcpConfigFlavor.Copilot,
        McpConfigFlavor.Vscode => NoeMcpConfigFlavor.Vscode,
        McpConfigFlavor.Claude => NoeMcpConfigFlavor.Claude,
        McpConfigFlavor.Intellij => NoeMcpConfigFlavor.Intellij,
        _ => throw new ArgumentOutOfRangeException(nameof(flavor), flavor, "Unsupported MCP config flavor."),
    };

    public static McpConfigFlavor ToInternal(NoeMcpConfigFlavor flavor) => flavor switch
    {
        NoeMcpConfigFlavor.CodeAlta => McpConfigFlavor.CodeAlta,
        NoeMcpConfigFlavor.Copilot => McpConfigFlavor.Copilot,
        NoeMcpConfigFlavor.Vscode => McpConfigFlavor.Vscode,
        NoeMcpConfigFlavor.Claude => McpConfigFlavor.Claude,
        NoeMcpConfigFlavor.Intellij => McpConfigFlavor.Intellij,
        _ => throw new ArgumentOutOfRangeException(nameof(flavor), flavor, "Unsupported MCP config flavor."),
    };

    public static NoeMcpConfigOrigin ToPublic(McpConfigOrigin origin) => origin switch
    {
        McpConfigOrigin.CodeAlta => NoeMcpConfigOrigin.CodeAlta,
        McpConfigOrigin.Common => NoeMcpConfigOrigin.Common,
        McpConfigOrigin.Copilot => NoeMcpConfigOrigin.Copilot,
        McpConfigOrigin.Vscode => NoeMcpConfigOrigin.Vscode,
        _ => throw new ArgumentOutOfRangeException(nameof(origin), origin, "Unsupported MCP config origin."),
    };

    public static McpConfigOrigin ToInternal(NoeMcpConfigOrigin origin) => origin switch
    {
        NoeMcpConfigOrigin.CodeAlta => McpConfigOrigin.CodeAlta,
        NoeMcpConfigOrigin.Common => McpConfigOrigin.Common,
        NoeMcpConfigOrigin.Copilot => McpConfigOrigin.Copilot,
        NoeMcpConfigOrigin.Vscode => McpConfigOrigin.Vscode,
        _ => throw new ArgumentOutOfRangeException(nameof(origin), origin, "Unsupported MCP config origin."),
    };

    public static NoeMcpTransportKind ToPublic(McpTransportKind transport) => transport switch
    {
        McpTransportKind.Stdio => NoeMcpTransportKind.Stdio,
        McpTransportKind.Http => NoeMcpTransportKind.Http,
        _ => throw new ArgumentOutOfRangeException(nameof(transport), transport, "Unsupported MCP transport kind."),
    };

    public static McpTransportKind ToInternal(NoeMcpTransportKind transport) => transport switch
    {
        NoeMcpTransportKind.Stdio => McpTransportKind.Stdio,
        NoeMcpTransportKind.Http => McpTransportKind.Http,
        _ => throw new ArgumentOutOfRangeException(nameof(transport), transport, "Unsupported MCP transport kind."),
    };

    public static NoeMcpSkipReason ToPublic(McpSkipReason reason) => reason switch
    {
        McpSkipReason.Invalid => NoeMcpSkipReason.Invalid,
        McpSkipReason.InputVariable => NoeMcpSkipReason.InputVariable,
        McpSkipReason.UnknownVariable => NoeMcpSkipReason.UnknownVariable,
        McpSkipReason.EnvironmentFile => NoeMcpSkipReason.EnvironmentFile,
        _ => throw new ArgumentOutOfRangeException(nameof(reason), reason, "Unsupported MCP skip reason."),
    };

    public static NoeMcpOAuthConfig? ToPublic(McpOAuthOptions? oauth) => oauth is null
        ? null
        : new NoeMcpOAuthConfig
        {
            Enabled = oauth.Enabled,
            ClientId = oauth.ClientId,
            ClientSecret = oauth.ClientSecret,
            ClientMetadataDocumentUri = oauth.ClientMetadataDocumentUri,
            RedirectUri = oauth.RedirectUri,
            Scopes = oauth.Scopes.Count == 0 ? [] : [.. oauth.Scopes],
            DynamicClientRegistration = oauth.DynamicClientRegistration,
        };

    public static McpOAuthOptions? ToInternal(NoeMcpOAuthConfig? oauth) => oauth is null
        ? null
        : new McpOAuthOptions
        {
            Enabled = oauth.Enabled,
            ClientId = oauth.ClientId,
            ClientSecret = oauth.ClientSecret,
            ClientMetadataDocumentUri = oauth.ClientMetadataDocumentUri,
            RedirectUri = oauth.RedirectUri,
            Scopes = oauth.Scopes.Count == 0 ? [] : [.. oauth.Scopes],
            DynamicClientRegistration = oauth.DynamicClientRegistration,
        };

    public static NoeMcpOAuthTokenStatus ToPublic(McpOAuthTokenStatus status) => new()
    {
        Server = status.Server,
        HasToken = status.HasToken,
        TokenType = status.TokenType,
        Scope = status.Scope,
        ObtainedAt = status.ObtainedAt,
        ExpiresAt = status.ExpiresAt,
        Path = status.Path,
    };

    public static NoeMcpServerDefinition ToPublic(McpServerDefinition definition) => new()
    {
        Key = definition.Key,
        Transport = ToPublic(definition.Transport),
        SourceScope = ToPublic(definition.SourceScope),
        SourcePath = definition.SourcePath,
        SourceFlavor = ToPublic(definition.SourceFlavor),
        SourceOrigin = ToPublic(definition.SourceOrigin),
        Command = definition.Command,
        Args = definition.Args.Count == 0 ? [] : [.. definition.Args],
        Cwd = definition.Cwd,
        Env = CopyReadOnlyDictionary(definition.Env),
        Url = definition.Url,
        Headers = CopyReadOnlyDictionary(definition.Headers),
        OAuth = ToPublic(definition.OAuth),
    };

    public static McpServerDefinition ToInternal(NoeMcpServerDefinition definition) => new()
    {
        Key = definition.Key,
        Transport = ToInternal(definition.Transport),
        SourceScope = ToInternal(definition.SourceScope),
        SourcePath = definition.SourcePath,
        SourceFlavor = ToInternal(definition.SourceFlavor),
        SourceOrigin = ToInternal(definition.SourceOrigin),
        Command = definition.Command,
        Args = definition.Args.Count == 0 ? [] : [.. definition.Args],
        Cwd = definition.Cwd,
        Env = new Dictionary<string, string>(definition.Env, StringComparer.Ordinal),
        Url = definition.Url,
        Headers = new Dictionary<string, string>(definition.Headers, StringComparer.Ordinal),
        OAuth = ToInternal(definition.OAuth),
    };

    public static NoeMcpSkippedServer ToPublic(McpSkippedServer skipped) => new()
    {
        Key = skipped.Key,
        Scope = ToPublic(skipped.Scope),
        Origin = ToPublic(skipped.Origin),
        Path = skipped.Path,
        Reason = ToPublic(skipped.Reason),
        Message = McpRedactor.RedactValue(null, skipped.Message),
    };

    public static NoeMcpConfigSource ToPublic(McpConfigSource source) => new()
    {
        InheritedIndex = source.InheritedIndex,
        Scope = ToPublic(source.Scope),
        Origin = ToPublic(source.Origin),
        Path = source.Path,
        Exists = source.Exists,
        DirectoryExists = source.DirectoryExists,
        IsWritable = source.IsWritable,
        Flavor = source.Flavor is { } flavor ? ToPublic(flavor) : null,
        RootKey = source.RootKey,
        IsValid = source.IsValid,
        Diagnostic = source.Diagnostic is null ? null : McpRedactor.RedactValue(null, source.Diagnostic),
        Servers = source.Servers.Count == 0 ? [] : [.. source.Servers.Select(ToPublic)],
        SkippedServers = source.SkippedServers.Count == 0 ? [] : [.. source.SkippedServers.Select(ToPublic)],
    };

    public static NoeMcpEffectiveServer ToPublic(McpEffectiveServer effective) => new()
    {
        InheritedIndex = effective.InheritedIndex,
        Definition = ToPublic(effective.Definition),
        OverridesGlobal = effective.OverridesGlobal,
        ShadowedGlobalDefinition = effective.ShadowedGlobalDefinition is { } shadowed ? ToPublic(shadowed) : null,
    };

    public static NoeMcpShadowedServer ToPublic(McpShadowedServer shadowed) => new()
    {
        Definition = ToPublic(shadowed.Definition),
        OverriddenBy = ToPublic(shadowed.OverriddenBy),
    };

    public static NoeMcpConfigSnapshot ToPublic(McpConfigSnapshot snapshot) => new()
    {
        Sources = snapshot.Sources.Count == 0 ? [] : [.. snapshot.Sources.Select(ToPublic)],
        ExternalSources = snapshot.ExternalSources.Count == 0 ? [] : [.. snapshot.ExternalSources.Select(ToPublic)],
        EffectiveServers = snapshot.EffectiveServers.Count == 0 ? [] : [.. snapshot.EffectiveServers.Select(ToPublic)],
        ShadowedServers = snapshot.ShadowedServers.Count == 0 ? [] : [.. snapshot.ShadowedServers.Select(ToPublic)],
        DefaultWriteScope = ToPublic(snapshot.DefaultWriteScope),
    };

    public static NoeMcpDiagnostic ToPublic(McpRuntimeDiagnostic diagnostic) => new()
    {
        Code = diagnostic.Code,
        Message = McpRedactor.RedactValue(null, diagnostic.Message),
        Server = diagnostic.Server,
        Tool = diagnostic.Tool,
        Transport = diagnostic.Transport,
    };

    public static McpExternalContext ToInternal(NoeMcpExternalContext context)
        => new(context.ProjectDirectory, context.UserHome);

    public static NoeMcpPolicySnapshot ToPublic(McpPolicyOptions policy) => new()
    {
        Enabled = policy.Enabled,
        ConnectOnStartup = policy.ConnectOnStartup,
        StartupTimeoutMs = policy.StartupTimeoutMs,
        ToolTimeoutMs = policy.ToolTimeoutMs,
        MaxToolOutputChars = policy.MaxToolOutputChars,
        DiscoverInPrompt = policy.DiscoverInPrompt,
        PromptMaxServers = policy.PromptMaxServers,
        PromptMaxTools = policy.PromptMaxTools,
        DirectExposure = policy.DirectExposure,
        DirectToolThreshold = policy.DirectToolThreshold,
        ConfigScopes = policy.ConfigScopes,
        PreferredWriteScope = policy.PreferredWriteScope,
        Servers = policy.Servers.Count == 0
            ? ReadOnlyDictionary<string, NoeMcpServerPolicySnapshot>.Empty
            : new ReadOnlyDictionary<string, NoeMcpServerPolicySnapshot>(
                policy.Servers.ToDictionary(static p => p.Key, static p => ToPublic(p.Value), StringComparer.Ordinal)),
        ServerSpaces = policy.ServerSpaces.Count == 0
            ? ReadOnlyDictionary<string, IReadOnlyList<string>>.Empty
            : new ReadOnlyDictionary<string, IReadOnlyList<string>>(
                policy.ServerSpaces.ToDictionary(static p => p.Key, static p => (IReadOnlyList<string>)[.. p.Value], StringComparer.OrdinalIgnoreCase)),
    };

    public static NoeMcpServerPolicySnapshot ToPublic(McpServerPolicyOptions server) => new()
    {
        Enabled = server.Enabled,
        Required = server.Required,
        DirectExposure = server.DirectExposure,
        DirectTools = server.DirectTools.Count == 0 ? [] : [.. server.DirectTools],
        AllowedTools = server.AllowedTools.Count == 0 ? [] : [.. server.AllowedTools],
        DisabledTools = server.DisabledTools.Count == 0 ? [] : [.. server.DisabledTools],
        DisabledSkills = server.DisabledSkills.Count == 0 ? [] : [.. server.DisabledSkills],
        DisabledByRepository = server.DisabledByRepository,
        ToolLocks = CopyReadOnlyDictionary(server.ToolLocks),
        SkillLocks = CopyReadOnlyDictionary(server.SkillLocks),
        StartupTimeoutMs = server.StartupTimeoutMs,
        ToolTimeoutMs = server.ToolTimeoutMs,
    };

    public static IReadOnlyDictionary<string, string> CopyReadOnlyDictionary(IReadOnlyDictionary<string, string> values)
        => values.Count == 0
            ? ReadOnlyDictionary<string, string>.Empty
            : new ReadOnlyDictionary<string, string>(new Dictionary<string, string>(values, StringComparer.Ordinal));
}
