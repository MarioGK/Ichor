using Noe.Contracts.Ui;

namespace Noe.Web.Projections;

/// <summary>One line of the host's durable log. Secrets are already removed.</summary>
public sealed record NoeLogEntry(DateTimeOffset Time, string Level, string Category, string Message, string? Exception = null);

/// <summary>Reads the host's durable log. Null when the viewer may not see it.</summary>
public interface INoeLogReader
{
    /// <param name="all">Include lifecycle entries, not only warnings and errors.</param>
    ValueTask<IReadOnlyList<NoeLogEntry>?> ReadAsync(ViewerContext viewer, bool all, int limit, CancellationToken ct);
}
