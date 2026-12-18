using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization.Metadata;
using Noe.Host.Cli.Core;
using XenoAtom.CommandLine;
using Command = XenoAtom.CommandLine.Command;

namespace Noe.Host.Cli.Domain;

/// <summary>
/// Registers all 10 Noe domain CLI command groups:
/// <c>project</c>, <c>secret</c>, <c>mcp</c>, <c>skill</c>, <c>sandbox</c>,
/// <c>image</c>, <c>events</c>, <c>ledger</c>, <c>workspace</c>, and <c>share</c>.
/// Zero recurring cron/schedule commands are registered.
/// </summary>
public static partial class DomainCliCommandGroup
{
    public static void RegisterAll(Command root, DomainCliContext context)
    {
        ArgumentNullException.ThrowIfNull(root);
        ArgumentNullException.ThrowIfNull(context);

        root.Add(CreateProjectCommand(context));
        root.Add(CreateSecretCommand(context));
        root.Add(CreateMcpCommand(context));
        root.Add(CreateSkillCommand(context));
        root.Add(CreateSandboxCommand(context));
        root.Add(CreateImageCommand(context));
        root.Add(CreateEventsCommand(context));
        root.Add(CreateLedgerCommand(context));
        root.Add(CreateWorkspaceCommand(context));
        root.Add(CreateShareCommand(context));
    }

    internal static Command Group(string name, string help)
    {
        var command = new Command(name, help)
        {
            new CommandUsage(),
            new HelpOption(),
        };
        command.Add((runCtx, _) =>
        {
            runCtx.Error.WriteLine($"Specify a '{name}' subcommand. Run 'noe {name} --help' for available subcommands.");
            return ValueTask.FromResult(DomainCliExitCodes.InvalidArguments);
        });
        return command;
    }

    internal static Command Leaf(string name, string help)
    {
        var command = new Command(name, help)
        {
            new HelpOption(),
        };
        return command;
    }

    internal static int WriteError(DomainCliContext context, CommandRunContext runCtx, string code, string message, int exitCode, bool json) =>
        WriteErrorCore(context.ResolveError(runCtx), code, message, exitCode, json);

    internal static int WriteError(DomainCliContext context, string code, string message, int exitCode, bool json) =>
        WriteErrorCore(context.Error, code, message, exitCode, json);

    private static int WriteErrorCore(TextWriter errorWriter, string code, string message, int exitCode, bool json)
    {
        if (json)
        {
            var payload = new DomainCliErrorPayload(code, message, exitCode);
            errorWriter.WriteLine(JsonSerializer.Serialize(payload, DomainCliJsonContext.Default.DomainCliErrorPayload));
        }
        else
        {
            errorWriter.WriteLine($"error [{code}]: {message}");
        }

        return exitCode;
    }

    internal static int WriteFailure<T>(DomainCliContext context, CommandRunContext runCtx, DomainCliResult<T> result, bool json)
    {
        var error = result.Error!;
        return WriteError(context, runCtx, error.Code, error.Message, error.ExitCode, json);
    }

    internal static int WriteFailure<T>(DomainCliContext context, DomainCliResult<T> result, bool json)
    {
        var error = result.Error!;
        return WriteError(context, error.Code, error.Message, error.ExitCode, json);
    }

    internal static int WriteJson<T>(DomainCliContext context, CommandRunContext runCtx, T payload, JsonTypeInfo<T> typeInfo)
    {
        context.ResolveOut(runCtx).WriteLine(JsonSerializer.Serialize(payload, typeInfo));
        return DomainCliExitCodes.Success;
    }

    internal static int WriteJson<T>(DomainCliContext context, T payload, JsonTypeInfo<T> typeInfo)
    {
        context.Out.WriteLine(JsonSerializer.Serialize(payload, typeInfo));
        return DomainCliExitCodes.Success;
    }

