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
    private sealed record Provider(string Key, string Type, string[] Names, string? Url = null);

    private static readonly Provider[] Providers =
    [
        new("openai", "openai-responses", ["OPENAI_API_KEY"]),
        new("anthropic", "anthropic", ["ANTHROPIC_API_KEY"]),
        new("gemini", "google-genai", ["GEMINI_API_KEY", "GOOGLE_API_KEY"]),
        new("xai", "xai", ["XAI_API_KEY"]),
        new("mistral", "mistral", ["MISTRAL_API_KEY"]),
        new("zai", "openai-chat", ["ZAI_API_KEY"], "https://api.z.ai/api/paas/v4/"),
        new("deepseek", "openai-chat", ["DEEPSEEK_API_KEY"], "https://api.deepseek.com/v1/"),
        new("openrouter", "openai-chat", ["OPENROUTER_API_KEY"], "https://openrouter.ai/api/v1/"),
    ];

    internal static string? Canonical(string? id) => id?.Trim().ToLowerInvariant() switch
    {
        "google" or "google-genai" => "gemini",
        null or "" => null,
        var other => other
    };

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
                var lookup = options.EnvironmentLookup ?? Environment.GetEnvironmentVariable;
                key = provider.Names.Select(lookup).FirstOrDefault(v => !string.IsNullOrWhiteSpace(v));
            }

            if (string.IsNullOrWhiteSpace(key)) continue;
            definitions.Add(new()
            {
                ProviderKey = provider.Key,
                ProviderType = provider.Type,
                ApiKey = key.Trim(),
                ApiUrl = provider.Url,
                Model = Canonical(options.DefaultProvider) == provider.Key ? options.DefaultModel : null
            });
        }

        return registry =>
        {
            // The upstream builder automatically masks references but not literal credentials.
            foreach (var definition in definitions) registry.SecretIssued?.Invoke(definition.ApiKey!);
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
