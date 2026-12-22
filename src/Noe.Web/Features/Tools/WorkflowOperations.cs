using Microsoft.Extensions.DependencyInjection;
using Noe.Abstractions.Ui;
using Noe.Contracts.Ui;
using Noe.Primitives;

namespace Noe.Web.Projections.Live;

public sealed partial class NoeToolCatalog
{
    private static bool HasBotIntelligence(IServiceProvider sp, NoeToolContext _) =>
        sp.GetService<INoeBotIntelligenceService>() is not null;

    private static IEnumerable<OperationDescriptor> CreateWorkflowOperations()
    {
        yield return new("bot.instructions.set", "Replace the current project's bot instructions.",
            """
            {"type":"object","properties":{"instructions":{"type":"string","maxLength":8000}},"required":["instructions"]}
            """, true, HasBotIntelligence,
            static async (sp, context, viewer, args, ct) =>
            {
                RequireWorkflowOwner(viewer);
                return await sp.GetRequiredService<INoeBotIntelligenceService>().UpdateSoulAsync(viewer, context.Project,
                    new(InstructionsMarkdown: Text(args, "instructions")!), ct);
            });

        yield return new("bot.rules.add", "Add a rule to the current project's bot.",
            """
            {"type":"object","properties":{"rule":{"type":"string","minLength":1,"maxLength":2000},"trigger":{"type":"string","maxLength":200}},"required":["rule"]}
            """, true, HasBotIntelligence,
            static async (sp, context, viewer, args, ct) =>
            {
                RequireWorkflowOwner(viewer);
                return await sp.GetRequiredService<INoeBotIntelligenceService>().AddRuleAsync(viewer, context.Project,
                    new(Text(args, "rule")!, Text(args, "trigger")), ct);
            });

        yield return new("skills.save", "Create a skill in the current project, or replace the one with this slug. To improve a skill, read it with skills.read first and send the complete new text.",
            """
            {"type":"object","properties":{"slug":{"type":"string","minLength":1,"maxLength":64},"name":{"type":"string","minLength":1,"maxLength":120},"description":{"type":"string","maxLength":1000},"content":{"type":"string","minLength":1,"maxLength":32000}},"required":["slug","name","description","content"]}
            """, true, HasBotIntelligence,
            static async (sp, context, viewer, args, ct) =>
            {
                RequireWorkflowOwner(viewer);
                var skill = await sp.GetRequiredService<INoeBotIntelligenceService>().SaveSkillAsync(viewer, context.Project,
                    new(Text(args, "slug")!, Text(args, "name")!, Text(args, "description")!, Text(args, "content")!), ct);
                return new { skill.Slug, skill.Name, skill.Description, skill.Revision, skill.Enabled };
            });

        yield return new("routines.run", "Run an existing routine in the current project once.",
            """
            {"type":"object","properties":{"routineId":{"type":"string","minLength":1,"maxLength":256}},"required":["routineId"]}
            """, true, HasBotIntelligence,
            static async (sp, context, viewer, args, ct) =>
            {
                RequireWorkflowOwner(viewer);
                return await sp.GetRequiredService<INoeBotIntelligenceService>().RunRoutineNowAsync(viewer, context.Project, Text(args, "routineId")!, ct);
            });
    }

    private static void RequireWorkflowOwner(ViewerContext viewer)
    {
        if (viewer.Role != WorkspaceRole.Owner)
            throw new UnauthorizedAccessException();
    }
}
