using System.Globalization;
using System.Text.RegularExpressions;
using XenoAtom.CommandLine;
using Command = XenoAtom.CommandLine.Command;

namespace Noe.Host.Cli.Domain;

public static partial class DomainCliCommandGroup
{
    [GeneratedRegex("^[0-9a-fA-F]{64}$", RegexOptions.CultureInvariant)]
    private static partial Regex Sha256HexRegex();

    // -----------------------------------------------------------------------
    // 2. secret (SECURITY: NEVER accept --value argv flag; never echo values!)
    // -----------------------------------------------------------------------
    private static Command CreateSecretCommand(DomainCliContext context)
    {
        var group = Group("secret", "Manage encrypted vault secrets (metadata only; values read from stdin).");
        group.Add(CreateSecretListCommand(context));
        group.Add(CreateSecretSetCommand(context));
        group.Add(CreateSecretDeleteCommand(context));
        group.Add(CreateSecretRotateCommand(context));
        group.Add(CreateSecretGrantsCommand(context));
        group.Add(CreateSecretRevokeGrantCommand(context));
        return group;
    }

    private static Command CreateSecretListCommand(DomainCliContext context)
    {
        string? scope = null;
        var json = false;
        var cmd = Leaf("list", "List secret metadata (names and versions only — never values).");
        cmd.Add("data-dir=", "Node data {DIR}.", v => context = context.ForDirectory(v));
        cmd.Add("scope=", "Filter by scope (e.g., global, project:<id>, provider, mcp, webhook).", v => scope = v);
        cmd.Add("json", "Emit JSON output.", v => json = v is not null);
        cmd.Add(async (runCtx, _) =>
        {
            var ct = context.CancellationToken;
            var result = await context.Backends.Secrets.ListAsync(scope?.Trim(), ct).ConfigureAwait(false);
            if (!result.IsSuccess)
                return WriteFailure(context, runCtx, result, json);

            if (json)
                return WriteJson(context, runCtx, result.Value, DomainCliJsonContext.Default.IReadOnlyListSecretMetadataView);

            var output = context.ResolveOut(runCtx);
            foreach (var s in result.Value)
                output.WriteLine($"{s.Name}\tscope={s.Scope}\tversion={s.Version}\tkey={s.KeyId}\tupdated={s.UpdatedAtUtc:O}");

            return DomainCliExitCodes.Success;
        });
        return cmd;
    }

    private static Command CreateSecretSetCommand(DomainCliContext context)
    {
        string? name = null;
        var scope = "global";
        var json = false;
        // SECURITY: intentionally NO --value option so secrets never enter argv / shell history / ps.
        var cmd = Leaf("set", "Store an encrypted secret read exclusively from stdin (--value-stdin). Never pass values as arguments.");
        cmd.Add("<name>", "Secret name.", v => name = v);
        cmd.Add("scope=", "Secret scope (default: global).", v => scope = v);
        cmd.Add("value-stdin", "Read secret value from stdin (default source; never echoed).", v => { });
        cmd.Add("json", "Emit JSON output.", v => json = v is not null);
        cmd.Add(async (runCtx, _) =>
        {
            var ct = context.CancellationToken;
            if (string.IsNullOrWhiteSpace(name))
                return WriteError(context, runCtx, "secret.name_required", "Argument <name> is required.", DomainCliExitCodes.InvalidArguments, json);

            var effectiveScope = string.IsNullOrWhiteSpace(scope) ? "global" : scope.Trim();
            byte[]? secretBytes = null;
            try
            {
                secretBytes = await ReadSecretUtf8FromReaderAsync(context.In, ct).ConfigureAwait(false);
                if (secretBytes.Length == 0)
                {
                    return WriteError(
                        context,
                        runCtx,
                        "secret.empty_value",
                        "Secret value from stdin cannot be empty.",
                        DomainCliExitCodes.InvalidArguments,
                        json);
                }

                var result = await context.Backends.Secrets.SetAsync(
                    name.Trim(),
                    effectiveScope,
                    secretBytes,
                    ct).ConfigureAwait(false);

                if (!result.IsSuccess)
                    return WriteFailure(context, runCtx, result, json);

                if (json)
                    return WriteJson(context, runCtx, result.Value, DomainCliJsonContext.Default.SecretWriteConfirmation);

                var meta = result.Value;
                context.ResolveOut(runCtx).WriteLine($"Stored secret '{meta.Name}' (scope={meta.Scope}, version={meta.Version}, key={meta.KeyId}).");
                return DomainCliExitCodes.Success;
            }
            catch (InvalidOperationException ex)
            {
                return WriteError(context, runCtx, "secret.input_invalid", ex.Message, DomainCliExitCodes.InvalidArguments, json);
            }
            finally
            {
                ZeroBytes(secretBytes);
            }
        });
        return cmd;
    }

