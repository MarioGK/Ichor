using Noe.Primitives;

namespace Noe.Sandboxes.StaticHost;

/// <summary>
/// Registry of operator-configured BYO static hosts exposed via <see cref="StaticHostProvider"/>.
/// </summary>
public interface IStaticHostRegistry
{
    StaticHostDefinition? GetByExternalId(SandboxExternalId id);
    StaticHostDefinition? GetByHostId(string hostId);
    IReadOnlyList<StaticHostDefinition> ListAll();
    void Register(StaticHostDefinition definition);
}

/// <summary>
/// Thread-safe in-memory registry of <see cref="StaticHostDefinition"/> entries.
/// </summary>
public sealed class InMemoryStaticHostRegistry : IStaticHostRegistry
{
    private readonly Lock _gate = new();
    private readonly Dictionary<string, StaticHostDefinition> _byExternalId = new(StringComparer.Ordinal);
    private readonly Dictionary<string, StaticHostDefinition> _byHostId = new(StringComparer.OrdinalIgnoreCase);
    private readonly bool _supportsUnixUidIsolation;

    public InMemoryStaticHostRegistry(
        IEnumerable<StaticHostDefinition>? initialHosts = null,
        bool supportsUnixUidIsolation = false)
    {
        _supportsUnixUidIsolation = supportsUnixUidIsolation;

        if (initialHosts is not null)
        {
            foreach (StaticHostDefinition host in initialHosts)
                Register(host);
        }
    }

    public StaticHostDefinition? GetByExternalId(SandboxExternalId id)
    {
        if (string.IsNullOrEmpty(id.Value))
            return null;

        lock (_gate)
        {
            return _byExternalId.TryGetValue(id.Value, out StaticHostDefinition? host) ? host : null;
        }
    }

    public StaticHostDefinition? GetByHostId(string hostId)
    {
        if (string.IsNullOrWhiteSpace(hostId))
            return null;

        lock (_gate)
        {
            return _byHostId.TryGetValue(hostId.Trim(), out StaticHostDefinition? host) ? host : null;
        }
    }

    public IReadOnlyList<StaticHostDefinition> ListAll()
    {
        lock (_gate)
        {
            return [.. _byExternalId.Values];
        }
    }

    public void Register(StaticHostDefinition definition)
    {
        ArgumentNullException.ThrowIfNull(definition);
        NoeResult<StaticHostDefinition> validation = definition.Validate(_supportsUnixUidIsolation);
        if (!validation.IsSuccess)
            throw new ArgumentException(validation.Error.Message, nameof(definition));

        string trimmedHostId = definition.HostId.Trim();
        StaticHostDefinition stored = definition with { HostId = trimmedHostId };
        SandboxExternalId externalId = definition.ResolveExternalId();

        lock (_gate)
        {
            if (_byExternalId.TryGetValue(externalId.Value, out StaticHostDefinition? existingByExt) &&
                !string.Equals(existingByExt.HostId.Trim(), trimmedHostId, StringComparison.OrdinalIgnoreCase))
            {
                throw new ArgumentException(
                    $"Static host '{definition.HostId}' collides with '{existingByExt.HostId}' on normalized external ID '{externalId.Value}'.",
                    nameof(definition));
            }

            _byExternalId[externalId.Value] = stored;
            _byHostId[trimmedHostId] = stored;
        }
    }
}
