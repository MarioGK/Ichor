using Noe.Contracts.Ui;
using Noe.Primitives;

namespace Noe.Web.Projections.Live;

/// <summary>The servers that run this workspace's work, and which of them runs a thread right now.</summary>
public interface IThreadServers
{
    /// <summary>The server of the current step, or of the last one. <see langword="null"/> before the first step.</summary>
    string? ServerOf(ThreadId thread);

    /// <summary>The Fleet node that runs the thread's turn. <see langword="null"/> while the turn waits for a server.</summary>
    string? NodeOf(ThreadId thread);

    /// <summary>The connected servers with their load and the threads that have a step running this instant.</summary>
    IReadOnlyList<FleetNodeUtilizationDto> Connected(WorkspaceId workspace);

    /// <summary>Why no further servers can be started automatically. <see langword="null"/> when they can.</summary>
    string? Notice { get; }

    /// <summary>The Fleet node of a paired server.</summary>
    static string PairedNode(string serverId) => "reporter-" + serverId;
}
