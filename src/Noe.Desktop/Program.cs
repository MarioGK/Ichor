using Noe.Desktop;

internal static class Program
{
    [STAThread]
    private static int Main(string[] args)
    {
        if (!DesktopShellOptions.TryParse(args, out var options, out var parseError) || options is null)
        {
            Console.Error.WriteLine($"Error: {parseError}");
            return 2;
        }

        if (options.ShowHelp)
        {
            Console.WriteLine(DesktopShellOptions.UsageText);
            return 0;
        }

        BootstrapTarget target;
        string source;
        try
        {
            var store = new DesktopConnectionStore(options.ResolveHomeDirectory());
            (options, target, source) = store.Resolve(options);
            var connection = target;
            var hasBootstrapInput = options.BootstrapCodeFile is not null
                || Environment.GetEnvironmentVariable(DesktopShellOptions.BootstrapCodeEnvironmentVariable) is not null;
            if (hasBootstrapInput && !target.IsLoopback)
            {
                throw new InvalidDataException("Bootstrap credentials are only permitted for loopback targets. Use /auth/login for remote HTTPS.");
            }

            if (hasBootstrapInput && !options.SelfCheck && !options.ConfigureOnly)
            {
                string? code;
                string? error;
                var read = options.BootstrapCodeFile is { } path
                    ? BootstrapTarget.TryReadBootstrapCodeFromFile(path, out code, out error)
                    : BootstrapTarget.TryReadBootstrapCodeFromEnvironment(out code, out error);
                if (!read || !BootstrapTarget.TryResolve(options, code, out var bootstrap, out error) || bootstrap is null)
                {
                    throw new InvalidDataException(error);
                }

                target = bootstrap;
            }

            if (options.SaveUrl)
            {
                store.Save(connection);
            }
            else if (options.ResetUrl)
            {
                store.Reset();
            }
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or InvalidDataException or ArgumentException)
        {
            Console.Error.WriteLine($"Error: {ex.Message}");
            return 2;
        }

        if (options.ConfigureOnly)
        {
            return 0;
        }

        if (options.SelfCheck)
        {
            Console.WriteLine($"Target: {target.RedactedNavigationUri} (source: {source})");
            return DesktopSelfCheck.Run(options);
        }

        return DesktopShellRunner.Run(options, target);
    }
}
