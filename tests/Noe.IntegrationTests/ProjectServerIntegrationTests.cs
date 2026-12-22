using System.Net.WebSockets;
using Microsoft.Extensions.DependencyInjection;
using Noe.Contracts.Ui;
using Noe.Data.Backup;
using Noe.Web.Blazor.State;
using Noe.Web.Pty;

namespace Noe.IntegrationTests;

/// <summary>
/// The Files, Git and Terminal panels of a project. The host has no project files: a real worker process does the work, and
/// the folder that the project started from never changes.
/// </summary>
public sealed class ProjectServerIntegrationTests
{
    private static readonly NoeGitTarget Primary = new(RealNoeHostHarness.PrimaryRepository);

    [Fact]
    public async Task FilesAndGitWorkOnTheServerAndLeaveTheHostAlone()
    {
        await using var host = await RealNoeHostHarness.StartAsync();
        await host.OnboardOwnerAsync();
        var project = await host.CreateGitProjectAsync("TestA", "testa", new Dictionary<string, string>
        {
            [".gitignore"] = ".env\n", [".env"] = "SECRET=kept\n", ["README.md"] = "# TestA\n", ["src/app.txt"] = "version=1\n", ["old.txt"] = "old\n",
        });
        // Unfinished work comes along.
        await File.WriteAllTextAsync(Path.Combine(project.SourcePath, "README.md"), "# TestA\nUnfinished.\n");
        string before = await StateAsync(project.SourcePath);
        await using var scope = host.Services.CreateAsyncScope();
        var files = scope.ServiceProvider.GetRequiredService<INoeProjectFileService>();
        var git = scope.ServiceProvider.GetRequiredService<INoeProjectGitService>();

        var list = await files.ListFilesAsync(host.Viewer, project.ProjectId);
        Assert.True(list.Problem is null, list.Problem);
        Assert.Contains("primary/src/app.txt", list.Paths);
        string folder = host.ProjectFolder(project);
        Assert.StartsWith(host.ServerFolder("server-1"), folder, StringComparison.Ordinal);
        Assert.Equal("SECRET=kept\n", await File.ReadAllTextAsync(Path.Combine(folder, ".env")));
        Assert.Equal(before, await StateAsync(folder));

        Assert.Equal("version=1\n", await files.ReadFileAsync(host.Viewer, project.ProjectId, "primary/src/app.txt"));
        Assert.Null(await files.ReadFileAsync(host.Viewer, project.ProjectId, "primary/../../key"));
        Assert.True(await files.WriteFileAsync(host.Viewer, project.ProjectId, "primary/src/app.txt", "version=2\n"));
        Assert.False(await files.WriteFileAsync(host.Viewer, project.ProjectId, "primary/.git/config", "[core]\n"));
        Assert.Contains(await ((Noe.Web.Blazor.Adapters.LiveProjectFileService)files).SearchContentsAsync(host.Viewer, project.ProjectId, "version=2", default), m => m.Path == "primary/src/app.txt");

        await RunAsync(new(NoeGitAction.CreateBranch, Primary, Branch: "feature"));
        await RunAsync(new(NoeGitAction.Stage, Primary, ["src/app.txt"]));
        await RunAsync(new(NoeGitAction.Commit, Primary, Message: "Second version"));
        var status = await git.GetStatusAsync(host.Viewer, project.ProjectId, Primary);
        Assert.Equal("feature", status!.Branch);
        Assert.Equal(["README.md"], status.Changes.Select(c => c.Path));
        Assert.Equal("Second version", await RealNoeHostHarness.RunGitAsync(folder, ["log", "-1", "--format=%s", "feature"]));
        var worktree = await RunAsync(new(NoeGitAction.CreateWorktree, Primary, Branch: "side", BaseBranch: "main", WorktreeName: "side"));
        Assert.Contains(await git.ListWorktreesAsync(host.Viewer, project.ProjectId, Primary.Repo), w => w.Id == worktree.WorktreeId && w.Managed);

        // The host only has the copy, and its own folder is as it was.
        Assert.Equal(before, await StateAsync(project.SourcePath));
        Assert.NotEmpty(Directory.GetFiles(Path.Combine(host.DataDir, "project-copies", project.ProjectId.Value), "*.pack"));

        // A backup has the files too.
        var backup = await host.Services.GetRequiredService<BackupService>().CreateBackupAsync(new() { SourceDataDir = host.DataDir, DestinationDir = Path.Combine(host.RootDir, "backups"),
            SourceIncarnation = host.Services.GetRequiredService<Noe.Host.Hosting.NoeNodeIdentity>().Incarnation });
        var copies = backup.Manifest.Entries.Where(e => e.Kind == BackupArtifactKind.ProjectCopy).Select(e => Path.GetFileName(e.RelativePath)).ToArray();
        Assert.Contains("copy.json", copies);
        Assert.Contains(copies, f => f.EndsWith(".pack", StringComparison.Ordinal));

        // Without a server the panels say why and nothing is lost.
        await host.KillServerAsync("server-1");
        await host.WaitUntilAsync(() => Task.FromResult(host.ConnectedServers().Count == 0), "the server to disappear", TimeSpan.FromSeconds(60));
        Assert.NotNull((await files.ListFilesAsync(host.Viewer, project.ProjectId)).Problem);
        await host.StartServerAsync("server-1");
        Assert.Equal("version=2\n", await files.ReadFileAsync(host.Viewer, project.ProjectId, "primary/src/app.txt"));

        async Task<NoeGitActionResult> RunAsync(NoeGitActionRequest request)
        {
            var result = await git.RunAsync(host.Viewer, project.ProjectId, request);
            Assert.True(result.Ok, $"{request.Action}: {result.Code} {result.Message}");
            return result;
        }
    }