    private static Command CreateSecretDeleteCommand(DomainCliContext context)
    {
        string? name = null;
        string? scope = null;
        var confirm = false;
        var json = false;
        var cmd = Leaf("delete", "Delete a secret from the vault (requires --confirm).");
        cmd.Add("<name>", "Secret name.", v => name = v);
        cmd.Add("scope=", "Optional scope.", v => scope = v);
        cmd.Add("confirm", "Confirm permanent deletion (required).", v => confirm = v is not null);
        cmd.Add("json", "Emit JSON output.", v => json = v is not null);
        cmd.Add(async (runCtx, _) =>
        {
            var ct = context.CancellationToken;
            if (string.IsNullOrWhiteSpace(name))
                return WriteError(context, runCtx, "secret.name_required", "Argument <name> is required.", DomainCliExitCodes.InvalidArguments, json);

            if (!confirm)
                return WriteError(context, runCtx, "secret.confirm_required", "Option --confirm is required to delete a secret.", DomainCliExitCodes.InvalidArguments, json);

            var result = await context.Backends.Secrets.DeleteAsync(name.Trim(), scope?.Trim(), ct).ConfigureAwait(false);
            if (!result.IsSuccess)
                return WriteFailure(context, runCtx, result, json);

            if (json)
                return WriteJson(context, runCtx, result.Value, DomainCliJsonContext.Default.SecretDeleteResult);

            context.ResolveOut(runCtx).WriteLine($"Deleted secret '{result.Value.Name}' (scope={result.Value.Scope}).");
            return DomainCliExitCodes.Success;
        });
        return cmd;
    }

    private static Command CreateSecretRotateCommand(DomainCliContext context)
    {
        var overlapHours = 72;
        string? overlapRaw = null;
        var json = false;
        var cmd = Leaf("rotate", "Rotate the vault encryption key generation with overlap window.");
        cmd.Add("overlap-hours=", "Previous generation decrypt-only overlap in hours (default 72).", v => overlapRaw = v);
        cmd.Add("json", "Emit JSON output.", v => json = v is not null);
        cmd.Add(async (runCtx, _) =>
        {
            var ct = context.CancellationToken;
            if (overlapRaw is not null && !int.TryParse(overlapRaw, NumberStyles.Integer, CultureInfo.InvariantCulture, out overlapHours))
                return WriteError(context, runCtx, "secret.invalid_overlap", $"Invalid --overlap-hours value '{overlapRaw}'.", DomainCliExitCodes.InvalidArguments, json);

            if (overlapHours <= 0)
                return WriteError(context, runCtx, "secret.invalid_overlap", "--overlap-hours must be greater than 0.", DomainCliExitCodes.InvalidArguments, json);

            var result = await context.Backends.Secrets.RotateAsync(overlapHours, ct).ConfigureAwait(false);
            if (!result.IsSuccess)
                return WriteFailure(context, runCtx, result, json);

            if (json)
                return WriteJson(context, runCtx, result.Value, DomainCliJsonContext.Default.SecretRotateResult);

            context.ResolveOut(runCtx).WriteLine(result.Value.Message);
            return DomainCliExitCodes.Success;
        });
        return cmd;
    }

