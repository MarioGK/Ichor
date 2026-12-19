namespace Noe.Host.Agents.Providers;

/// <summary>
/// Routes each call to the first client that supports its endpoint. Order is precedence. An endpoint no client
/// supports fails closed with <see cref="NoeModelErrorKind.ModelUnavailable"/>.
/// </summary>
public sealed class NoeCompositeModelClient : INoeModelClient, IDisposable
{
    private readonly INoeModelClient[] _clients;

    public NoeCompositeModelClient(IEnumerable<INoeModelClient> clients)
    {
        ArgumentNullException.ThrowIfNull(clients);
        _clients = clients.Where(c => c is not null && c is not NoeCompositeModelClient).ToArray();
    }

    public IReadOnlyList<INoeModelClient> Clients => _clients;

    public bool Supports(NoeModelEndpoint endpoint) => endpoint is not null && Find(endpoint) is not null;

    public IAsyncEnumerable<NoeModelEvent> StreamAsync(NoeModelRequest request, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(request);
        var client = Find(request.Endpoint) ?? throw new NoeModelException(NoeModelErrorKind.ModelUnavailable,
            $"Provider type '{request.Endpoint.ProviderType}' is not supported by any native client.");
        return client.StreamAsync(request, ct);
    }

    private INoeModelClient? Find(NoeModelEndpoint endpoint)
    {
        foreach (var client in _clients)
        {
            if (client.Supports(endpoint))
            {
                return client;
            }
        }

        return null;
    }

    public void Dispose()
    {
        foreach (var client in _clients)
        {
            (client as IDisposable)?.Dispose();
        }
    }
}