    private static async Task<string> StateAsync(string folder) => string.Join("\n",
        await RealNoeHostHarness.RunGitAsync(folder, ["rev-parse", "HEAD"]),
        await RealNoeHostHarness.RunGitAsync(folder, ["status", "--porcelain=v2", "--branch"]),
        await RealNoeHostHarness.RunGitAsync(folder, ["diff"]));

    [Fact]
    public async Task ATerminalStaysOpenWithoutItsPageAndDuringAnUpdateOfTheServer()
    {
        await using var host = await RealNoeHostHarness.StartAsync();
        await host.OnboardOwnerAsync();
        var project = await host.CreateGitProjectAsync("TestA", "testa", new Dictionary<string, string> { ["README.md"] = "# TestA\n" });
        var terminals = host.Services.GetRequiredService<IProjectTerminals>();
        Assert.Empty((await ListAsync()).Names);

        await using (var page = await host.OpenTerminalAsync(project.BotThreadId, "1-1"))
        {
            Assert.False(page.ReadOnly);
            await page.StartBashAsync();
            await page.TypeAsync("mark=kept; pwd; echo sum $((7919*104729))");
            await page.WaitForAsync("sum 829348951");
            Assert.Contains(host.ProjectFolder(project), page.Text, StringComparison.Ordinal);
            await page.TypeAsync("echo from-the-terminal > typed.txt; (sleep 5; echo later $((6*7))) &");
        }
        Assert.Equal(["1-1"], (await ListAsync()).Names);

        // Somebody who is not an owner sees it but cannot type.
        using var guest = await host.InviteAsync("guest", "collaborator");
        await using (var page = await host.OpenTerminalAsync(project.BotThreadId, "1-1", guest))
        {
            Assert.True(page.ReadOnly);
            await page.WaitForAsync("sum 829348951");
            await page.TypeAsync("touch guest-was-here");
            await page.WaitForAsync("later 42");
        }

        await host.UpdateServerAsync("server-1");
        await using (var page = await host.OpenTerminalAsync(project.BotThreadId, "1-1"))
        {
            await page.WaitForAsync("sum 829348951");
            await page.TypeAsync("echo \"still $mark\"");
            await page.WaitForAsync("still kept");
        }
        string folder = host.ProjectFolder(project);
        Assert.Equal("from-the-terminal\n", await File.ReadAllTextAsync(Path.Combine(folder, "typed.txt")));
        Assert.False(File.Exists(Path.Combine(folder, "guest-was-here")), "A guest typed into the terminal.");

        await using (var page = await host.OpenTerminalAsync(project.BotThreadId, "1-1"))
        {
            await terminals.CloseAsync(host.WorkspaceId, project.ProjectId, project.BotThreadId, "1-1", default);
            Assert.Equal(WebSocketCloseStatus.NormalClosure, await page.WaitForCloseAsync());
        }
        Assert.Empty((await ListAsync()).Names);

        Task<ProjectTerminalList> ListAsync() => terminals.ListAsync(host.WorkspaceId, project.ProjectId, project.BotThreadId, default);
    }

