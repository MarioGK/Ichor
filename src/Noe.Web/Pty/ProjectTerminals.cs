using System.Text.RegularExpressions;
using Microsoft.AspNetCore.Http;
using Noe.Contracts.Ui;
using Noe.Primitives;
using Noe.Web.Middleware;
using Noe.Web.Projections.Live;

namespace Noe.Web.Pty;

/// <param name="Names">The terminals that are open.</param>
/// <param name="Server">The server that has the project's files. Null while no server has them yet.</param>
/// <param name="Problem">Why the server cannot be reached.</param>
public sealed record ProjectTerminalList(IReadOnlyList<string> Names, string? Server = null, string? Directory = null, string? Problem = null);

/// <summary>
/// The terminals of projects. They run on the server that has the project's files and stay open until somebody closes them.
/// A closed page or an update of the server's program does not end them.
/// </summary>
public interface IProjectTerminals
{
    Task<ProjectTerminalList> ListAsync(WorkspaceId workspace, ProjectId project, ThreadId thread, CancellationToken ct);

    /// <summary>Shows a terminal, with what it wrote before. It is started when it does not exist and <paramref name="writable"/> is set.</summary>
    /// <exception cref="PtySessionUnavailableException">The server cannot be reached, or the terminal does not exist.</exception>
    Task<IPtySession> OpenAsync(WorkspaceId workspace, ProjectId project, ThreadId thread, string name, bool writable, int cols, int rows, CancellationToken ct);

    /// <summary>Ends a terminal and the programs in it.</summary>
    Task CloseAsync(WorkspaceId workspace, ProjectId project, ThreadId thread, string name, CancellationToken ct);
}

/// <summary>The address of a terminal: its thread and its name. The name says in which tab and place it is shown.</summary>
public static partial class ProjectTerminalId
{
    public const string Sandbox = "server";

    public static string Of(string thread, string name) => $"{thread}.{name}";

    public static bool TryParse(string sandbox, string pty, out string thread, out string name)
    {
        var split = pty.LastIndexOf('.');
        (thread, name) = split > 0 ? (pty[..split], pty[(split + 1)..]) : ("", "");
        return sandbox == Sandbox && PtyIdentifierValidator.IsValidPtyId(pty) && IsName(name);
    }

    public static bool IsName(string name) => Name().IsMatch(name);

    [GeneratedRegex(@"\A[1-9][0-9]{0,3}-[1-9][0-9]{0,3}\z")]
    private static partial Regex Name();
}

/// <summary>An owner may type. A terminal has the rights of the server's account, so other members only watch.</summary>
internal sealed class ProjectTerminalAuthorizer(DefaultPtyAccessAuthorizer standard, SqliteLiveWorkspaceStore store) : IPtyAccessAuthorizer
{
    public async ValueTask<PtyAccessDecision> AuthorizeAsync(PtyAccessRequest request, CancellationToken ct = default)
    {
        var result = await standard.AuthorizeAsync(request, ct);
        if (!result.Allowed) return result;
        using var db = store.OpenRead();
        if (request.HttpContext.IsNoeAnonymousDemo() || !ProjectTerminalId.TryParse(request.SandboxId, request.PtyId, out var thread, out _) ||
            db.Thread(thread, result.WorkspaceId) is null)
            return PtyAccessDecision.Deny(403, "This terminal is not available.");
        var actor = request.HttpContext.GetNoePrincipal();
        var writable = actor is { WorkspaceRole: WorkspaceRole.Owner, SessionId: not null } && actor.UserId == result.UserId && actor.WorkspaceId == result.WorkspaceId;
        return result with { ReadOnly = result.ReadOnly || !writable };
    }
}

/// <summary>Finds the project of a terminal and writes down who opened it.</summary>
internal sealed class ProjectPtySessionBridge(SqliteLiveWorkspaceStore store, IProjectTerminals terminals) : IPtySessionBridge
{
    public async ValueTask<IPtySession> AttachAsync(PtyAttachRequest request, CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(request);
        PtyTerminalLimits.ThrowIfInvalid(request.InitialCols, request.InitialRows);
        ProjectId project;
        if (!ProjectTerminalId.TryParse(request.SandboxId, request.PtyId, out var id, out var name)) throw new UnauthorizedAccessException();
        using (var db = store.OpenRead())
            project = db.Thread(id, request.WorkspaceId)?.Project ?? throw new UnauthorizedAccessException();
        var session = await terminals.OpenAsync(request.WorkspaceId, project, new(id), name, !request.ReadOnly, request.InitialCols, request.InitialRows, ct);
        if (!request.ReadOnly)
            store.Write(db =>
            {
                db.Audit(request.WorkspaceId, request.UserId.Value, request.UserId.Value, "terminal.opened", $"{project.Value}/{name}", store.Now);
                return 0;
            });
        return session;
    }
}
