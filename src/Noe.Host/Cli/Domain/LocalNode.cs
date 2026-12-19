using System.Globalization;
using System.Text.Json;
using Microsoft.Data.Sqlite;
using Noe.Data.Backup;
using Noe.Host.Cli.Core;
using Noe.Host.Config;
using Noe.Host.Hosting;
using Noe.Primitives;

namespace Noe.Host.Cli.Domain;

internal sealed partial class LocalCliStore
{
    // Match NoeServerRunner's precedence without creating a new identity on an inspection command.
    private (PeerId? Peer, PeerIncarnationId? Incarnation) ReadIdentity(Dictionary<string, string> state)
    {
        string? Read(string name)
        {
            var path = Path.Combine(_paths.Root, name);
            return File.Exists(path) ? File.ReadAllText(path).Trim() : null;
        }

        PeerId? peer = PeerId.TryParse(state.GetValueOrDefault("local_peer_id"), out var id) ||
            PeerId.TryParse(Read(NoeServerRunner.PeerIdFileName), out id) ? id : null;
        PeerIncarnationId? incarnation = PeerIncarnationId.TryParse(state.GetValueOrDefault("peer_incarnation"), out var inc) ||
            PeerIncarnationId.TryParse(Read(NoeServerRunner.IncarnationFileName), out inc) ? inc : null;
        return (peer, incarnation);
    }

    private static Dictionary<string, string> ReadState(SqliteConnection? db)
    {
        var state = new Dictionary<string, string>(StringComparer.Ordinal);
        if (db is null || !HasTable(db, "authority_local_state"))
            return state;
        using var cmd = db.CreateCommand();
        cmd.CommandText = "SELECT key,value FROM authority_local_state";
        using var reader = cmd.ExecuteReader();
        while (reader.Read())
            state.Add(reader.GetString(0), reader.GetString(1));
        return state;
    }

    internal ValueTask<DomainCliResult<AuthorityStatusSnapshot>> Status()
    {
        using var db = File.Exists(_paths.MainDatabase) ? Open() : null;
        var state = ReadState(db);
        var (local, _) = ReadIdentity(state);
        var mode = config.Authority.Mode == NoeAuthorityMode.Quorum ? AuthorityMode.Quorum : AuthorityMode.AnchorAuthoritative;
        long.TryParse(state.GetValueOrDefault("highest_observed_epoch"), CultureInfo.InvariantCulture, out var epoch);
        PeerId? leader = null;
        if (db is not null)
        {
            using var cmd = db.CreateCommand();
            if (HasTable(db, "authority_terms"))
            {
                cmd.CommandText = "SELECT term,authority_peer_id,mode FROM authority_terms WHERE ended_at_ms IS NULL ORDER BY term DESC LIMIT 1";
                using var row = cmd.ExecuteReader();
                if (row.Read() && row.GetInt64(0) >= epoch)
                {
                    epoch = row.GetInt64(0);
                    leader = new PeerId(row.GetString(1));
                    mode = row.GetString(2) == "quorum" ? AuthorityMode.Quorum : AuthorityMode.AnchorAuthoritative;
                }
            }
            if (HasTable(db, "authority_log"))
            {
                cmd.CommandText = "SELECT term,authority_peer_id FROM authority_log ORDER BY log_index DESC LIMIT 1";
                using var row = cmd.ExecuteReader();
                if (row.Read() && (row.GetInt64(0) > epoch || leader is null && row.GetInt64(0) == epoch))
                {
                    epoch = row.GetInt64(0);
                    leader = new PeerId(row.GetString(1));
                }
            }
        }

        bool Flag(string key) => state.TryGetValue(key, out var value) && value != "0" &&
            !value.Equals("false", StringComparison.OrdinalIgnoreCase);
        var reason = state.GetValueOrDefault("ordinary_quarantine_reason");
        var quarantined = !string.IsNullOrEmpty(reason) || Flag("quarantined") || Flag("restore_quarantined") ||
            File.Exists(Path.Combine(_paths.Root, "authority.quarantined")) || RestoreQuarantined();
        if (string.IsNullOrEmpty(reason))
            reason = state.GetValueOrDefault("quarantine_reason");
        var frozen = Flag("frozen");
        var status = new AuthorityStatusSnapshot(mode, new AuthorityTerm(epoch), local, leader,
            local.HasValue && local == leader && !quarantined && !frozen,
            quarantined, quarantined ? reason : null, frozen, state.GetValueOrDefault("freeze_reason"), config.Authority.Voters.Count);
        return ValueTask.FromResult(DomainCliResult<AuthorityStatusSnapshot>.Ok(status));
    }

    private bool RestoreQuarantined()
    {
        var path = Path.Combine(_paths.Root, RestoreQuarantineState.QuarantineFileName);
        if (!File.Exists(path))
            return false;
        using var file = File.OpenRead(path);
        using var doc = JsonDocument.Parse(file, new() { AllowDuplicateProperties = false });
        var root = doc.RootElement;
        return root.ValueKind != JsonValueKind.Object ||
            !root.TryGetProperty("quarantined", out var flag) || flag.ValueKind != JsonValueKind.False ||
            (root.TryGetProperty("authorityClaimDisabled", out var claim) && claim.ValueKind != JsonValueKind.False) ||
            (root.TryGetProperty("externalEffectsDisabled", out var effects) && effects.ValueKind != JsonValueKind.False);
    }

    internal ValueTask<DomainCliResult<IReadOnlyList<PeerCliInfo>>> Peers(NoeNodeRole? roleFilter)
    {
        using var db = File.Exists(_paths.MainDatabase) ? Open() : null;
        var (local, incarnation) = ReadIdentity(ReadState(db));
        var peers = new Dictionary<PeerId, PeerCliInfo>();
        if (db is not null && HasTable(db, "peers"))
        {
            using var cmd = db.CreateCommand();
            cmd.CommandText = """
                SELECT peer_id,incarnation,display_name,role,trust_level,last_seen_at_ms,retired_at_ms
                FROM peers ORDER BY retired_at_ms IS NULL DESC,last_seen_at_ms DESC
                """;
            using var r = cmd.ExecuteReader();
            while (r.Read())
            {
                var id = new PeerId(r.GetString(0));
                if (id == local && incarnation is { } inc && inc.Value != r.GetString(1))
                    continue;
                if (!CoreCliValidation.TryParseAnyNodeRole(r.GetString(3), out var role, out _) ||
                    !CoreCliValidation.TryParseTrustTier(r.GetString(4).Replace('_', '-'), out var trust, out _))
                    throw new InvalidDataException();
                peers.TryAdd(id, new(id, r.GetString(2), role, trust, Online: false,
                    Approved: r.IsDBNull(6), Revoked: !r.IsDBNull(6), LastSeenUtc: Time(r, 5)));
            }
        }
        if (local is { } peer)
        {
            var trust = config.Node.Role switch
            {
                NoeNodeRole.Worker => PeerTrustLevel.Worker,
                NoeNodeRole.Sandbox or NoeNodeRole.Builder => PeerTrustLevel.Sandbox,
                _ => PeerTrustLevel.TrustedAdmin,
            };
            peers.TryAdd(peer, new(peer, config.Node.Name, config.Node.Role, trust, Online: false, Approved: true, Revoked: false));
        }
        return ValueTask.FromResult(DomainCliResult<IReadOnlyList<PeerCliInfo>>.Ok(peers.Values
            .Where(p => roleFilter is null || p.Role == roleFilter).ToArray()));
    }
}
