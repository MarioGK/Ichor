using System.Collections.Immutable;
using System.Security.Cryptography;
using System.Text.Json;
using Noe.Abstractions.Queues;
using Noe.Contracts.Mesh;
using Noe.Primitives;
using Noe.Primitives.Serialization;

namespace Noe.Mesh.Oplog;

public sealed class OplogEquivocationException(OplogDot dot)
    : InvalidOperationException($"Different oplog payload at {dot.Origin.PeerId}/{dot.Origin.Incarnation}/{dot.Seq}.")
{
    public OplogDot Dot { get; } = dot;
}

internal static class OplogRows
{
    // Sorting canonical JSON keys can move the polymorphic discriminator away from the first position.
    private static readonly JsonSerializerOptions ReadOptions = new(NoeJsonConventions.Options)
    {
        AllowOutOfOrderMetadataProperties = true
    };

    internal enum Outcome { Duplicate, Inserted, Quarantined }

    internal static Outcome Put(IWriteUnit unit, OplogEntry entry, long applied, long now)
    {
        var (origin, seq) = entry.Dot;
        string peer = origin.PeerId.Value;
        string inc = origin.Incarnation.Value;
        string json = NoeJsonConventions.Canonicalize(JsonSerializer.Serialize(entry.Mutation, NoeJsonConventions.Options));
        var digest = Sha256Digest.Compute(json);
        // Also bind the immutable envelope. Retargeting a mutation or changing its clock is equivocation.
        byte[] fingerprint = SHA256.HashData(JsonSerializer.SerializeToUtf8Bytes(
            new { entry.Hlc, entry.EntityType, entry.EntityId, entry.Ownership, digest }, NoeJsonConventions.Options));
        using var check = unit.Command("""
            SELECT digest FROM oplog_receipts WHERE origin_peer_id = $peer AND incarnation = $inc AND seq = $seq
            """, ("$peer", peer), ("$inc", inc), ("$seq", seq));
        bool future = entry.Hlc.PhysicalMs - now > HybridLogicalClock.DefaultMaxSkew.TotalMilliseconds;
        if (check.ExecuteScalar() is byte[] previous)
        {
            if (!fingerprint.AsSpan().SequenceEqual(previous))
                throw new OplogEquivocationException(entry.Dot);
            if (seq <= applied)
                return Outcome.Duplicate;
            if (future)
                return Outcome.Quarantined;
            // A held entry may be retried once its clock has come into range.
            int released = unit.Execute("""
                UPDATE oplog SET quarantined = 0
                WHERE origin_peer_id = $peer AND incarnation = $inc AND seq = $seq AND quarantined = 1
                """, ("$peer", peer), ("$inc", inc), ("$seq", seq));
            return released == 1 ? Outcome.Inserted : Outcome.Duplicate;
        }
        // A snapshot can cover a dot whose payload was never sent to this replica.
        if (seq <= applied)
            return Outcome.Duplicate;

        unit.Execute("""
            INSERT INTO oplog_receipts(origin_peer_id, incarnation, seq, digest) VALUES ($peer, $inc, $seq, $digest)
            """, ("$peer", peer), ("$inc", inc), ("$seq", seq), ("$digest", fingerprint));
        using var document = JsonDocument.Parse(json);
        unit.Execute("""
            INSERT INTO oplog(origin_peer_id, incarnation, seq, hlc, hlc_physical_ms, entity_type, entity_id,
                op_kind, consistency_class, mutation_json, mutation_digest, owner_thread_id, owner_peer_id,
                owner_epoch, quarantined, received_at_ms)
            VALUES ($peer, $inc, $seq, $hlc, $ms, $type, $id, $kind, $class, $json, $digest, $thread, $owner,
                $epoch, $held, $now)
            """, ("$peer", peer), ("$inc", inc), ("$seq", seq), ("$hlc", entry.Hlc.ToString()),
            ("$ms", entry.Hlc.PhysicalMs), ("$type", entry.EntityType), ("$id", entry.EntityId),
            ("$kind", document.RootElement.GetProperty("opKind").GetString()), ("$class", Class(entry.Mutation.Consistency)),
            ("$json", json), ("$digest", digest.Value), ("$thread", entry.Ownership?.ThreadId.Value),
            ("$owner", entry.Ownership?.OwnerPeerId.Value), ("$epoch", entry.Ownership?.OwnerEpoch.Value),
            ("$held", future), ("$now", now));
        return future ? Outcome.Quarantined : Outcome.Inserted;
    }

    private static string Class(ConsistencyClass consistency) => consistency switch
    {
        ConsistencyClass.Lww => "R-LWW",
        ConsistencyClass.CausalSet => "R-SET",
        ConsistencyClass.VersionCas => "R-CAS",
        ConsistencyClass.ImmutableAppend => "R-APPEND",
        ConsistencyClass.AuthoritativeSerialized => "AUTH",
        _ => throw new ArgumentException("Only replicated mutations belong in the oplog.", nameof(consistency))
    };

    internal static ImmutableArray<OplogEntry> ReadRange(IWriteUnit unit, PeerCursor after, long through,
        int limit = int.MaxValue)
    {
        if (through <= after.ContiguousSeq)
            return [];
        using var command = unit.Command("""
            SELECT seq, hlc, entity_type, entity_id, mutation_json, mutation_digest, owner_thread_id, owner_peer_id, owner_epoch
            FROM oplog WHERE origin_peer_id = $peer AND incarnation = $inc AND seq > $after AND seq <= $through
                AND quarantined = 0 ORDER BY seq LIMIT $limit
            """, ("$peer", after.Origin.PeerId.Value), ("$inc", after.Origin.Incarnation.Value),
            ("$after", after.ContiguousSeq), ("$through", through), ("$limit", limit));
        using var reader = command.ExecuteReader();
        var entries = ImmutableArray.CreateBuilder<OplogEntry>();
        while (reader.Read())
        {
            var dot = new OplogDot(after.Origin, reader.GetInt64(0));
            if (dot.Seq - 1 != after.ContiguousSeq + entries.Count)
                throw new InvalidDataException("Missing oplog entry inside an applied prefix.");
            string json = reader.GetString(4);
            if (Sha256Digest.Compute(json).Value != reader.GetString(5))
                throw new InvalidDataException("Corrupt oplog mutation.");
            var mutation = JsonSerializer.Deserialize<OplogMutation>(json, ReadOptions)
                ?? throw new InvalidDataException("Empty oplog mutation.");
            ThreadOwnership? owner = reader.IsDBNull(6) ? null :
                new(new(reader.GetString(6)), new(reader.GetString(7)), new(reader.GetInt64(8)));
            entries.Add(new(dot, HlcTimestamp.Parse(reader.GetString(1)), reader.GetString(2), reader.GetString(3),
                mutation, owner));
        }
        if (entries.Count != Math.Min(limit, through - after.ContiguousSeq))
            throw new InvalidDataException("Truncated oplog prefix.");
        return entries.ToImmutable();
    }
}