    [Fact]
    public async Task ARepositoryCanBeAttachedByItsGitAddress()
    {
        await using var host = await RealNoeHostHarness.StartAsync();
        await host.OnboardOwnerAsync();
        var project = await host.CreateGitProjectAsync("TestA", "testa", new Dictionary<string, string> { ["README.md"] = "# TestA\n" });
        string origin = Path.Combine(host.ReposDir, "web.git");
        await RealNoeHostHarness.RunGitAsync(host.ReposDir, ["clone", "--quiet", "--bare", project.SourcePath, origin]);
        await using var scope = host.Services.CreateAsyncScope();
        var files = scope.ServiceProvider.GetRequiredService<INoeProjectFileService>();
        var git = scope.ServiceProvider.GetRequiredService<INoeProjectGitService>();

        // Also when the project's files are on a server already.
        Assert.Equal(["primary/README.md"], (await files.ListFilesAsync(host.Viewer, project.ProjectId)).Paths.Where(IsRepository));
        string path = $"/api/projects/{project.ProjectId.Value}/repos", address = "file://" + origin;
        var attached = await host.PostJsonAsync(path, new { alias = "web", localPath = address });
        Assert.Equal(address, attached.GetProperty("remoteUrl").GetString());
        Assert.Equal("", attached.GetProperty("localPath").GetString());
        await RefusedAsync(new { alias = "again", localPath = address }, "repository_attached");
        await RefusedAsync(new { alias = "drive", localPath = "file:///elsewhere.git" }, "alias_reserved");
        await RefusedAsync(new { alias = "secret", localPath = "https://user:password@example.com/a.git" }, "address_with_password");

        var list = await files.ListFilesAsync(host.Viewer, project.ProjectId);
        Assert.True(list.Problem is null, list.Problem);
        Assert.Equal(["primary/README.md", "web/README.md"], list.Paths.Where(IsRepository));
        Assert.True(await files.WriteFileAsync(host.Viewer, project.ProjectId, "web/new.txt", "new\n"));
        var web = new NoeGitTarget("web");
        await RunAsync(new(NoeGitAction.StageAll, web));
        await RunAsync(new(NoeGitAction.Commit, web, Message: "Add new.txt", ConfirmDefaultBranch: true));
        await RunAsync(new(NoeGitAction.Push, web, ConfirmDefaultBranch: true));
        Assert.Equal("new", await RealNoeHostHarness.RunGitAsync(origin, ["show", "main:new.txt"]));

        static bool IsRepository(string file) => !file.StartsWith('@') && !file.StartsWith("drive/", StringComparison.Ordinal);

        async Task RefusedAsync(object body, string code)
        {
            using var response = await host.PostJsonRawAsync(path, body);
            string text = await response.Content.ReadAsStringAsync();
            Assert.False(response.IsSuccessStatusCode, text);
            Assert.Contains(code, text, StringComparison.Ordinal);
        }

        async Task RunAsync(NoeGitActionRequest request)
        {
            var result = await git.RunAsync(host.Viewer, project.ProjectId, request);
            Assert.True(result.Ok, $"{request.Action}: {result.Code} {result.Message}");
        }
    }

