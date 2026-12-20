using System.Text.Json;
using Microsoft.Extensions.DependencyInjection;
using Noe.Web.Projections.Live;

namespace Noe.Web.Tests.Live;

public sealed partial class ProjectThreadTreeTests
{
    [Fact]
    public async Task SharedChatToolExcludesPrivateAsidesAndOtherWorkspaces()
    {
        Sql("""
            INSERT INTO app_messages(message_id,thread_id,workspace_id,role,author_name,markdown,kind,status,created_at_ms,updated_at_ms)
            VALUES
                ('private-aside','thr-bot-a','ws-a','user','Owner','private aside','aside','complete',1003,1003),
                ('other-chat','thr-bot-b','ws-b','user','Other','another workspace chat','send','complete',1004,1004)
            """);
        using var provider = new ServiceCollection().AddSingleton(_store).BuildServiceProvider();
        var catalog = new NoeToolCatalog(provider);
        var context = new NoeToolContext(_ownerA.WorkspaceId, _projectA, _botA, false,
            _ => Task.FromResult<Noe.Contracts.Ui.ViewerContext?>(_ownerA), _ => Task.CompletedTask);
        var args = JsonSerializer.SerializeToElement(new { name = "chat.recent" });

        string output = await catalog.InvokeAsync(context, "execute_tool", args, default);
        Assert.Contains("Spawning specialist agents", output, StringComparison.Ordinal);
        Assert.DoesNotContain("private aside", output, StringComparison.Ordinal);

        string foreignThread = await catalog.InvokeAsync(context with { Thread = _botB }, "execute_tool", args, default);
        Assert.DoesNotContain("another workspace chat", foreignThread, StringComparison.Ordinal);
    }
}