    private static Command CreateSecretGrantsCommand(DomainCliContext context)
    {
        string? sandbox = null;
        var json = false;
        var cmd = Leaf("grants", "List active scoped secret grants.");
        cmd.Add("sandbox=", "Filter by sandbox id.", v => sandbox = v);
        cmd.Add("json", "Emit JSON output.", v => json = v is not null);
        cmd.Add(async (runCtx, _) =>
        {
            var ct = context.CancellationToken;
            var result = await context.Backends.Secrets.ListGrantsAsync(sandbox?.Trim(), ct).ConfigureAwait(false);
            if (!result.IsSuccess)
                return WriteFailure(context, runCtx, result, json);

            if (json)
                return WriteJson(context, runCtx, result.Value, DomainCliJsonContext.Default.IReadOnlyListSecretGrantView);

            var output = context.ResolveOut(runCtx);
            foreach (var g in result.Value)
                output.WriteLine($"{g.GrantId}\tsandbox={g.SandboxId}\tsecret={g.SecretName}\tscope={g.Scope}\trevoked={g.Revoked}");

            return DomainCliExitCodes.Success;
        });
        return cmd;
    }

    private static Command CreateSecretRevokeGrantCommand(DomainCliContext context)
    {
        string? grantId = null;
        var json = false;
        var cmd = Leaf("revoke-grant", "Revoke a secret grant or all grants for a peer.");
        cmd.Add("<grantId>", "Grant id (or peer id).", v => grantId = v);
        cmd.Add("json", "Emit JSON output.", v => json = v is not null);
        cmd.Add(async (runCtx, _) =>
        {
            var ct = context.CancellationToken;
            if (string.IsNullOrWhiteSpace(grantId))
                return WriteError(context, runCtx, "secret.grant_required", "Argument <grantId> is required.", DomainCliExitCodes.InvalidArguments, json);

            var result = await context.Backends.Secrets.RevokeGrantAsync(grantId.Trim(), ct).ConfigureAwait(false);
            if (!result.IsSuccess)
                return WriteFailure(context, runCtx, result, json);

            if (json)
                return WriteJson(context, runCtx, result.Value, DomainCliJsonContext.Default.SecretGrantRevokeResult);

            context.ResolveOut(runCtx).WriteLine(result.Value.Message);
            return DomainCliExitCodes.Success;
        });
        return cmd;
    }

    // -----------------------------------------------------------------------
    // 3. mcp
    // -----------------------------------------------------------------------
    private static Command CreateMcpCommand(DomainCliContext context)
    {
        var group = Group("mcp", "Manage mesh-synced MCP servers and inspect harness compatibility.");
        group.Add(CreateMcpListCommand(context));
        group.Add(CreateMcpAddCommand(context));
        group.Add(CreateMcpRemoveCommand(context));
        group.Add(CreateMcpMatrixCommand(context));
        return group;
    }

    private static Command CreateMcpListCommand(DomainCliContext context)
    {
        string? scope = null;
        var json = false;
        var cmd = Leaf("list", "List registered MCP servers.");
        cmd.Add("data-dir=", "Node data {DIR}.", v => context = context.ForDirectory(v));
        cmd.Add("scope=", "Filter by scope (global|project:<id>).", v => scope = v);
        cmd.Add("json", "Emit JSON output.", v => json = v is not null);
        cmd.Add(async (runCtx, _) =>
        {
            var ct = context.CancellationToken;
            var result = await context.Backends.Mcp.ListAsync(scope?.Trim(), ct).ConfigureAwait(false);
            if (!result.IsSuccess)
                return WriteFailure(context, runCtx, result, json);

            if (json)
                return WriteJson(context, runCtx, result.Value, DomainCliJsonContext.Default.IReadOnlyListMcpServerView);

            var output = context.ResolveOut(runCtx);
            foreach (var s in result.Value)
                output.WriteLine($"{s.Name}\ttransport={s.Transport}\tscope={s.Scope}\ttarget={s.Target}");

            return DomainCliExitCodes.Success;
        });
        return cmd;
    }

