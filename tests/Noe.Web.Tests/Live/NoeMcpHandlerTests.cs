using System.Text.Json;
using Microsoft.Extensions.DependencyInjection;
using Noe.Contracts.Ui;
using Noe.Primitives;
using Noe.Web.Projections.Live;

namespace Noe.Web.Tests.Live;

public sealed class NoeMcpHandlerTests
{
    [Fact]
    public async Task ListAdvertisesOnlyThreeToolsAndNotificationsAreQuiet()
    {
        using var services = new ServiceCollection().BuildServiceProvider();
        var handler = new NoeMcpHandler(new(services));
        var context = Context(new("team"));
        using var request = JsonDocument.Parse("""{"jsonrpc":"2.0","id":7,"method":"tools/list"}""");
        var value = JsonSerializer.SerializeToElement(await handler.HandleAsync(context, request.RootElement, default));
        Assert.Equal(7, value.GetProperty("id").GetInt32());
        var tools = value.GetProperty("result").GetProperty("tools");
        Assert.Equal(new[] { "search_tool", "explain_tool", "execute_tool" },
            tools.EnumerateArray().Select(tool => tool.GetProperty("name").GetString()));
        using var notification = JsonDocument.Parse("""{"jsonrpc":"2.0","method":"notifications/initialized"}""");
        Assert.Null(await handler.HandleAsync(context, notification.RootElement, default));
    }

    [Fact]
    public async Task MismatchedWorkspaceCannotSearchOrExecute()
    {
        using var services = new ServiceCollection().BuildServiceProvider();
        var catalog = new NoeToolCatalog(services);
        var context = Context(new("other"));
        Assert.Equal("""{"error":"forbidden"}""", await catalog.InvokeAsync(context, "search_tool", default, default));
        using var arguments = JsonDocument.Parse("""{"name":"threads.list"}""");
        Assert.Equal("""{"error":"forbidden"}""", await catalog.InvokeAsync(context, "execute_tool", arguments.RootElement, default));
    }

    private static NoeToolContext Context(WorkspaceId authorizedWorkspace) => new(
        new("team"), new("project"), new("thread"), false,
        _ => Task.FromResult<ViewerContext?>(new(new("user"), "User", "user", authorizedWorkspace, WorkspaceRole.Viewer)),
        _ => throw new UnauthorizedAccessException());
}
