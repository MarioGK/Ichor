using System.Globalization;
using Microsoft.Data.Sqlite;
using Noe.Data.Internal;
using Noe.Data.Journals;
using Noe.Primitives;

namespace Noe.Data.Backup;

/// <summary>
/// Reads backup source provenance (<c>local_peer_id</c>, <c>peer_incarnation</c>) and committed journal tips
/// (<c>journal_refs</c>) from a SQLite database snapshot.
/// </summary>
internal static class BackupProvenanceReader
{
    /// <summary>Key <c>ModeAStore</c> persists the local peer under in the key/value <c>authority_local_state</c>.</summary>
    public const string LocalPeerIdKey = "local_peer_id";

    /// <summary>
    /// Key <see cref="RestoreService"/> persists a restored node's incarnation under in <c>authority_local_state</c>
    /// (<c>ModeAStore</c> leaves it to restore). It is the only incarnation <c>noe.db</c> holds for the local node.
    /// </summary>
    public const string PeerIncarnationKey = "peer_incarnation";

    /// <summary>Manifest path of a backed-up journal: <c>journals/&lt;threadId&gt;/&lt;generation&gt;.jsonl</c>.</summary>
    public static string JournalRelativePath(ThreadId threadId, JournalGeneration generation) =>
        string.Create(CultureInfo.InvariantCulture, $"journals/{threadId.Value}/{generation.Value}.jsonl");

    /// <summary>Rejects a caller-supplied source identity that is present but empty or malformed (e.g. <c>default</c>).</summary>
    public static void ValidateExplicitSourceIdentity(BackupCreateRequest request)
    {
        if (request.SourcePeerId is { } peerId && !PeerId.TryParse(peerId.Value, out _))
        {
            throw new ArgumentException(
                $"{nameof(BackupCreateRequest.SourcePeerId)} must be a non-empty peer identifier when supplied.",
                nameof(request));
        }

        if (request.SourceIncarnation is { } incarnation && !PeerIncarnationId.TryParse(incarnation.Value, out _))
        {
            throw new ArgumentException(
                $"{nameof(BackupCreateRequest.SourceIncarnation)} must be a 16-hex-character peer incarnation when supplied.",
                nameof(request));
        }
    }

    /// <summary>
    /// Source provenance for the manifest (RDUR-M2): a caller-supplied identifier wins, otherwise the identity persisted in
    /// the barrier-consistent <c>noe.db</c> snapshot (<c>authority_local_state</c> keys <c>local_peer_id</c> and
    /// <c>peer_incarnation</c>). An explicit peer ID that contradicts the persisted one is refused, and an identifier that
    /// is neither persisted nor supplied fails the backup: provenance is never invented.
    /// </summary>
    public static (PeerId PeerId, PeerIncarnationId Incarnation) ResolveSourceIdentity(
        BackupCreateRequest request,
        string stagedMainDbPath)
    {
        var persisted = ReadPersistedSourceIdentity(stagedMainDbPath);

        if (request.SourcePeerId is { } explicitPeer && persisted.PeerId is { } persistedPeer && explicitPeer != persistedPeer)
        {
            throw new BackupVerificationException(
                $"{nameof(BackupCreateRequest.SourcePeerId)} '{explicitPeer.Value}' contradicts the local peer '{persistedPeer.Value}' " +
                $"persisted in '{BackupService.MainDatabaseFileName}' ({persisted.PeerSource}); refusing to record wrong backup provenance.");
        }

        var peerId = request.SourcePeerId ?? persisted.PeerId;
        var incarnation = request.SourceIncarnation ?? persisted.Incarnation;

        var missing = new List<string>(2);
        if (peerId is null)
            missing.Add($"source peer ID ({persisted.PeerSource}; supply {nameof(BackupCreateRequest.SourcePeerId)})");
        if (incarnation is null)
            missing.Add($"source incarnation ({persisted.IncarnationSource}; supply {nameof(BackupCreateRequest.SourceIncarnation)})");

        if (missing.Count > 0)
        {
            throw new BackupVerificationException(
                $"Cannot establish backup provenance from '{BackupService.MainDatabaseFileName}': missing {string.Join(" and ", missing)}. " +
                "Refusing to generate random source identifiers.");
        }

        return (peerId!.Value, incarnation!.Value);
    }

