using System.Security.Cryptography;
using System.Text.Json;
using Noe.Secrets.Crypto;

namespace Noe.Secrets.Service;

/// <summary>
/// One writer per data directory. A rotation publishes two wrapped generations before replacing
/// the atomic vault snapshot. The authenticated sentinel identifies which snapshot committed.
/// </summary>
public sealed class FileVaultKeyRingStore(ProductionVaultOptions options, TimeProvider clock) : IDisposable
{
    private sealed record Document(WrappedVaultKey Active, WrappedVaultKey? Previous = null,
        DateTimeOffset? OverlapEndsAt = null, bool Initializing = false);

    private readonly string _path = options.PathFor("keyring.json");
    private Document _document = null!;
    private char[] _password = [];

    internal VaultKeyRing Open(IVaultStore store)
    {
        var snapshot = store.Load();
        var initialize = !File.Exists(_path);
        if (initialize && snapshot != null)
            throw new CryptographicException("Vault key ring is missing.");

        Array.Clear(_password);
        _password = options.Resolve(initialize);
        if (initialize)
        {
            var first = VaultKeyMaterial.Generate(clock: clock);
            try
            {
                Save(new(KeyWrapper.Wrap(first, _password), Initializing: true), overwrite: false);
                return new VaultKeyRing(first, clock);
            }
            catch
            {
                first.Dispose();
                throw;
            }
        }

        _document = Read();
        if (snapshot is null && !_document.Initializing)
            throw new CryptographicException("Vault snapshot is missing.");
        if (snapshot != null && snapshot.Sentinel is null)
            throw new CryptographicException("Vault sentinel is missing.");

        // If publication stopped before the ciphertext rename, the previous key is still the
        // committed active key, even after a long outage. Discard the candidate only once the
        // service has verified the sentinel AND every row under that committed key.
        bool rollback = _document.Previous != null && snapshot?.Sentinel.KeyId == _document.Previous.KeyId;
        var ring = new VaultKeyRing(Unwrap(rollback ? _document.Previous! : _document.Active), clock);
        try
        {
            if (snapshot != null)
                EncryptionSentinel.Verify(ring, snapshot.Sentinel);
            if (!rollback && _document.Previous != null)
                ring.RestorePrevious(Unwrap(_document.Previous), _document.OverlapEndsAt!.Value);
            return ring;
        }
        catch
        {
            ring.Dispose();
            throw;
        }
    }

    private VaultKeyMaterial Unwrap(WrappedVaultKey wrapped)
    {
        try { return KeyWrapper.Unwrap(wrapped, _password); }
        catch (CryptographicException)
        {
            throw new CryptographicException("Cannot unlock vault. Check the wrapping key and key ring.");
        }
    }

    private Document Read()
    {
        using var stream = File.OpenRead(_path);
        var document = JsonSerializer.Deserialize<Document>(stream);
        if (document?.Active is null ||
            (document.Previous is null) != (document.OverlapEndsAt is null) ||
            document.Previous is { } previous && (document.Initializing ||
                previous.Version != document.Active.Version - 1 || previous.KeyId == document.Active.KeyId))
            throw new CryptographicException("Invalid vault key ring.");
        return document;
    }

    internal bool Initializing => _document.Initializing;

    internal void ConfirmOpen(VaultKeyRing ring)
    {
        if (_document.Initializing)
            Save(new(_document.Active));
        else if (_document.Previous?.KeyId == ring.Active.KeyId)
            Save(new(_document.Previous));
    }

    internal void Stage(VaultKeyRing ring)
    {
        if (_document.Active.KeyId == ring.Active.KeyId)
            return; // Retrying the same snapshot commit.
        if (_document.Previous != null || ring.OverlapEndsAt is null ||
            _document.Active.Version != ring.Active.Version - 1)
            throw new CryptographicException("Unexpected vault generation.");
        Save(new(KeyWrapper.Wrap(ring.Active, _password), _document.Active, ring.OverlapEndsAt));
    }

    internal void Retire(string activeId)
    {
        if (_document.Active.KeyId != activeId)
            throw new CryptographicException("Unexpected vault generation.");
        Save(new(_document.Active));
    }

    internal bool IsCurrent(string id) => _document.Active.KeyId == id &&
        File.ReadAllBytes(_path).AsSpan().SequenceEqual(JsonSerializer.SerializeToUtf8Bytes(_document));

    private void Save(Document document, bool overwrite = true)
    {
        void Write(Stream file) => JsonSerializer.Serialize(file, document);
        if (overwrite)
            PrivateFile.Publish(_path, Write);
        else if (!PrivateFile.TryCreate(_path, Write))
            throw new IOException("Another writer initialized the vault.");
        _document = document;
    }

    public void Dispose() => Array.Clear(_password);
}