    private static Command CreateMcpAddCommand(DomainCliContext context)
    {
        string? name = null;
        string? transport = null;
        string? target = null;
        var scope = "global";
        var json = false;
        var cmd = Leaf("add", "Register an MCP server.");
        cmd.Add("data-dir=", "Node data {DIR}.", v => context = context.ForDirectory(v));
        cmd.Add("name=", "Server name (required).", v => name = v);
        cmd.Add("transport=", "Transport: stdio|http|sse (required).", v => transport = v);
        cmd.Add("target=", "Command or URL target (required).", v => target = v);
        cmd.Add("scope=", "Scope (default: global).", v => scope = v);
        cmd.Add("json", "Emit JSON output.", v => json = v is not null);
        cmd.Add(async (runCtx, _) =>
        {
            var ct = context.CancellationToken;
            if (string.IsNullOrWhiteSpace(name))
                return WriteError(context, runCtx, "mcp.name_required", "Option --name is required.", DomainCliExitCodes.InvalidArguments, json);
            if (string.IsNullOrWhiteSpace(transport))
                return WriteError(context, runCtx, "mcp.transport_required", "Option --transport is required (stdio|http|sse).", DomainCliExitCodes.InvalidArguments, json);
            if (string.IsNullOrWhiteSpace(target))
                return WriteError(context, runCtx, "mcp.target_required", "Option --target is required.", DomainCliExitCodes.InvalidArguments, json);

            var normalizedTransport = transport.Trim().ToLowerInvariant();
            if (normalizedTransport is not ("stdio" or "http" or "sse"))
                return WriteError(context, runCtx, "mcp.invalid_transport", $"Invalid transport '{transport}'. Expected stdio, http, or sse.", DomainCliExitCodes.InvalidArguments, json);

            var result = await context.Backends.Mcp.AddAsync(
                new McpAddRequest(name.Trim(), normalizedTransport, target.Trim(), string.IsNullOrWhiteSpace(scope) ? "global" : scope.Trim()),
                ct).ConfigureAwait(false);
            if (!result.IsSuccess)
                return WriteFailure(context, runCtx, result, json);

            if (json)
                return WriteJson(context, runCtx, result.Value, DomainCliJsonContext.Default.McpServerView);

            context.ResolveOut(runCtx).WriteLine($"Registered MCP server '{result.Value.Name}' ({result.Value.Transport}) -> {result.Value.Target}");
            return DomainCliExitCodes.Success;
        });
        return cmd;
    }

    private static Command CreateMcpRemoveCommand(DomainCliContext context)
    {
        string? name = null;
        var json = false;
        var cmd = Leaf("remove", "Remove a registered MCP server.");
        cmd.Add("data-dir=", "Node data {DIR}.", v => context = context.ForDirectory(v));
        cmd.Add("<name>", "Server name.", v => name = v);
        cmd.Add("json", "Emit JSON output.", v => json = v is not null);
        cmd.Add(async (runCtx, _) =>
        {
            var ct = context.CancellationToken;
            if (string.IsNullOrWhiteSpace(name))
                return WriteError(context, runCtx, "mcp.name_required", "Argument <name> is required.", DomainCliExitCodes.InvalidArguments, json);

            var result = await context.Backends.Mcp.RemoveAsync(name.Trim(), ct).ConfigureAwait(false);
            if (!result.IsSuccess)
                return WriteFailure(context, runCtx, result, json);

            if (json)
                return WriteJson(context, runCtx, result.Value, DomainCliJsonContext.Default.McpRemoveResult);

            context.ResolveOut(runCtx).WriteLine($"Removed MCP server '{result.Value.Name}'.");
            return DomainCliExitCodes.Success;
        });
        return cmd;
    }

    private static Command CreateMcpMatrixCommand(DomainCliContext context)
    {
        var json = false;
        var cmd = Leaf("matrix", "Display the 7-harness MCP compatibility matrix.");
        cmd.Add("json", "Emit JSON output.", v => json = v is not null);
        cmd.Add(async (runCtx, _) =>
        {
            var ct = context.CancellationToken;
            var result = await context.Backends.Mcp.GetMatrixAsync(ct).ConfigureAwait(false);
            if (!result.IsSuccess)
                return WriteFailure(context, runCtx, result, json);

            if (json)
                return WriteJson(context, runCtx, result.Value, DomainCliJsonContext.Default.IReadOnlyListMcpHarnessCompatibilityView);

            var output = context.ResolveOut(runCtx);
            foreach (var row in result.Value)
                output.WriteLine($"{row.Harness}\tstdio={row.StdioStatus}\thttp={row.HttpStatus}\tsse={row.SseStatus}\toauth={row.SupportsOAuth}\tinject={row.InjectionMechanism}");

            return DomainCliExitCodes.Success;
        });
        return cmd;
    }

