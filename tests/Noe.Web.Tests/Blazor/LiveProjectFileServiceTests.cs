using Microsoft.Data.Sqlite;
using Noe.Contracts.Ui;
using Noe.Primitives;
using Noe.Web.Blazor.Adapters;
using Noe.Web.Blazor.State;
using Noe.Web.Projections.Live;

namespace Noe.Web.Tests.Blazor;

public sealed class LiveProjectFileServiceTests : IDisposable
{
    private static readonly ViewerContext Owner = new(new("user"), "Ada", "ada", new("ws"), WorkspaceRole.Owner);
    private static readonly ProjectId Project = new("project");
    private readonly DirectoryInfo _dir = Directory.CreateTempSubdirectory("noe-editor-");
    private readonly INoeProjectFileService _files;
    private readonly string _connection;
    private string Local(string path) => Path.Combine(_dir.FullName, path);

    public LiveProjectFileServiceTests()
    {
        var store = new SqliteLiveWorkspaceStore(Local("live.db"));
        _files = new LiveProjectFileService(store, new LiveProjectRepoStore(store), new LiveWorkspaceMutator(store));
        _connection = new SqliteConnectionStringBuilder { DataSource = store.DatabasePath, Pooling = false }.ToString();
        _dir.CreateSubdirectory("api/src");
        _dir.CreateSubdirectory("web");
        File.WriteAllText(Local("api/src/App.cs"), "class App {}");
        File.WriteAllText(Local("web/README.md"), "# Web");
        Sql("""
            INSERT INTO app_projects VALUES('ws','project','demo','Demo',$api,'#123456','active',1,1);
            INSERT INTO app_project_repos VALUES
                ('a','ws','project','api',$api,NULL,'main',1,1),
                ('b','ws','project','web',$web,NULL,'main',0,2);
            """);
    }

    private object? Sql(string sql)
    {
        using var db = new SqliteConnection(_connection);
        db.Open();
        using var cmd = db.CreateCommand();
        cmd.CommandText = sql;
        cmd.Parameters.AddWithValue("$api", Local("api"));
        cmd.Parameters.AddWithValue("$web", Local("web"));
        return cmd.ExecuteScalar();
    }

    public void Dispose() => _dir.Delete(true);

    [Fact]
    public async Task BotFilesCanBeBrowsedWithinTheProjectAndAreReadOnly()
    {
        var botRoot = BotFilePaths.Resolve(_dir.FullName, Owner.WorkspaceId, Project);
        var plans = Directory.CreateDirectory(Path.Combine(botRoot, "plans"));
        File.WriteAllText(Path.Combine(plans.FullName, "release.md"), "# Release");
        const string path = "@bot/plans/release.md";

        Assert.Contains(path, await _files.ListFilesAsync(Owner, Project));
        Assert.Equal("# Release", await _files.ReadFileAsync(Owner, Project, path));
        Assert.False(await _files.WriteFileAsync(Owner, Project, path, "Changed"));
        var otherWorkspace = Owner with { WorkspaceId = new("other") };
        Assert.DoesNotContain(path, await _files.ListFilesAsync(otherWorkspace, Project));
        Assert.Null(await _files.ReadFileAsync(otherWorkspace, Project, path));
        Assert.Null(await _files.ReadFileAsync(Owner, new("other-project"), path));
        Assert.Null(await _files.ReadFileAsync(Owner, Project, "@bot/../release.md"));
    }

