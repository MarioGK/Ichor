using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Noe.Host.Agents.Servers;

/// <summary>
/// Runs project file tools on a server that holds a copy of the checkout. The coordinator keeps the original: it checks the
/// run's write authority again and stores the new content itself. Unfinished edits are therefore part of the next
/// snapshot, and the next step can run on any other server.
/// </summary>
internal sealed class ServerFileTools(ServerPool pool) : IProjectFileRunner
{
    private const int MaxAttempts = 6;

    public async Task<NoeToolResult> RunAsync(NoeToolAuthority authority, string name, JsonElement arguments, string path, CancellationToken ct)
    {
        if (authority.Workspace is not { } workspace)
            return new("Project files are unavailable for this run.", true);
        var root = Path.TrimEndingDirectorySeparator(Path.GetFullPath(authority.Root));
        var writes = ServerProtocol.Writes(name);
        // Refuse before any content is sent or changed.
        if (writes) await NoeAgentTools.AuthorizeWriteAsync(authority, path, ct);
        else NoeAgentTools.Resolve(authority, path, mustExist: false);

        var input = JsonNode.Parse(arguments.GetRawText())!.AsObject();
        // The model may use the full path it was told about. That path only exists here.
        input["path"] = Path.IsPathRooted(path) ? Path.GetRelativePath(root, Path.GetFullPath(path)).Replace('\\', '/') : path;
        var json = input.ToJsonString();
        var tree = ServerProtocol.Hash(Encoding.UTF8.GetBytes($"{workspace.Value}\n{root}"));
        string? lost = null;
        for (var attempt = 1; ; attempt++)
        {
            var snapshot = await ProjectSnapshot.CaptureAsync(root, ct);
            var call = new FileCall(tree, snapshot.Id, name, json, authority.AllowWrites, authority.WriteScope);
            FileCallResult? result = null;
            ReadOnlyMemory<byte> written = default;
            using (var lease = await pool.AcquireAsync(workspace, authority.Thread, CallWeight.Light, null, lost, ct))
            {
                try
                {
                    await foreach (var frame in lease.RunAsync(ServerProtocol.File, call, snapshot.ReadAsync, ct))
                        if (frame.Type == ServerProtocol.Done) (result, written) = (frame.Read<FileCallResult>(), frame.Payload);
                }
                catch (ServerLostException) when (attempt < MaxAttempts) { lost = lease.Server.Id; }
                catch (ServerLostException gone)
                {
                    throw new NoeModelException(NoeModelErrorKind.Transient, "The servers running this work kept disconnecting.", inner: gone) { Cause = NoeFailureCause.ServerLost, Server = lease.Server.Name };
                }
            }
            if (result is null || snapshot.Outdated && attempt < MaxAttempts) continue;
            if (!result.Wrote || !writes) return new(result.Content, result.IsError);

            // The server only proposes a change. Every rule is checked again on the original before it is stored.
            var full = await NoeAgentTools.AuthorizeWriteAsync(authority, path, ct);
            if (name != "write_file" && !ProjectSnapshot.Matches(full, result.ReplacedId))
            {
                if (attempt >= MaxAttempts) return new("Another worker keeps changing this file. Read it again first.", true);
                continue;
            }
            if (name == "delete_file")
            {
                NoeAgentTools.Delete(authority, full);
                return new(result.Content, false);
            }
            Directory.CreateDirectory(Path.GetDirectoryName(full)!);
            NoeAgentTools.Resolve(authority, full, mustExist: false);
            await NoeAgentTools.SaveAsync(authority, full, new UTF8Encoding(false, true).GetString(written.Span), ct);
            ProjectSnapshot.Remember(root, NoeAgentTools.Relative(authority, full));
            return new(result.Content, false);
        }
    }
}