    public static Dictionary<(ThreadId ThreadId, JournalGeneration Generation), JournalReference> ReadJournalReferencesFromDatabase(string dbPath)
    {
        var result = new Dictionary<(ThreadId, JournalGeneration), JournalReference>();
        using var conn = SqliteMaintenanceHelpers.OpenUnpooled(dbPath, SqliteOpenMode.ReadOnly);

        if (!SqliteMaintenanceHelpers.TableExists(conn, "journal_refs"))
            return result;

        // The migrated journal_refs (InitialCreate) holds one row per committed frame, PK (thread_id, generation, seq),
        // with the chain digest in frame_sha256. A pre-migration standalone table (PK (thread_id, generation), column
        // sha256) is refused rather than guessed at.
        var columns = SqliteMaintenanceHelpers.GetTableColumns(conn, "journal_refs");
        if (!columns.Contains("frame_sha256"))
        {
            throw new BackupVerificationException(
                $"'{dbPath}' has a legacy journal_refs table without a frame_sha256 column " +
                $"(columns: {string.Join(", ", columns.Order(StringComparer.Ordinal))}). " +
                $"Open noe.db through NoeDbInitializer (schema v{NoeSchemaMetadata.CurrentSchemaVersion}) before backing it up.");
        }

        using var cmd = conn.CreateCommand();
        cmd.CommandText = """
            SELECT thread_id, generation, seq, byte_end, frame_sha256
            FROM journal_refs
            ORDER BY thread_id, generation, seq DESC;
            """;

        using var reader = cmd.ExecuteReader();
        while (reader.Read())
        {
            // A malformed row is refused, never skipped (R-REDATA L2): skipping the newest row of a journal would make an
            // older seq look like its committed tip, so the backup (or its verification) would silently fall back to it.
            if (reader.IsDBNull(0) || reader.IsDBNull(1) || reader.IsDBNull(2) || reader.IsDBNull(3) || reader.IsDBNull(4))
                throw MalformedJournalRef(dbPath, "a NULL column");

            var rawThreadId = reader.GetValue(0) as string;
            var rawGen = reader.GetInt64(1);
            var seq = reader.GetInt64(2);
            var byteEnd = reader.GetInt64(3);
            var rawSha = reader.GetValue(4) as string;

            if (!ThreadId.TryParse(rawThreadId, out var threadId))
                throw MalformedJournalRef(dbPath, $"invalid thread_id '{rawThreadId}'");
            if (rawGen <= 0)
                throw MalformedJournalRef(dbPath, $"invalid generation {rawGen} for thread '{rawThreadId}'");
            if (byteEnd < 0)
                throw MalformedJournalRef(dbPath, $"negative byte_end {byteEnd} for '{rawThreadId}/{rawGen}' seq {seq}");
            if (!Sha256Digest.TryParse(rawSha, out var sha))
                throw MalformedJournalRef(dbPath, $"invalid frame_sha256 for '{rawThreadId}/{rawGen}' seq {seq}");

            var gen = new JournalGeneration(rawGen);
            var key = (threadId, gen);
            // Rows are ordered by seq DESC, so first row per (threadId, gen) is the tip.
            result.TryAdd(key, new JournalReference(threadId, gen, seq, byteEnd, sha));
        }

        return result;
    }

    private static BackupVerificationException MalformedJournalRef(string dbPath, string problem) =>
        new($"'{dbPath}' has a malformed journal_refs row ({problem}); refusing to derive a journal tip from it.");

    private readonly record struct PersistedSourceIdentity(
        PeerId? PeerId,
        PeerIncarnationId? Incarnation,
        string PeerSource,
        string IncarnationSource);

    private static PersistedSourceIdentity ReadPersistedSourceIdentity(string dbPath)
    {
        using var conn = SqliteMaintenanceHelpers.OpenUnpooled(dbPath, SqliteOpenMode.ReadOnly);

        if (!SqliteMaintenanceHelpers.TableExists(conn, "authority_local_state"))
        {
            const string absent = "noe.db has no authority_local_state table";
            return new PersistedSourceIdentity(null, null, absent, absent);
        }

        var columns = SqliteMaintenanceHelpers.GetTableColumns(conn, "authority_local_state");
        (string? Raw, string Where) peer;
        (string? Raw, string Where) incarnation;
        if (columns.Contains("key") && columns.Contains("value"))
        {
            // ModeAAuthoritySchemaSql / schema v2 key/value layout.
            peer = (ReadAuthorityStateKey(conn, LocalPeerIdKey), $"authority_local_state key '{LocalPeerIdKey}'");
            incarnation = (ReadAuthorityStateKey(conn, PeerIncarnationKey), $"authority_local_state key '{PeerIncarnationKey}'");
        }
        else
        {
            // Legacy single-row column layout that RestoreService also quarantines (peer_id / peer_incarnation columns).
            peer = ReadAuthorityStateColumn(conn, columns, LocalPeerIdKey, "peer_id");
            incarnation = ReadAuthorityStateColumn(conn, columns, PeerIncarnationKey, "incarnation");
        }

        PeerId? peerId = PeerId.TryParse(peer.Raw, out var parsedPeer) ? parsedPeer : null;
        PeerIncarnationId? incarnationId = PeerIncarnationId.TryParse(incarnation.Raw, out var parsedIncarnation) ? parsedIncarnation : null;
        return new PersistedSourceIdentity(
            peerId,
            incarnationId,
            Describe(peer.Raw, peer.Where),
            Describe(incarnation.Raw, incarnation.Where));

        static string Describe(string? raw, string where) =>
            raw is null ? $"{where} is missing" : $"{where} holds '{raw}'";
    }

    private static string? ReadAuthorityStateKey(SqliteConnection conn, string key)
    {
        using var cmd = conn.CreateCommand();
        cmd.CommandText = "SELECT value FROM authority_local_state WHERE key = $key LIMIT 1;";
        cmd.Parameters.AddWithValue("$key", key);
        return cmd.ExecuteScalar() is { } value and not DBNull
            ? Convert.ToString(value, CultureInfo.InvariantCulture)
            : null;
    }

    private static (string? Raw, string Where) ReadAuthorityStateColumn(
        SqliteConnection conn,
        HashSet<string> columns,
        string preferredColumn,
        string legacyColumn)
    {
        var column = columns.Contains(preferredColumn) ? preferredColumn : columns.Contains(legacyColumn) ? legacyColumn : null;
        if (column is null)
            return (null, $"authority_local_state column '{preferredColumn}'/'{legacyColumn}'");

        var where = $"authority_local_state column '{column}'";
        using var cmd = conn.CreateCommand();
        cmd.CommandText = $"SELECT \"{column}\" FROM authority_local_state LIMIT 2;";
        using var reader = cmd.ExecuteReader();
        if (!reader.Read())
            return (null, where);

        string? raw = reader.IsDBNull(0) ? null : Convert.ToString(reader.GetValue(0), CultureInfo.InvariantCulture);
        // More than one row is ambiguous: no single local identity can be read from it.
        return reader.Read() ? (null, where + " (ambiguous: more than one row)") : (raw, where);
    }
}
