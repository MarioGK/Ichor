using System.Text.Json;
using System.Text.Json.Serialization;

namespace Noe.Desktop;

/// <summary>Resolves one target and its own remote opt-in before any bootstrap exchange.</summary>
internal sealed class DesktopConnectionStore(string home)
{
    private readonly string _path = Path.Combine(home, "desktop.json");
    private static readonly JsonSerializerOptions JsonOptions = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        AllowDuplicateProperties = false,
        UnmappedMemberHandling = JsonUnmappedMemberHandling.Disallow,
        RespectRequiredConstructorParameters = true,
        RespectNullableAnnotations = true,
    };

    private sealed record Connection(string Url, bool AllowRemoteHttps);

    public (DesktopShellOptions Options, BootstrapTarget Target, string Source) Resolve(DesktopShellOptions options)
    {
        var source = "default";
        if (options.RawUrl is not null || options.Port is not null)
        {
            source = "CLI";
        }
        else if (!options.ResetUrl)
        {
            if (Environment.GetEnvironmentVariable("NOE_URL") is { } url)
            {
                source = "env";
                options = options with
                {
                    RawUrl = url,
                    AllowRemoteHttps = Environment.GetEnvironmentVariable("NOE_ALLOW_REMOTE_HTTPS") == "1",
                };
            }
            else if (Load() is { } saved)
            {
                source = "saved-config";
                options = options with { RawUrl = saved.Url, AllowRemoteHttps = saved.AllowRemoteHttps };
            }
        }

        if (!BootstrapTarget.TryResolve(options, null, out var target, out var error) || target is null)
        {
            throw new InvalidDataException($"Invalid target ({source}): {error}");
        }

        if (options.SaveUrl || source == "saved-config")
        {
            ValidatePersistable(target);
        }

        return (options, target, source);
    }

    private Connection? Load()
    {
        try
        {
            using var stream = File.OpenRead(_path);
            if (stream.Length > 32 * 1024)
            {
                throw new InvalidDataException("desktop.json is too large.");
            }

            return JsonSerializer.Deserialize<Connection>(stream, JsonOptions) ?? throw new JsonException();
        }
        catch (Exception ex) when (ex is FileNotFoundException or DirectoryNotFoundException)
        {
            return null;
        }
        catch (JsonException)
        {
            throw new InvalidDataException("Invalid desktop.json. Use --reset-url or save a new --url.");
        }
    }

    public void Reset()
    {
        try
        {
            File.Delete(_path);
        }
        catch (DirectoryNotFoundException)
        {
            // A fresh home has no saved target to forget.
        }
    }

    private static void ValidatePersistable(BootstrapTarget target)
    {
        if (target.NavigationUri.Query.Length != 0 || target.NavigationUri.Fragment.Length != 0)
        {
            throw new InvalidDataException("Saved URLs cannot contain a query string or fragment.");
        }
    }

    public void Save(BootstrapTarget target)
    {
        ValidatePersistable(target);
        var connection = new Connection(target.NavigationUri.OriginalString, !target.IsLoopback);
        var temporary = Path.Combine(home, $".desktop-{Guid.NewGuid():N}.tmp");
        var create = new FileStreamOptions { Mode = FileMode.CreateNew, Access = FileAccess.Write };
        if (OperatingSystem.IsWindows())
        {
            Directory.CreateDirectory(home);
        }
        else
        {
            Directory.CreateDirectory(home, UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute);
            create.UnixCreateMode = UnixFileMode.UserRead | UnixFileMode.UserWrite;
        }

        try
        {
            using (var stream = new FileStream(temporary, create))
            {
                JsonSerializer.Serialize(stream, connection, JsonOptions);
            }

            File.Move(temporary, _path, overwrite: true);
        }
        finally
        {
            File.Delete(temporary);
        }
    }
}
