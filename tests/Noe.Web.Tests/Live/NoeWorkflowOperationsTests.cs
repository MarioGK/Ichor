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
}
