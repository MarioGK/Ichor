using System.Security.Cryptography;
using System.Text.Json;
using Microsoft.Extensions.DependencyInjection;

namespace Noe.Secrets.Service;

/// <summary>Checks that the configured vault can open and authenticate its on-disk sentinel.</summary>
public interface IVaultHealthProbe
{
    bool IsReady { get; }
}

internal sealed class VaultHealthProbe(IServiceProvider services) : IVaultHealthProbe
{
    public bool IsReady
    {
        get
        {
            try { return services.GetRequiredService<VaultService>().IsReady(); }
            catch (Exception ex) when (ex is CryptographicException or IOException or UnauthorizedAccessException
                or JsonException or InvalidDataException or ObjectDisposedException)
            {
                return false;
            }
        }
    }
}