    /// <summary>
    /// Reads a secret from <see cref="TextReader"/> into a UTF-8 byte array, trims trailing CR/LF only,
    /// and zeroes the temporary char buffer before returning. Caller MUST zero the returned byte array in <c>finally</c>.
    /// </summary>
    internal static async ValueTask<byte[]> ReadSecretUtf8FromReaderAsync(TextReader reader, CancellationToken ct)
    {
        const int maxChars = 64 * 1024;
        var chars = new char[4096];
        var total = 0;
        try
        {
            while (true)
            {
                ct.ThrowIfCancellationRequested();
                if (total == chars.Length)
                {
                    if (chars.Length >= maxChars)
                        throw new InvalidOperationException("Secret input exceeds maximum supported length (64 Ki chars).");

                    var grown = new char[Math.Min(chars.Length * 2, maxChars)];
                    Array.Copy(chars, grown, total);
                    Array.Clear(chars, 0, total);
                    chars = grown;
                }

                var read = await reader.ReadAsync(chars.AsMemory(total, chars.Length - total), ct).ConfigureAwait(false);
                if (read == 0)
                    break;

                total += read;
            }

            while (total > 0 && (chars[total - 1] == '\n' || chars[total - 1] == '\r'))
            {
                chars[--total] = '\0';
            }

            if (total == 0)
                return [];

            var byteCount = Encoding.UTF8.GetByteCount(chars, 0, total);
            var bytes = new byte[byteCount];
            Encoding.UTF8.GetBytes(chars, 0, total, bytes, 0);
            return bytes;
        }
        finally
        {
            Array.Clear(chars, 0, chars.Length);
        }
    }

    internal static bool HasJsonFlag(IReadOnlyList<string> args)
    {
        foreach (var arg in args)
        {
            if (string.Equals(arg, "--json", StringComparison.Ordinal))
                return true;
        }

        return false;
    }

    internal static void ZeroBytes(byte[]? buffer)
    {
        if (buffer is not null && buffer.Length > 0)
        {
            CryptographicOperations.ZeroMemory(buffer);
        }
    }
}

/// <summary>
/// Standalone runner wrapping <see cref="CommandApp"/> for all 10 domain CLI command groups.
/// Maps parse errors (including unknown flags such as <c>--value</c>) to exit code <c>2</c>.
/// </summary>
public sealed class DomainCliRunner
{
    private readonly DomainCliContext _context;

    public DomainCliRunner(DomainCliContext context)
    {
        _context = context ?? throw new ArgumentNullException(nameof(context));
    }

    public DomainCliContext Context => _context;

    public CommandApp CreateApp(DomainCliContext? context = null)
    {
        var app = new CommandApp(
            "noe",
            "Noe domain CLI commands.",
            new CommandConfig { StrictOptionParsing = true })
        {
            new CommandUsage("Usage: {NAME} [options] <command> [command-options]"),
            new HelpOption(),
        };
        DomainCliCommandGroup.RegisterAll(app, context ?? _context);
        return app;
    }

    public async ValueTask<int> RunAsync(IReadOnlyList<string> args, CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(args);
        var json = DomainCliCommandGroup.HasJsonFlag(args);
        var effectiveContext = ct == _context.CancellationToken ? _context : _context.WithCancellationToken(ct);

        var parseApp = CreateApp(effectiveContext);
        var parseResult = parseApp.Parse(args, new CommandRunConfig { Out = TextWriter.Null, Error = TextWriter.Null });
        if (parseResult.HasErrors)
        {
            IReadOnlyList<string> sanitizedErrors = CliParseErrorRedactor.SanitizeParseErrors(
                parseResult.Errors.Select(e => e.Message),
                args);
            foreach (var message in sanitizedErrors)
            {
                DomainCliCommandGroup.WriteError(effectiveContext, "usage.invalid", message, DomainCliExitCodes.InvalidArguments, json);
            }

            return DomainCliExitCodes.InvalidArguments;
        }

        if (parseResult.HelpRequested)
        {
            var helpApp = CreateApp(effectiveContext);
            return await helpApp.RunAsync(
                args,
                new CommandRunConfig { Out = effectiveContext.Out, Error = effectiveContext.Error }).ConfigureAwait(false);
        }

        if (args.Count == 0)
        {
            var helpApp = CreateApp(effectiveContext);
            return await helpApp.RunAsync(
                ["--help"],
                new CommandRunConfig { Out = effectiveContext.Out, Error = effectiveContext.Error }).ConfigureAwait(false);
        }

        try
        {
            var runApp = CreateApp(effectiveContext);
            var exitCode = await runApp.RunAsync(
                args,
                new CommandRunConfig { Out = effectiveContext.Out, Error = effectiveContext.Error }).ConfigureAwait(false);
            return exitCode;
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested)
        {
            return DomainCliCommandGroup.WriteError(effectiveContext, "runtime.cancelled", "Command cancelled.", DomainCliExitCodes.Failure, json);
        }
        catch (CommandException ex)
        {
            var sanitized = CliParseErrorRedactor.SanitizeSingleMessage(ex.Message, args);
            return DomainCliCommandGroup.WriteError(effectiveContext, "usage.invalid", sanitized, DomainCliExitCodes.InvalidArguments, json);
        }
    }
}
