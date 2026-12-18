using System.Data.Common;
using Noe.Primitives;

namespace Noe.Abstractions.Queues;

public interface IWriteUnit
{
    DbConnection Connection { get; }
    DbTransaction Transaction { get; }
    long PostCommitCommitSeq { get; set; }
    void RegisterPostCommitTopic(TopicKey topic);
}

public interface IStreamWriteUnit
{
    DbConnection Connection { get; }
    DbTransaction Transaction { get; }
    long PostCommitCommitSeq { get; set; }
    void RegisterPostCommitTopic(TopicKey topic);
}

public interface ISqliteWriteExecutor
{
    ValueTask<T> ExecuteAsync<T>(Func<IWriteUnit, CancellationToken, ValueTask<T>> operation, CancellationToken ct = default);
}

public interface IStreamWriteExecutor
{
    ValueTask<T> ExecuteAsync<T>(Func<IStreamWriteUnit, CancellationToken, ValueTask<T>> operation, CancellationToken ct = default);
}
