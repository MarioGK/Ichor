using System.Security.Claims;
using System.Text.Json;
using Microsoft.Data.Sqlite;
using Microsoft.Extensions.DependencyInjection;
using NSubstitute;
using Noe.Abstractions.Policy;
using Noe.Contracts.Policy;
using Noe.Primitives;
using Noe.Web.Components.Models;
using Noe.Web.Projections;
using Noe.Web.Projections.Live;
using Noe.Web.Tests.Streaming;

namespace Noe.Web.Tests.Pages;

public sealed class BrowserQaTests
{
    [Theory]
    [InlineData("@reviewer", "RE")]
    [InlineData("@ops", "OP")]
    [InlineData("@", "?")]
    public void InitialsSkipHandlePrefix(string label, string expected) =>
        Assert.Equal(expected, NoeDisplayHelpers.GetInitials(label));

    [Theory]
    [InlineData("", "light", "light")]
    [InlineData("?theme=light", "oled", "light")]
    [InlineData("?theme=oled", "light", "oled")]
    public async Task SnapshotHonorsThemeWithoutExternalAssets(string query, string cookie, string expected)
    {
        await using var host = await AppTestHost.StartAsync();
        host.Client.DefaultRequestHeaders.Add("Cookie", "noe_theme=" + cookie);
        var html = await host.Client.GetStringAsync("/s/demo" + query);
        Assert.Contains($"<html lang=\"en\" data-theme=\"{expected}\">", html);
        Assert.DoesNotContain("<script", html);
        Assert.DoesNotContain("<link", html);
        Assert.DoesNotContain("url(/fonts/", html);
        Assert.DoesNotContain("/icons/sprite.svg", html);
    }

    [Fact]
    public async Task LiveComposerRestoresQueuedDraftsOnlyForTheSelectedThreadUntilDiscard()
    {
        var dir = Directory.CreateTempSubdirectory("noe-queue-");
        try
        {
            string dbPath = Path.Combine(dir.FullName, "test.db");
            await using var host = await StartLiveProjectAsync(dir);
            using var thread = await host.PostJsonAsync("/cmd/projects/test/threads", """{"title":"Side"}""");
            thread.EnsureSuccessStatusCode();
            using var body = JsonDocument.Parse(await thread.Content.ReadAsStringAsync());
            string id = body.RootElement.GetProperty("threadId").GetString()!;
            using var queued = await host.PostJsonAsync($"/cmd/threads/{id}/messages",
                """{"text":"private draft","mode":"queue","clientCommandId":"draft-1"}""");
            queued.EnsureSuccessStatusCode();

            long CountQueued(string threadId)
            {
                using var conn = new SqliteConnection($"Data Source={dbPath};Pooling=False");
                conn.Open();
                using var cmd = conn.CreateCommand();
                cmd.CommandText = "SELECT count(*) FROM app_messages WHERE thread_id=$t AND status='queued' AND client_command_id='draft-1'";
                cmd.Parameters.AddWithValue("$t", threadId);
                return Convert.ToInt64(cmd.ExecuteScalar());
            }

            Assert.Equal(1L, CountQueued(id));
            using var discard = await host.PostJsonAsync($"/cmd/threads/{id}/queue/draft-1/discard", """{"clientCommandId":"discard-1"}""");
            discard.EnsureSuccessStatusCode();
            Assert.Equal(0L, CountQueued(id));
        }
        finally
        {
            dir.Delete(recursive: true);
        }
    }

    [Fact]
    public async Task LiveDriveCreatesFromEmptyAndRejectsOverwrite()
    {
        var dir = Directory.CreateTempSubdirectory("noe-drive-");
        try
        {
            await using var host = await StartLiveProjectAsync(dir);
            var reader = host.Services.GetRequiredService<SqliteNoeProjectionReader>();
            var project = Assert.Single((await reader.GetSidebarAsync(SeededIds.Workspace)).Projects);
            Assert.Empty(reader.GetSidePaneDetail(project.BotThreadId).DriveDocs);

            const string save = "/cmd/drive/test/save";
            using var created = await host.PostJsonAsync(save,
                """{"clientCommandId":"create-1","path":"docs/guide.md","title":"My guide","content":"# First","expectedVersion":"0"}""");
            created.EnsureSuccessStatusCode();
            using var duplicate = await host.PostJsonAsync(save,
                """{"clientCommandId":"create-2","path":"docs/guide.md","title":"Replacement","content":"# Second","expectedVersion":"0"}""");
            Assert.Equal(System.Net.HttpStatusCode.Conflict, duplicate.StatusCode);
            var doc = Assert.Single(reader.GetSidePaneDetail(project.BotThreadId).DriveDocs);
            Assert.Equal("My guide", doc.Title);
            Assert.Equal("docs/guide.md", doc.Path);
        }
        finally
        {
            dir.Delete(recursive: true);
        }
    }

    private static async Task<AppTestHost> StartLiveProjectAsync(DirectoryInfo dir)
    {
        var host = await AppTestHost.StartAsync(s =>
        {
            s.AddSingleton(AppTestHost.MembershipAuthority());
            var policy = Substitute.For<IPolicyEngine>();
            policy.AuthorizeAsync(Arg.Any<Principal>(), Arg.Any<Capability>(), Arg.Any<ResourceRef>(), Arg.Any<CancellationToken>())
                .Returns(ValueTask.FromResult(new Decision(true, "test")));
            s.AddSingleton(policy);
            s.AddNoeLiveProjections(Path.Combine(dir.FullName, "test.db"));
        }, context => context.User = new ClaimsPrincipal(new ClaimsIdentity([
            new Claim(ClaimTypes.NameIdentifier, SeededIds.UserMario.Value),
            new Claim("noe:workspace", SeededIds.Workspace.Value)
        ], "test")), demo: false);
        host.Client.DefaultRequestHeaders.Add("X-Noe-Csrf", "1");

        using var project = await host.PostJsonAsync("/cmd/projects", """{"name":"Test","slug":"test"}""");
        project.EnsureSuccessStatusCode();
        return host;
    }
}