    // -----------------------------------------------------------------------
    // 4. skill
    // -----------------------------------------------------------------------
    private static Command CreateSkillCommand(DomainCliContext context)
    {
        var group = Group("skill", "Manage hash-locked skills and owner shadowing approvals.");
        group.Add(CreateSkillListCommand(context));
        group.Add(CreateSkillInstallCommand(context, "install"));
        group.Add(CreateSkillInstallCommand(context, "add"));
        group.Add(CreateSkillApproveCommand(context));
        group.Add(CreateSkillRevokeCommand(context, "revoke"));
        group.Add(CreateSkillRevokeCommand(context, "remove"));
        group.Add(CreateSkillVerifyCommand(context));
        return group;
    }

    private static Command CreateSkillListCommand(DomainCliContext context)
    {
        string? origin = null;
        var json = false;
        var cmd = Leaf("list", "List registered skills.");
        cmd.Add("data-dir=", "Node data {DIR}.", v => context = context.ForDirectory(v));
        cmd.Add("origin=", "Filter by origin (builtin|global|project|repository).", v => origin = v);
        cmd.Add("json", "Emit JSON output.", v => json = v is not null);
        cmd.Add(async (runCtx, _) =>
        {
            var ct = context.CancellationToken;
            var result = await context.Backends.Skills.ListAsync(origin?.Trim(), ct).ConfigureAwait(false);
            if (!result.IsSuccess)
                return WriteFailure(context, runCtx, result, json);

            if (json)
                return WriteJson(context, runCtx, result.Value, DomainCliJsonContext.Default.IReadOnlyListSkillView);

            var output = context.ResolveOut(runCtx);
            foreach (var s in result.Value)
                output.WriteLine($"{s.SkillId}\t{s.Name}\torigin={s.Origin}\tstatus={s.Status}\tsha256={s.Digest}");

            return DomainCliExitCodes.Success;
        });
        return cmd;
    }

    private static Command CreateSkillInstallCommand(DomainCliContext context, string verb)
    {
        string? source = null;
        var approveShadowing = false;
        var json = false;
        var cmd = Leaf(verb, "Register a local skill bundle containing SKILL.md.");
        cmd.Add("data-dir=", "Node data {DIR}.", v => context = context.ForDirectory(v));
        cmd.Add("<source>", "Path to a skill directory or SKILL.md.", v => source = v);
        cmd.Add("approve-shadowing", "Explicitly approve privileged/built-in shadowing (owner gate).", v => approveShadowing = v is not null);
        cmd.Add("json", "Emit JSON output.", v => json = v is not null);
        cmd.Add(async (runCtx, _) =>
        {
            var ct = context.CancellationToken;
            if (string.IsNullOrWhiteSpace(source))
                return WriteError(context, runCtx, "skill.source_required", "Argument <source> is required.", DomainCliExitCodes.InvalidArguments, json);

            var result = await context.Backends.Skills.InstallAsync(new SkillInstallRequest(source.Trim(), approveShadowing), ct).ConfigureAwait(false);
            if (!result.IsSuccess)
                return WriteFailure(context, runCtx, result, json);

            if (json)
                return WriteJson(context, runCtx, result.Value, DomainCliJsonContext.Default.SkillView);

            context.ResolveOut(runCtx).WriteLine($"Installed skill '{result.Value.Name}' ({result.Value.SkillId}) sha256={result.Value.Digest} status={result.Value.Status}");
            return DomainCliExitCodes.Success;
        });
        return cmd;
    }