    [Fact]
    public async Task DiscoversRepositoryIconsWithoutLeakingAcrossWorkspaces()
    {
        const string svg = """<svg xmlns="http://www.w3.org/2000/svg"><path d="M0 0L1 1"/></svg>""";
        File.WriteAllText(Local("api/favicon.svg"),
            """<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>""");
        File.WriteAllText(Local("api/index.html"), """
            <!-- <link rel="icon" href="/comment.svg"> -->
            <link rel="shortcut icon" href="/custom.svg?v=2">
            """);
        File.WriteAllText(Local("api/comment.svg"), svg.Replace("L1 1", "L2 2"));
        _dir.CreateSubdirectory("api/public");
        File.WriteAllText(Local("api/public/custom.svg"), svg);
        if (!OperatingSystem.IsWindows())
        {
            File.WriteAllBytes(Local("outside.png"), [137, 80, 78, 71, 13, 10, 26, 10]);
            File.CreateSymbolicLink(Local("api/favicon.png"), Local("outside.png"));
        }

        var live = Assert.IsType<LiveProjectFileService>(_files);
        var icon = await live.ReadProjectIconAsync(Owner, Project);
        var expected = Convert.ToBase64String(System.Text.Encoding.UTF8.GetBytes(svg));
        Assert.Equal("data:image/svg+xml;base64," + expected, icon);
        Assert.Null(await live.ReadProjectIconAsync(Owner with { WorkspaceId = new("another") }, Project));
    }

    [Fact]
    public async Task AllowsLocalGradientFragmentUrlsInSvgIconsAndRejectsExternalUrls()
    {
        const string localGradientSvg = """<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><defs><linearGradient id="noe-b"><stop offset="0%" stop-color="#4ee2ff"/></linearGradient></defs><path d="M0 0h16v16H0z" fill="url(#noe-b)"/></svg>""";
        const string externalUrlSvg = """<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><path d="M0 0h16v16H0z" fill="url(https://evil.example/a.svg#g)"/></svg>""";
        File.WriteAllText(Local("api/favicon.svg"), externalUrlSvg);
        _dir.CreateSubdirectory("api/assets");
        File.WriteAllText(Local("api/assets/icon.svg"), localGradientSvg);

        var live = Assert.IsType<LiveProjectFileService>(_files);
        var icon = await live.ReadProjectIconAsync(Owner, Project);
        var expected = Convert.ToBase64String(System.Text.Encoding.UTF8.GetBytes(localGradientSvg));
        Assert.Equal("data:image/svg+xml;base64," + expected, icon);
    }

    [Fact]
    public async Task ContentSearchIsScopedAndSkipsProtectedAndBinaryFiles()
    {
        _dir.CreateSubdirectory("api/deploy");
        File.WriteAllText(Local("api/src/App.cs"), "one\nNeedle");
        File.WriteAllText(Local("web/README.md"), "needle");
        File.WriteAllText(Local("api/.env"), "needle");
        File.WriteAllText(Local("api/deploy/production.yaml"), "needle");
        File.WriteAllBytes(Local("api/binary"), [0, 110, 101, 101, 100, 108, 101]);
        if (!OperatingSystem.IsWindows())
        {
            File.WriteAllText(Local("outside.txt"), "needle");
            File.CreateSymbolicLink(Local("api/link.txt"), Local("outside.txt"));
        }

        var live = Assert.IsType<LiveProjectFileService>(_files);
        var matches = await live.SearchContentsAsync(Owner, Project, "needle", default);
        Assert.Collection(matches,
            row => Assert.Equal(new ProjectContentMatch("api/src/App.cs", 2, "Needle"), row),
            row => Assert.Equal(new ProjectContentMatch("web/README.md", 1, "needle"), row));
        Assert.Empty(await live.SearchContentsAsync(Owner with { WorkspaceId = new("other") }, Project, "needle", default));
    }

    [Fact]
    public async Task ListsAllRepositoriesAndDriveInOrderAndPrunesGeneratedDirectories()
    {
        foreach (string name in new[] { ".git", "bin", "obj", "node_modules", "artifacts" })
        {
            var dir = _dir.CreateSubdirectory($"api/src/{name}");
            File.WriteAllText(Path.Combine(dir.FullName, "ignored.md"), "ignored");
        }
        Assert.True(await _files.WriteFileAsync(Owner, Project, "drive/docs/plan.md", "# Plan"));
        var paths = await _files.ListFilesAsync(Owner, Project);
        Assert.Equal(["api/src/App.cs", "drive/docs/plan.md", "web/README.md"], paths);
        Assert.Equal(["csharp", "markdown", "markdown"], paths.Select(NoeLanguages.FromPath));
    }

