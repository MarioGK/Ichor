using System.Text.Json;
using Microsoft.Extensions.DependencyInjection;
using Noe.Abstractions.Ui;
using Noe.Contracts.Ui;
using Noe.Web.Projections.Live;
using NSubstitute;

namespace Noe.Web.Tests.Live;

public sealed partial class ProjectThreadTreeTests
{
    [Fact]
    public async Task ModelToolUsesCurrentWorkspaceAndHidesSettingsWritesInReadOnlyMode()
    {
        var teams = Substitute.For<INoeTeamSubscriptionService>();
        TeamModelOptionDto model = new("codex", "auto", "Codex default", true, true, false);
        teams.GetTeamCatalogAsync(_ownerA, Arg.Any<CancellationToken>())
            .Returns(new TeamModelCatalogSnapshot(_ownerA.WorkspaceId, "Noe", model.ProviderKey, model.ModelId,
                null, null, [], [model], 1));
        using var provider = new ServiceCollection()
            .AddSingleton(_store)
            .AddSingleton(teams)
            .AddSingleton(new LiveWorkspaceMutator(_store))
            .BuildServiceProvider();
        var catalog = new NoeToolCatalog(provider);
        var context = new NoeToolContext(_ownerA.WorkspaceId, _projectA, _botA, false,
            _ => Task.FromResult<ViewerContext?>(_ownerA), _ => Task.CompletedTask);

        var list = JsonSerializer.SerializeToElement(new { name = "models.list" });
        Assert.Contains("Codex default", await catalog.InvokeAsync(context, "execute_tool", list, default),
            StringComparison.Ordinal);
        Assert.DoesNotContain("Codex default", await catalog.InvokeAsync(context with { Workspace = _ownerB.WorkspaceId },
            "execute_tool", list, default), StringComparison.Ordinal);

        var write = JsonSerializer.SerializeToElement(new
        {
            name = "model.set",
            arguments = new { provider = "codex", model = "auto", effort = "high" }
        });
        Assert.Contains("unknown_action", await catalog.InvokeAsync(context, "execute_tool", write, default),
            StringComparison.Ordinal);
        Assert.Null(provider.GetRequiredService<LiveWorkspaceMutator>().ReadBotModel(_ownerA.WorkspaceId, _botA));
    }
}