    private static Command CreateSkillApproveCommand(DomainCliContext context)
    {
        string? skillId = null;
        string? sha256 = null;
        var json = false;
        var cmd = Leaf("approve", "Approve a skill revision pinned to its exact SHA-256 digest.");
        cmd.Add("<skillId>", "Skill id.", v => skillId = v);
        cmd.Add("sha256=", "Expected 64-hex SHA-256 digest (required).", v => sha256 = v);
        cmd.Add("json", "Emit JSON output.", v => json = v is not null);
        cmd.Add(async (runCtx, _) =>
        {
            var ct = context.CancellationToken;
            if (string.IsNullOrWhiteSpace(skillId))
                return WriteError(context, runCtx, "skill.id_required", "Argument <skillId> is required.", DomainCliExitCodes.InvalidArguments, json);
            if (string.IsNullOrWhiteSpace(sha256) || !Sha256HexRegex().IsMatch(sha256.Trim()))
                return WriteError(context, runCtx, "skill.invalid_sha256", "Option --sha256 must be a valid 64-character hex digest.", DomainCliExitCodes.InvalidArguments, json);

            var result = await context.Backends.Skills.ApproveAsync(new SkillApproveRequest(skillId.Trim(), sha256.Trim().ToLowerInvariant()), ct).ConfigureAwait(false);
            if (!result.IsSuccess)
                return WriteFailure(context, runCtx, result, json);

            if (json)
                return WriteJson(context, runCtx, result.Value, DomainCliJsonContext.Default.SkillView);

            context.ResolveOut(runCtx).WriteLine($"Approved skill '{result.Value.SkillId}' sha256={result.Value.Digest}");
            return DomainCliExitCodes.Success;
        });
        return cmd;
    }

    private static Command CreateSkillRevokeCommand(DomainCliContext context, string verb)
    {
        string? skillId = null;
        var json = false;
        var cmd = Leaf(verb, "Remove a skill from the active registry.");
        cmd.Add("data-dir=", "Node data {DIR}.", v => context = context.ForDirectory(v));
        cmd.Add("<skillId>", "Skill id.", v => skillId = v);
        cmd.Add("json", "Emit JSON output.", v => json = v is not null);
        cmd.Add(async (runCtx, _) =>
        {
            var ct = context.CancellationToken;
            if (string.IsNullOrWhiteSpace(skillId))
                return WriteError(context, runCtx, "skill.id_required", "Argument <skillId> is required.", DomainCliExitCodes.InvalidArguments, json);

            var result = await context.Backends.Skills.RevokeAsync(skillId.Trim(), ct).ConfigureAwait(false);
            if (!result.IsSuccess)
                return WriteFailure(context, runCtx, result, json);

            if (json)
                return WriteJson(context, runCtx, result.Value, DomainCliJsonContext.Default.SkillRevokeResult);

            context.ResolveOut(runCtx).WriteLine(result.Value.Message);
            return DomainCliExitCodes.Success;
        });
        return cmd;
    }

    private static Command CreateSkillVerifyCommand(DomainCliContext context)
    {
        var json = false;
        var cmd = Leaf("verify", "Verify SHA-256 digests of all installed skills.");
        cmd.Add("json", "Emit JSON output.", v => json = v is not null);
        cmd.Add(async (runCtx, _) =>
        {
            var ct = context.CancellationToken;
            var result = await context.Backends.Skills.VerifyAsync(ct).ConfigureAwait(false);
            if (!result.IsSuccess)
                return WriteFailure(context, runCtx, result, json);

            var report = result.Value;
            if (json)
            {
                WriteJson(context, runCtx, report, DomainCliJsonContext.Default.SkillVerifyReport);
                return report.AllValid ? DomainCliExitCodes.Success : DomainCliExitCodes.Failure;
            }

            var output = context.ResolveOut(runCtx);
            output.WriteLine($"Verified {report.CheckedCount} skill(s); failed={report.FailedCount}; allValid={report.AllValid}");
            foreach (var entry in report.Entries)
            {
                var status = entry.Valid ? "OK" : $"FAIL ({entry.Issue})";
                output.WriteLine($"  {entry.SkillId}\t{entry.Name}\t{status}");
            }

            return report.AllValid ? DomainCliExitCodes.Success : DomainCliExitCodes.Failure;
        });
        return cmd;
    }
}