    [Fact]
    public async Task RepositoryLimitLeavesOtherCheckoutsAndDriveVisible()
    {
        for (int i = 0; i < 1000; i++) File.WriteAllText(Local($"api/{i}.cs"), "");
        Assert.True(await _files.WriteFileAsync(Owner, Project, "drive/plan.md", "# Plan"));
        var paths = await _files.ListFilesAsync(Owner, Project);
        Assert.Equal(1000, paths.Count(path => !path.StartsWith("drive/", StringComparison.Ordinal)));
        Assert.Contains("web/README.md", paths);
        Assert.Contains("drive/plan.md", paths);
        Assert.Equal(paths.Order(StringComparer.Ordinal), paths);
    }

    [Fact]
    public async Task LegacyPrimaryCheckoutIsDiscoveredThroughRepositoryStore()
    {
        Sql("DELETE FROM app_project_repos");
        Assert.Equal(["primary/src/App.cs"], await _files.ListFilesAsync(Owner, Project));
        Assert.Equal("class App {}", await _files.ReadFileAsync(Owner, Project, "primary/src/App.cs"));
    }

    [Theory]
    [InlineData("api/src/App.cs", "class App {}", "class Café {}\n")]
    [InlineData("web/README.md", "# Web", "# Próximo passo\n")]
    public async Task CollaboratorAtomicallyReplacesUtf8File(string path, string original, string updated)
    {
        var actor = Owner with { Role = WorkspaceRole.Collaborator };
        Assert.Equal(original, await _files.ReadFileAsync(actor, Project, path));
        using var old = new StreamReader(new FileStream(Local(path), FileMode.Open, FileAccess.Read, FileShare.Read | FileShare.Delete));
        Assert.True(await _files.WriteFileAsync(actor, Project, path, updated));
        Assert.Equal(original, await old.ReadToEndAsync());
        Assert.Equal(updated, await File.ReadAllTextAsync(Local(path)));
        Assert.Equal(updated, await _files.ReadFileAsync(actor, Project, path));
        Assert.Single(Directory.GetFiles(Path.GetDirectoryName(Local(path))!));
    }

    [Fact]
    public async Task DriveOnlyProjectKeepsVersionsAndAuditTrail()
    {
        Sql("DELETE FROM app_project_repos; UPDATE app_projects SET repo_path=NULL");
        const string path = "drive/notes/plan.md";
        Assert.True(await _files.WriteFileAsync(Owner, Project, path, "# First"));
        Assert.True(await _files.WriteFileAsync(Owner, Project, path, "# Second"));
        Assert.Equal([path], await _files.ListFilesAsync(Owner, Project));
        Assert.Equal("# Second", await _files.ReadFileAsync(Owner, Project, path));
        Assert.Equal("# First", Sql("SELECT content FROM app_drive_versions WHERE version=1"));
        Assert.Equal(2L, Sql("SELECT version FROM app_drive_docs"));
        Assert.Equal(2L, Sql("SELECT count(*) FROM app_audit_log WHERE action='drive.saved' AND workspace_id='ws'"));
    }

    [Theory]
    [InlineData("../../etc/passwd")]
    [InlineData("api/../../etc/passwd")]
    [InlineData("api/../web/README.md")]
    [InlineData("api/src/../../web/README.md")]
    [InlineData("api/./src/App.cs")]
    [InlineData("api//etc/passwd")]
    [InlineData("/api/src/App.cs")]
    [InlineData("api/C:/Windows/secret")]
    [InlineData(@"api/..\web\README.md")]
    [InlineData("api/src/App.cs\0.txt")]
    [InlineData("api/.git/config")]
    [InlineData("api/src/.GIT/config")]
    [InlineData("drive/../README.md")]
    [InlineData("drive/C:/secret")]
    [InlineData("drive/.git/config")]
    [InlineData("missing/README.md")]
    [InlineData("README.md")]
    public async Task RejectsUnsafeOrUnscopedPaths(string path)
    {
        _dir.CreateSubdirectory("api/.git");
        File.WriteAllText(Local("api/.git/config"), "private");
        Assert.Null(await _files.ReadFileAsync(Owner, Project, path));
        Assert.False(await _files.WriteFileAsync(Owner, Project, path, "changed"));
        Assert.Equal("private", File.ReadAllText(Local("api/.git/config")));
        Assert.Equal("# Web", File.ReadAllText(Local("web/README.md")));
    }

