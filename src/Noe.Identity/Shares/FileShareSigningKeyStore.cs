using System.Security.Cryptography;
using Noe.Secrets;

namespace Noe.Identity.Shares;

public sealed class FileShareSigningKeyStore(string path, bool allowCreate = true) : IShareSigningKeyProvider, IDisposable
{
    private readonly byte[] _key = PrivateFile.LoadOrCreateKey(Path.GetFullPath(path), allowCreate);
    private bool _disposed;

    public ValueTask<ReadOnlyMemory<byte>> GetCurrentKeyAsync(CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        ObjectDisposedException.ThrowIf(_disposed, this);
        return ValueTask.FromResult<ReadOnlyMemory<byte>>(_key);
    }

    public void Dispose()
    {
        _disposed = true;
        CryptographicOperations.ZeroMemory(_key);
    }
}
