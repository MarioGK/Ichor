using System.Text;
using CodeAlta.Agent;
using CodeAlta.Catalog;
using CodeAlta.Hosting;
using Noe.Abstractions.Policy;
using Noe.Contracts.Policy;
using Noe.Primitives;

namespace Noe.CodeAlta.Bridge;

public sealed class CodeAltaProviderConfiguration(CodeAltaBridgeOptions options, IVaultService? vault = null)
{
    private sealed record Provider(string Key, string Type, string[] Names, string Model, string? Url = null);

    // The API adapters have no descriptor default and listing models can require network access.
    // Supply a chat model in memory, leaving discovery and per-turn model overrides enabled.
    private static readonly Provider[] Providers =
    [
        new("openai", "openai-responses", ["OPENAI_API_KEY"], "gpt-5.4-mini"),
        new("anthropic", "anthropic", ["ANTHROPIC_API_KEY"], "claude-sonnet-4-6"),
        new("gemini", "google-genai", ["GEMINI_API_KEY", "GOOGLE_API_KEY"], "gemini-2.5-flash"),
        new("xai", "xai", ["XAI_API_KEY"], "grok-4.3"),
        new("mistral", "mistral", ["MISTRAL_API_KEY"], "mistral-small-latest"),
        new("zai", "openai-chat", ["ZAI_API_KEY"], "glm-5", "https://api.z.ai/api/paas/v4/"),
        new("deepseek", "openai-chat", ["DEEPSEEK_API_KEY"], "deepseek-v4-flash", "https://api.deepseek.com/v1/"),
        new("openrouter", "openai-chat", ["OPENROUTER_API_KEY"], "openrouter/auto", "https://openrouter.ai/api/v1/"),
    ];

    internal static string? Canonical(string? id) => id?.Trim().ToLowerInvariant() switch
    {
        "google" or "google-genai" => "gemini",
        "z.ai" => "zai",
        null or "" => null,
        var other => other
    };

    internal static bool HasApiDefault(ModelProviderDescriptor descriptor) => Providers.Any(p =>
        p.Key == descriptor.ProviderId.Value && p.Type == descriptor.ProviderType && p.Model == descriptor.DefaultModelId);

    internal static string Missing(string? provider) =>
        Providers.FirstOrDefault(p => p.Key == provider) is { } known
            ? $"Provider unavailable. Configure {string.Join(" or ", known.Names)} in the vault or environment."
            : "Provider unavailable. Configure a CodeAlta provider and its credentials.";

    // Only in-memory definitions reach the registry. Never save these documents to the catalog.
    internal async Task<Action<ModelProviderRegistry>> PrepareAsync(CancellationToken ct)
    {
        var definitions = new List<CodeAltaProviderDocument>();
        var secrets = options.Vault ?? vault;
        var actor = new Principal(PrincipalKind.System);
        var global = await ListAsync(SecretScope.Global, null);
        foreach (var provider in Providers)
        {
            ct.ThrowIfCancellationRequested();
            var scoped = await ListAsync(SecretScope.Provider, provider.Key);
            var entry = scoped.Concat(global).FirstOrDefault(m => provider.Names.Contains(m.Name));
            string? key = null;
            if (entry is not null)
            {
                var read = await secrets!.ReadAsync(actor, entry.Scope, entry.ScopeId, entry.SecretId,
                    bytes => key = Encoding.UTF8.GetString(bytes), ct);
                if (!read.IsSuccess) continue;
            }
            else
            {
                key = provider.Names.Select(options.Lookup).FirstOrDefault(v => !string.IsNullOrWhiteSpace(v));
            }

            if (string.IsNullOrWhiteSpace(key)) continue;
            definitions.Add(new()
            {
                ProviderKey = provider.Key,
                ProviderType = provider.Type,
                ApiKey = key.Trim(),
                ApiUrl = provider.Url,
                Model = options.DefaultProvider == provider.Key ? options.DefaultModel ?? provider.Model : provider.Model
            });
        }

        if (options.DefaultProvider == "claude-code")
        {
            definitions.Add(new()
            {
                ProviderKey = "claude-code", ProviderType = "claude-code",
                ConfigDir = options.ReadsUserHome ? null : Path.Combine(options.Root, "claude")
            });
        }

        return registry =>
        {
            // The upstream builder automatically masks references but not literal credentials.
            foreach (var definition in definitions)
                if (definition.ApiKey is { } key) registry.SecretIssued?.Invoke(key);
            ConfiguredModelProviderRegistryBuilder.RegisterOrReplaceConfiguredProviders(registry, definitions, options.Root);
            options.ConfigureModelProviders?.Invoke(registry);
        };

        async ValueTask<IReadOnlyList<SecretMetadata>> ListAsync(SecretScope scope, string? id)
        {
            if (secrets is null) return [];
            var listed = await secrets.ListAsync(actor, scope, id, ct);
            return listed.IsSuccess ? listed.Value : [];
        }
    }
}