    [Fact]
    public async Task DoesNotFollowFileDirectoryOrDanglingSymlinks()
    {
        _dir.CreateSubdirectory("api-outside");
        File.WriteAllText(Local("api-outside/private.md"), "private");
        File.CreateSymbolicLink(Local("api/link.md"), Local("api-outside/private.md"));
        Directory.CreateSymbolicLink(Local("api/src/link"), Local("api-outside"));
        File.CreateSymbolicLink(Local("api/dangling.md"), Local("api-outside/new.md"));

        Assert.Equal(["api/src/App.cs", "web/README.md"], await _files.ListFilesAsync(Owner, Project));
        foreach (var path in new[] { "api/link.md", "api/src/link/private.md", "api/src/link/new.md", "api/dangling.md" })
        {
            Assert.Null(await _files.ReadFileAsync(Owner, Project, path));
            Assert.False(await _files.WriteFileAsync(Owner, Project, path, "changed"));
        }
        Assert.Equal("private", File.ReadAllText(Local("api-outside/private.md")));
        Assert.False(File.Exists(Local("api-outside/new.md")));
        Assert.NotNull(new FileInfo(Local("api/link.md")).LinkTarget);
    }

    [Theory]
    [InlineData("api/src/App.cs", "class App {}")]
    [InlineData("drive/plan.md", "draft")]
    public async Task ViewerCanReadButCannotSaveAndOtherWorkspaceHasNoAccess(string path, string expected)
    {
        Assert.True(await _files.WriteFileAsync(Owner, Project, "drive/plan.md", "draft"));
        var viewer = Owner with { Role = WorkspaceRole.Viewer };
        Assert.Equal(expected, await _files.ReadFileAsync(viewer, Project, path));
        Assert.False(await _files.WriteFileAsync(viewer, Project, path, "viewer edit"));

        var outsider = Owner with { WorkspaceId = new("other") };
        Assert.Empty(await _files.ListFilesAsync(outsider, Project));
        Assert.Null(await _files.ReadFileAsync(outsider, Project, path));
        Assert.False(await _files.WriteFileAsync(outsider, Project, path, "outsider edit"));
        Assert.Equal(expected, await _files.ReadFileAsync(Owner, Project, path));
    }

    [Theory]
    [InlineData("api/new.md")]
    [InlineData("drive/new.md")]
    public async Task EnforcesByteLimitOnReadAndWrite(string path)
    {
        string atLimit = new('é', 1024 * 1024);
        Assert.True(await _files.WriteFileAsync(Owner, Project, path, atLimit));
        Assert.False(await _files.WriteFileAsync(Owner, Project, path, atLimit + "!"));
        Assert.Equal(atLimit, await _files.ReadFileAsync(Owner, Project, path));
        if (path.StartsWith("drive/", StringComparison.Ordinal))
            Sql("UPDATE app_drive_docs SET content=content || '!'");
        else
            File.AppendAllText(Local(path), "!");
        Assert.Null(await _files.ReadFileAsync(Owner, Project, path));
    }

    [Fact]
    public async Task InvalidUtf8AndBinaryFilesAreNotDecodedAsEditableText()
    {
        File.WriteAllBytes(Local("api/invalid"), [0xff, 0xfe]);
        File.WriteAllBytes(Local("api/binary"), [0, 1, 2]);
        Assert.Null(await _files.ReadFileAsync(Owner, Project, "api/invalid"));
        Assert.Null(await _files.ReadFileAsync(Owner, Project, "api/binary"));
    }
}
