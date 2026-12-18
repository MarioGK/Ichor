using System.Collections.Immutable;
using System.Text.Json;
using Noe.Contracts.Policy;
using Noe.Primitives;
using Noe.Secrets.Crypto;

namespace Noe.Secrets.Service;

/// <param name="OwnerWorkspaceId">
/// The workspace that owns a non-global secret. Null marks an instance-level secret that only instance administrators
/// may use. When set it is bound into the authenticated identity, so relabelling the row fails decryption.
/// </param>
public sealed record VaultRecord(SecretMetadata Metadata, bool AdminOnly, EncryptedEnvelope Envelope,
    WorkspaceId? OwnerWorkspaceId = null)
{
    // Reconstruct from the destination columns. Lengths distinguish null and avoid separator aliases.
    // Instance-level rows keep the original identity so existing envelopes stay readable.
    internal static string Identity(SecretMetadata m, bool adminOnly, WorkspaceId? owner = null) => owner is { } ws
        ? FormattableString.Invariant(
            $"secret:{m.SecretId.Value.Length}:{m.SecretId}:{(int)m.Scope}:{m.ScopeId?.Length ?? -1}:{m.ScopeId}:{m.Name.Length}:{m.Name}:{m.Version}:{adminOnly}:ws:{ws.Value.Length}:{ws.Value}")
        : FormattableString.Invariant(
            $"secret:{m.SecretId.Value.Length}:{m.SecretId}:{(int)m.Scope}:{m.ScopeId?.Length ?? -1}:{m.ScopeId}:{m.Name.Length}:{m.Name}:{m.Version}:{adminOnly}");

    internal string Identity() => Identity(Metadata, AdminOnly, OwnerWorkspaceId);
}

public sealed record VaultSnapshot(
    EncryptedEnvelope Sentinel,
    ImmutableDictionary<SecretId, VaultRecord> Records,
    ImmutableDictionary<PeerId, long> GrantGenerations);

/// <summary>
/// One writer per vault. Load returns a detached snapshot, or null for an uninitialized store.
/// Commit must replace the whole inventory atomically, e.g. in one SQLite writer transaction.
/// Key material and request_secret answers never enter this store.
/// </summary>
public interface IVaultStore
{
    VaultSnapshot? Load();
    void Commit(VaultSnapshot snapshot);
}

public sealed class InMemoryVaultStore : IVaultStore
{
    private volatile VaultSnapshot? _snapshot;

    public VaultSnapshot? Load() => _snapshot is { } snapshot ? Copy(snapshot) : null;
    public void Commit(VaultSnapshot snapshot) => _snapshot = Copy(snapshot);

    // D09 envelopes contain mutable byte arrays. Never share them across the store boundary.
    private static VaultSnapshot Copy(VaultSnapshot snapshot) => snapshot with
    {
        Sentinel = Copy(snapshot.Sentinel),
        Records = snapshot.Records.ToImmutableDictionary(p => p.Key,
            p => p.Value with { Envelope = Copy(p.Value.Envelope) })
    };

    private static EncryptedEnvelope Copy(EncryptedEnvelope e) => e with
    {
        Nonce = [.. e.Nonce], Tag = [.. e.Tag], Ciphertext = [.. e.Ciphertext],
        FingerprintHmac = [.. e.FingerprintHmac]
    };
}

/// <summary>Standalone atomic persistence. Supply the corresponding externally protected key on reopen.</summary>
public sealed class FileVaultStore(string path) : IVaultStore
{
    private readonly string _path = Path.GetFullPath(path);

    public VaultSnapshot? Load()
    {
        try
        {
            using var file = File.Open(_path, FileMode.Open, FileAccess.Read, FileShare.Read | FileShare.Delete);
            return JsonSerializer.Deserialize<VaultSnapshot>(file) ?? throw new InvalidDataException("Invalid vault.");
        }
        catch (FileNotFoundException) { return null; }
        catch (DirectoryNotFoundException) { return null; }
    }

    public void Commit(VaultSnapshot snapshot)
    {
        var directory = Path.GetDirectoryName(_path)!;
        Directory.CreateDirectory(directory);
        var staging = Path.Combine(directory, $".{Guid.NewGuid():N}.tmp");
        try
        {
            var options = new FileStreamOptions { Mode = FileMode.CreateNew, Access = FileAccess.Write, Share = FileShare.None };
            if (!OperatingSystem.IsWindows())
                options.UnixCreateMode = UnixFileMode.UserRead | UnixFileMode.UserWrite;
            using (var file = new FileStream(staging, options))
            {
                JsonSerializer.Serialize(file, snapshot);
                file.Flush(flushToDisk: true);
            }
            File.Move(staging, _path, overwrite: true);
        }
        finally
        {
            File.Delete(staging);
        }
    }
}
