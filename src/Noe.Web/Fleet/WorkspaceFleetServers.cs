using System.Net;
using Noe.Contracts.Ui;
using Noe.Identity.Sessions;
using Noe.Primitives;

namespace Noe.Web.Projections.Live;

public enum FleetConnectionKind { Tailscale, NetBird, Ssh }

public sealed record FleetServerRegistration(string Id, string Name, FleetConnectionKind Kind,
    string Host, string? SshUser, int Port, bool Paired = false);

public sealed record FleetReporterIdentity(WorkspaceId WorkspaceId, string Id, string Name);

/// <summary>Stores connection details for operator-managed fleet servers.</summary>
public sealed class WorkspaceFleetServers
{
    private readonly SqliteLiveWorkspaceStore _store;
    private readonly IIdentityStore? _identity;

    public WorkspaceFleetServers(SqliteLiveWorkspaceStore store, IIdentityStore? identity = null)
    {
        _store = store;
        _identity = identity;
        store.Write(db => db.Execute("""
            CREATE TABLE IF NOT EXISTS app_fleet_registrations (
                workspace_id TEXT NOT NULL,
                id TEXT NOT NULL,
                name TEXT NOT NULL,
                kind TEXT NOT NULL,
                host TEXT NOT NULL,
                ssh_user TEXT,
                port INTEGER NOT NULL,
                PRIMARY KEY (workspace_id, id),
                UNIQUE (workspace_id, kind, host, port)
            ) STRICT;
            CREATE TABLE IF NOT EXISTS app_fleet_reporters (
                workspace_id TEXT NOT NULL,
                server_id TEXT NOT NULL,
                token_hash TEXT NOT NULL UNIQUE,
                PRIMARY KEY (workspace_id,server_id),
                FOREIGN KEY(workspace_id,server_id) REFERENCES app_fleet_registrations(workspace_id,id) ON DELETE CASCADE
            ) STRICT;
            """));
    }

    public async Task<IReadOnlyList<FleetServerRegistration>> ListAsync(ViewerContext viewer, CancellationToken ct = default)
    {
        await AuthorizeAsync(viewer, write: false, ct).ConfigureAwait(false);
        return _store.Read(db => db.Query("""
            SELECT id,name,kind,host,ssh_user,port,r.server_id IS NOT NULL
            FROM app_fleet_registrations s LEFT JOIN app_fleet_reporters r
            ON r.workspace_id=s.workspace_id AND s.id=r.server_id
            WHERE s.workspace_id=$0 ORDER BY name COLLATE NOCASE,id
            """, row => new FleetServerRegistration(row.GetString(0), row.GetString(1),
                Enum.Parse<FleetConnectionKind>(row.GetString(2)), row.GetString(3), row.Optional(4), row.GetInt32(5), row.GetInt32(6) != 0),
            viewer.WorkspaceId.Value));
    }

    public async Task<FleetServerRegistration> AddAsync(ViewerContext viewer, string name, FleetConnectionKind kind,
        string host, string? sshUser, int port, CancellationToken ct = default)
    {
        await AuthorizeAsync(viewer, write: true, ct).ConfigureAwait(false);
        name = name.Trim();
        sshUser = string.IsNullOrWhiteSpace(sshUser) ? null : sshUser.Trim();
        if (name.Length is < 1 or > 100 || name.Any(char.IsControl) || !Enum.IsDefined(kind) ||
            port is < 1 or > 65_535 || !IsValidUser(sshUser))
            throw new LiveCommandException("invalid_fleet_server");

        var registration = new FleetServerRegistration(Guid.NewGuid().ToString("N"), name, kind,
            NormalizeHost(host.Trim()), sshUser, port);
        ct.ThrowIfCancellationRequested();
        var rows = _store.Write(db => db.Execute("""
            INSERT INTO app_fleet_registrations (workspace_id,id,name,kind,host,ssh_user,port)
            VALUES ($0,$1,$2,$3,$4,$5,$6)
            ON CONFLICT (workspace_id,kind,host,port) DO NOTHING
            """, viewer.WorkspaceId.Value, registration.Id, registration.Name, registration.Kind.ToString(),
            registration.Host, registration.SshUser, registration.Port));
        if (rows != 1)
            throw new LiveCommandException("fleet_server_exists", 409);
        return registration;
    }