    /// <summary>A server is lost for good. The next turn continues on another one with everything that was unfinished.</summary>
    [LiveDualModelFact]
    public async Task AProjectMovesToAnotherServerWithItsUnfinishedWork()
    {
        string haiku = LiveDualModelFactAttribute.ValidateApprovedModel(RealNoeHostHarness.RepoRoot, "claude", RealNoeHostHarness.HaikuModel);
        await using var host = await RealNoeHostHarness.StartAsync(serverPatienceSeconds: 10);
        await host.OnboardOwnerAsync();
        await host.ConfigureHaikuAndLunaSubscriptionsAsync(haiku);
        host.SeedIsolatedWorkspaceCliCredentials();
        var project = await host.CreateGitProjectAsync("TestA", "testa", new Dictionary<string, string>
        {
            [".gitignore"] = ".env\n", [".env"] = "SECRET=kept\n", ["README.md"] = "# TestA\n", ["old.txt"] = "old\n",
        });
        await host.PinProjectBotModelAsync(project.Slug, RealNoeHostHarness.ClaudeProviderKey, haiku);
        string before = await StateAsync(project.SourcePath);

        // Commits, a branch, a staged file, an edit, a new file and a deleted one.
        await TurnAsync("Use run_command to run exactly this command: git config user.name T && git config user.email t@example.com && git switch -c feature && echo one > one.txt && git add one.txt && " +
            "git commit -m One && echo two > two.txt && git add two.txt && echo edited >> README.md && echo three > three.txt && rm old.txt\nThen reply with DONE.", 1);
        string first = host.ProjectFolder(project), state = await StateAsync(first);
        Assert.Contains("two.txt", state, StringComparison.Ordinal);
        Assert.StartsWith(host.ServerFolder("server-1"), first, StringComparison.Ordinal);

        await host.KillServerAsync("server-1");
        await host.StartServerAsync("server-2");
        await TurnAsync("Use write_file to create four.txt containing exactly 'four'. Then reply with DONE.", 2);
        string second = host.ProjectFolder(project);
        Assert.StartsWith(host.ServerFolder("server-2"), second, StringComparison.Ordinal);
        Assert.Equal("SECRET=kept\n", await File.ReadAllTextAsync(Path.Combine(second, ".env")));
        Assert.Equal("four", (await File.ReadAllTextAsync(Path.Combine(second, "four.txt"))).Trim());
        File.Move(Path.Combine(second, "four.txt"), Path.Combine(host.RootDir, "four.txt"));
        Assert.Equal(state, await StateAsync(second));
        File.Move(Path.Combine(host.RootDir, "four.txt"), Path.Combine(second, "four.txt"));

        // The first server comes back with old files. They are kept, but nobody works in them.
        await host.StartServerAsync("server-1");
        await host.KillServerAsync("server-2");
        await TurnAsync("Use read_file to read four.txt. Then reply with its content.", 3);
        Assert.Equal(first, host.ProjectFolder(project));
        Assert.Equal("four", (await File.ReadAllTextAsync(Path.Combine(first, "four.txt"))).Trim());
        string older = Assert.Single(Directory.GetDirectories(Path.Combine(host.ServerFolder("server-1"), "projects", "older")));
        Assert.Equal(state, await StateAsync(Path.Combine(older, RealNoeHostHarness.PrimaryRepository)));
        Assert.Equal(before, await StateAsync(project.SourcePath));

        async Task TurnAsync(string text, int replies)
        {
            await host.SendThreadMessageAsync(project.BotThreadId, text);
            await host.WaitForBotIdleWithAssistantReplyAsync(project, replies);
        }
    }
}
