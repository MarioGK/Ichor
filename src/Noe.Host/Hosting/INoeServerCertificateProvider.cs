using System.Security.Cryptography.X509Certificates;

namespace Noe.Host.Hosting;

/// <summary>
/// Supplies TLS certificates when <c>web.certificate.source = "acme-dns01"</c>. The module that implements
/// ACME registers it in the <c>configure</c> callback of <see cref="NoeHostBuilder.CreateWebApplication"/>.
/// </summary>
public interface INoeServerCertificateProvider
{
    /// <summary>The certificate for an SNI host name (<see langword="null"/> when the client sent none).</summary>
    X509Certificate2? GetCertificate(string? hostName);
}