    // A reporting key can only identify a pre-registered machine. The caller never supplies
    // a workspace, hostname, workload count, or role.
    public FleetReporterIdentity? ResolveReporter(string tokenHash) => _store.Read(db => db.Query("""
        SELECT s.workspace_id,s.id,s.name
        FROM app_fleet_reporters r JOIN app_fleet_registrations s
        ON s.workspace_id=r.workspace_id AND s.id=r.server_id
        WHERE r.token_hash=$0
        """, row => new FleetReporterIdentity(new(row.GetString(0)), row.GetString(1), row.GetString(2)),
        tokenHash).SingleOrDefault());

    public async Task PairAsync(ViewerContext viewer, string id, string fingerprint, CancellationToken ct = default)
    {
        await AuthorizeAsync(viewer, write: true, ct).ConfigureAwait(false);
        string hash = fingerprint.Trim().ToLowerInvariant();
        if (hash.Length != 64 || !hash.All(char.IsAsciiHexDigit))
            throw new LiveCommandException("invalid_fleet_fingerprint");
        int changed = _store.Write(db => db.Execute("""
            INSERT INTO app_fleet_reporters(workspace_id,server_id,token_hash)
            SELECT workspace_id,id,$2 FROM app_fleet_registrations WHERE workspace_id=$0 AND id=$1
            ON CONFLICT DO NOTHING
            """, viewer.WorkspaceId.Value, id, hash));
        if (changed != 1) throw new LiveCommandException("fleet_pairing_failed", 409);
    }

    public async Task<bool> RemoveAsync(ViewerContext viewer, string id, CancellationToken ct = default)
    {
        await AuthorizeAsync(viewer, write: true, ct).ConfigureAwait(false);
        return _store.Write(db =>
        {
            db.Execute("DELETE FROM app_fleet_reporters WHERE workspace_id=$0 AND server_id=$1", viewer.WorkspaceId.Value, id);
            if (db.Query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='app_fleet_nodes'", r => r.GetInt32(0)).Count != 0)
                db.Execute("DELETE FROM app_fleet_nodes WHERE workspace_id=$0 AND node_id=$1", viewer.WorkspaceId.Value, IThreadServers.PairedNode(id));
            return db.Execute("DELETE FROM app_fleet_registrations WHERE workspace_id=$0 AND id=$1",
                viewer.WorkspaceId.Value, id) != 0;
        });
    }

    private async ValueTask AuthorizeAsync(ViewerContext viewer, bool write, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        if (_identity is null)
            throw new LiveCommandException("fleet_registration_unavailable", 503);
        if (write && viewer.Role != WorkspaceRole.Owner || !await _identity.ExecuteAsync(tx =>
                tx.FindMember(viewer.WorkspaceId, viewer.UserId) is { RemovedAt: null } member &&
                (!write || member.Role == WorkspaceRole.Owner) &&
                tx.FindUser(viewer.UserId)?.Account is { DisabledAt: null }, ct).ConfigureAwait(false))
            throw new LiveCommandException("fleet_registration_denied", 403);
    }

    private static bool IsValidUser(string? user) => user is null ||
        user.Length is > 0 and <= 64 && (char.IsAsciiLetterOrDigit(user[0]) || user[0] == '_') &&
        user.All(c => char.IsAsciiLetterOrDigit(c) || c is '_' or '-' or '.');

    private static string NormalizeHost(string host)
    {
        if (host.Length is > 0 and <= 253 && !host.Contains('%'))
        {
            if (IPAddress.TryParse(host.Trim('[', ']'), out var ip) &&
                (host.Contains(':') || ip.ToString() == host))
                return ip.ToString();

            string dns = host.TrimEnd('.');
            if (dns.Length > 0 && dns.Split('.').All(part => part.Length is > 0 and <= 63 &&
                    char.IsAsciiLetterOrDigit(part[0]) && char.IsAsciiLetterOrDigit(part[^1]) &&
                    part.All(c => char.IsAsciiLetterOrDigit(c) || c == '-')))
                return dns.ToLowerInvariant();
        }
        throw new LiveCommandException("invalid_fleet_host");
    }
}
