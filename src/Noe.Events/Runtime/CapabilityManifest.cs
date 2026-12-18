using System.Text.Json.Nodes;
using Noe.Events.Catalog;

namespace Noe.Events.Runtime;

/// <summary>Checks facade calls against a handler version's immutable capability manifest (Astra B07).</summary>
public static class CapabilityManifest
{
    /// <summary>
    /// Whether <paramref name="granted"/> covers <paramref name="required"/>: an exact match, or a grant ending in
    /// <c>*</c> whose prefix the requirement starts with (<c>emit:custom.release.*</c> covers <c>emit:custom.release.candidate</c>).
    /// </summary>
    public static bool Grants(IReadOnlyList<string> granted, string required)
    {
        foreach (var grant in granted)
        {
            if (string.Equals(grant, required, StringComparison.Ordinal)
                || (grant.EndsWith('*') && required.StartsWith(grant.AsSpan(0, grant.Length - 1), StringComparison.Ordinal)))
            {
                return true;
            }
        }

        return false;
    }

    /// <summary>The capability a call needs, derived from its options object.</summary>
    /// <exception cref="ReservedNamespaceException"><c>emit</c> of a non-<c>custom.*</c> type.</exception>
    /// <exception cref="FacadeCallException">A field the capability depends on is missing.</exception>
    public static string Required(FacadeOperation operation, JsonObject options)
    {
        switch (operation.Rule)
        {
            case CapabilityRule.EmitType:
                var type = StringField(operation, options, "type");
                return EventCatalog.IsCustomNamespace(type) ? operation.Capability + type : throw new ReservedNamespaceException(type);
            case CapabilityRule.DispatchRole:
                return operation.Capability + StringField(operation, options, "role");
            case CapabilityRule.HttpAllowlist:
                return operation.Capability + StringField(operation, options, "allowlistId");
            default:
                return operation.Capability;
        }
    }

    private static string StringField(FacadeOperation operation, JsonObject options, string name) =>
        options[name] is JsonValue value && value.TryGetValue<string>(out var text) && text.Length > 0
            ? text
            : throw new FacadeCallException(operation.Operation, $"'{name}' must be a non-empty string");
}
