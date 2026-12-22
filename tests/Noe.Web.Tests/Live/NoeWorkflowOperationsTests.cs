using System.Text.Json;
using Microsoft.Extensions.DependencyInjection;
using Noe.Abstractions.Ui;
using Noe.Contracts.Ui;
using Noe.Primitives;
using Noe.Web.Projections.Live;
using NSubstitute;

namespace Noe.Web.Tests.Live;

public sealed class NoeWorkflowOperationsTests
{
    [Fact]
    public async Task BotRulesRequireAnOwnerAndUseTheThreadProject()
    {
        var bot = Substitute.For<INoeBotIntelligenceService>();
        using var services = new ServiceCollection().AddSingleton(bot).BuildServiceProvider();
        var catalog = new NoeToolCatalog(services);
        var workspace = new WorkspaceId("workspace");
        var project = new ProjectId("project");
        var viewer = new ViewerContext(new("user"), "User", "user", workspace, WorkspaceRole.Owner);
        var context = new NoeToolContext(workspace, project, new("thread"), true,
            _ => Task.FromResult<ViewerContext?>(viewer), _ => Task.CompletedTask);
        using var input = JsonDocument.Parse("""
            {"name":"bot.rules.add","arguments":{"rule":"Run tests."}}
            """);
        using var crossProject = JsonDocument.Parse("""
            {"name":"bot.rules.add","arguments":{"rule":"Run tests.","projectId":"other"}}
            """);

        Assert.Equal("""{"error":"invalid_arguments"}""",
            await catalog.InvokeAsync(context, "execute_tool", crossProject.RootElement, default));
        Assert.Equal("""{"error":"forbidden"}""", await catalog.InvokeAsync(context with
        {
            AuthorizeAsync = _ => Task.FromResult<ViewerContext?>(viewer with { Role = WorkspaceRole.Collaborator })
        }, "execute_tool", input.RootElement, default));
        Assert.Equal("""{"error":"unknown_action"}""",
            await catalog.InvokeAsync(context with { AllowWrites = false }, "execute_tool", input.RootElement, default));
        await bot.DidNotReceiveWithAnyArgs().AddRuleAsync(default!, default, default!, default);

        await catalog.InvokeAsync(context, "execute_tool", input.RootElement, default);
        await bot.Received(1).AddRuleAsync(viewer, project, new("Run tests."), default);
    }

    [Fact]
    public async Task ABotCanReadASkillInPartsAndGetsTheReasonWhenItCannot()
    {
        var bot = Substitute.For<INoeBotIntelligenceService>();
        using var services = new ServiceCollection().AddSingleton(bot).BuildServiceProvider();
        var catalog = new NoeToolCatalog(services);
        var workspace = new WorkspaceId("workspace");
        var viewer = new ViewerContext(new("user"), "User", "user", workspace, WorkspaceRole.Collaborator);
        var context = new NoeToolContext(workspace, new("project"), new("thread"), false,
            _ => Task.FromResult<ViewerContext?>(viewer), _ => Task.CompletedTask);
        var text = new string('a', 20_000) + "the end";
        bot.ListSkillsAsync(viewer, new("project"), Arg.Any<CancellationToken>()).Returns(
            [new LearnedSkillSummary("skl", new("project"), "ship-it", "Ship it", "Use to ship", text, null, false, true, 3,
                DateTimeOffset.UnixEpoch, DateTimeOffset.UnixEpoch)]);
        async Task<JsonElement> ReadAsync(object arguments) => JsonDocument.Parse(await catalog.InvokeAsync(context, "execute_tool",
            JsonSerializer.SerializeToElement(new { name = "skills.read", arguments }), default)).RootElement;

        var first = (await ReadAsync(new { slug = "ship-it" })).GetProperty("result");
        Assert.Equal(20_000, first.GetProperty("nextOffset").GetInt32());
        var rest = (await ReadAsync(new { slug = "ship-it", offset = 20_000 })).GetProperty("result");
        Assert.Equal("the end", rest.GetProperty("content").GetString());
        Assert.Equal(JsonValueKind.Null, rest.GetProperty("nextOffset").ValueKind);
        Assert.Equal("skill_not_found", (await ReadAsync(new { slug = "nope" })).GetProperty("error").GetString());
    }
}
