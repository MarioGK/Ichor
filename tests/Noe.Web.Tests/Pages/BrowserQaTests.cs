using System.Security.Claims;
using System.Text.Json;
using Microsoft.Extensions.DependencyInjection;
using NSubstitute;
using Noe.Abstractions.Policy;
using Noe.Contracts.Policy;
using Noe.Contracts.Ui;
using Noe.Primitives;
using Noe.Web.Components.Models;
using Noe.Web.Pages.Pane;
using Noe.Web.Projections;
using Noe.Web.Projections.Live;
using Noe.Web.Pty;
using Noe.Web.Tests.Components;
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

    [Fact]
    public async Task EmptyDriveOffersCreateOnlyToWriters()
    {
        var args = new Dictionary<string, object?> { ["ProjectSlug"] = "test-project" };
        var html = await RazorTestHarness.RenderAsync<PaneDriveTab>(args);
        Assert.Contains("Drive is empty", html);
        Assert.Contains("New document", html);
        Assert.Contains("action=\"/cmd/drive/test-project/save\" data-create-form", html);
        Assert.Contains("name=\"expectedVersion\" value=\"0\"", html);
        Assert.Contains("name=\"path\"", html);
        Assert.Contains("name=\"title\"", html);
        Assert.Contains("name=\"content\"", html);
        args["ViewerRole"] = WorkspaceRole.Viewer;
        Assert.DoesNotContain("data-create-form", await RazorTestHarness.RenderAsync<PaneDriveTab>(args));
    }

    [Fact]
    public async Task DemoTerminalReflectsForcedReadOnlyTickets()
    {
        await using var host = await AppTestHost.StartAsync(s => s.AddNoeDemoWebPty());
        var html = await host.Client.GetStringAsync("/frag/p/noe/pane/terminal");
        Assert.Contains("Read-only", html);
        Assert.Contains("readonly=\"\"", html);
        Assert.DoesNotContain("Interactive", html);
    }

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
            await using var host = await StartLiveProjectAsync(dir);
            using var thread = await host.PostJsonAsync("/cmd/projects/test/threads", """{"title":"Side"}""");
            thread.EnsureSuccessStatusCode();
            using var body = JsonDocument.Parse(await thread.Content.ReadAsStringAsync());
            string? id = body.RootElement.GetProperty("threadId").GetString();
            using var queued = await host.PostJsonAsync($"/cmd/threads/{id}/messages",
                """{"text":"private draft","mode":"queue","clientCommandId":"draft-1"}""");
            queued.EnsureSuccessStatusCode();
            Assert.DoesNotContain("private draft", await host.Client.GetStringAsync("/p/test"));
            string url = $"/p/test/t/{id}";
            string html = await host.Client.GetStringAsync(url);
            Assert.Contains("data-queued-drafts=", html);
            Assert.Contains("private draft", html);
            Assert.Contains("draft-1", html);
            using var discard = await host.PostJsonAsync($"/cmd/threads/{id}/queue/draft-1/discard", """{"clientCommandId":"discard-1"}""");
            discard.EnsureSuccessStatusCode();
            Assert.DoesNotContain("private draft", await host.Client.GetStringAsync(url));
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
            const string pane = "/frag/p/test/pane/drive";
            Assert.Contains("New document", await host.Client.GetStringAsync(pane));
            const string save = "/cmd/drive/test/save";
            using var created = await host.PostJsonAsync(save,
                """{"clientCommandId":"create-1","path":"docs/guide.md","title":"My guide","content":"# First","expectedVersion":"0"}""");
            created.EnsureSuccessStatusCode();
            using var duplicate = await host.PostJsonAsync(save,
                """{"clientCommandId":"create-2","path":"docs/guide.md","title":"Replacement","content":"# Second","expectedVersion":"0"}""");
            Assert.Equal(System.Net.HttpStatusCode.Conflict, duplicate.StatusCode);
            Assert.Contains("My guide", await host.Client.GetStringAsync(pane));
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
            s.AddSingleton(StreamingAndPagesEndpointTests.MembershipAuthority());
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
