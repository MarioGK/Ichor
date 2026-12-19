using Noe.Secrets.Service;

// Keep the existing share API namespace while allowing the vault to register its adapter
// without introducing a dependency from Noe.Secrets back to Noe.Identity.
namespace Noe.Identity.Shares;

/// <summary>
/// Secret-redaction hook executed during the freeze pipeline before computing <c>ContentDigest</c>.
/// The snapshot freezer refuses to freeze with a redactor that is not <see cref="IsConfigured"/>.
/// </summary>
public interface ISecretRedactor
{
    ValueTask<string> RedactAsync(string input, CancellationToken ct);

    /// <summary>False for placeholders that redact nothing (for example a no-op redactor).</summary>
    bool IsConfigured => true;
}

internal sealed class VaultServiceSecretRedactor(VaultService vault) : ISecretRedactor
{
    public ValueTask<string> RedactAsync(string input, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        var masker = vault.CreateMasker();
        return ValueTask.FromResult(masker.ProcessChunk(input) + masker.Flush());
    }
}
