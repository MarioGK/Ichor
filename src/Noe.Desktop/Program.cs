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

        if (options.SelfCheck)
        {
            return DesktopSelfCheck.Run(options);
        }

        string? bootstrapCode = null;
        if (options.BootstrapCodeFile is not null)
        {
            if (!BootstrapTarget.TryReadBootstrapCodeFromFile(options.BootstrapCodeFile, out bootstrapCode, out var fileError))
            {
                Console.Error.WriteLine($"Error: {fileError}");
                return 2;
            }
        }
        else if (!BootstrapTarget.TryReadBootstrapCodeFromEnvironment(out bootstrapCode, out var envError))
        {
            Console.Error.WriteLine($"Error: {envError}");
            return 2;
        }

        if (!BootstrapTarget.TryResolve(options, bootstrapCode, out var target, out var targetError) || target is null)
        {
            Console.Error.WriteLine($"Error: {targetError}");
            return 2;
        }

        // Clear local variable reference promptly; target.NavigationUri carries the credential to NavigateAsync.
        bootstrapCode = null;

        return DesktopShellRunner.Run(options, target);
    }
}
