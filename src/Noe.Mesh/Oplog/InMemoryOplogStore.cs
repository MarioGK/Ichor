using System.Data.Common;
using Microsoft.Data.Sqlite;
using Noe.Abstractions.Queues;
using Noe.Contracts.Mesh;
using Noe.Mesh.Crdt;
using Noe.Primitives;

namespace Noe.Mesh.Oplog;

/// <summary>An isolated in-memory database with the same transaction and gap semantics as noe.db.</summary>
public sealed class InMemoryOplogStore : SqliteOplogStore, IAsyncDisposable
{
    private readonly MemoryWriter _writer;

    public InMemoryOplogStore(PeerIncarnation local, PeerIncarnationTracker incarnations,
        TimeProvider? timeProvider = null, IOplogDeltaReplayer? replayer = null)
        : this(new MemoryWriter(), local, incarnations, timeProvider, replayer) { }

    private InMemoryOplogStore(MemoryWriter writer, PeerIncarnation local, PeerIncarnationTracker incarnations,
        TimeProvider? timeProvider, IOplogDeltaReplayer? replayer)
        : base(writer, local, incarnations, timeProvider, replayer) => _writer = writer;

    public ValueTask DisposeAsync() => _writer.DisposeAsync();

    private sealed class MemoryWriter : ISqliteWriteExecutor, IAsyncDisposable
    {
        private readonly SqliteConnection _connection = new("Data Source=:memory:;Pooling=False");
        private readonly SemaphoreSlim _gate = new(1, 1);

        public async ValueTask<T> ExecuteAsync<T>(Func<IWriteUnit, CancellationToken, ValueTask<T>> operation,
            CancellationToken ct = default)
        {
            await _gate.WaitAsync(ct);
            try
            {
                _connection.Open();
                using var transaction = _connection.BeginTransaction();
                var result = await operation(new Unit(_connection, transaction), ct);
                transaction.Commit();
                return result;
            }
            finally
            {
                _gate.Release();
            }
        }

        public ValueTask DisposeAsync()
        {
            _gate.Dispose();
            return _connection.DisposeAsync();
        }
    }

    private sealed class Unit(DbConnection connection, DbTransaction transaction) : IWriteUnit
    {
        public DbConnection Connection => connection;
        public DbTransaction Transaction => transaction;
        public long PostCommitCommitSeq { get; set; }
        public void RegisterPostCommitTopic(TopicKey topic) { }
    }
}
