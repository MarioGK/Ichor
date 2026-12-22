using System.Text.Json;
using Microsoft.Extensions.DependencyInjection;
using Noe.Contracts.Ui;
using Noe.Primitives;

namespace Noe.Web.Projections.Live;

public sealed partial class NoeToolCatalog
{
    /// <summary>Asking changes nothing in the project, so a planning turn can do it too. Workers report to their bot instead.</summary>
    private static bool HasUser(IServiceProvider sp, NoeToolContext context) =>
        context.Command is not null && sp.GetService<LiveUserRequests>() is not null &&
        sp.GetRequiredService<SqliteLiveWorkspaceStore>().Read(db => db.Thread(context.Thread.Value, context.Workspace)?.Kind) == ThreadKind.Bot;

    private static IEnumerable<OperationDescriptor> CreateUserOperations()
    {
        yield return new("user.ask", "Ask the user a question that only they can decide. Offer options when there are clear choices, best first. They can always answer in their own words. " +
            "Find out everything else yourself.",
            """
            {"type":"object","properties":{"question":{"type":"string","minLength":1,"maxLength":200},"details":{"type":"string","maxLength":4000},"options":{"type":"array","maxItems":6,"items":{"type":"string","minLength":1,"maxLength":120}},"urgent":{"type":"boolean"}},"required":["question"]}
            """, false, HasUser,
            static async (sp, context, viewer, args, ct) => await sp.GetRequiredService<LiveUserRequests>().AskAsync(viewer, context,
                OneLine(Text(args, "question")!), Text(args, "details"),
                args.TryGetProperty("options", out var options) ? [.. options.EnumerateArray().Select(o => OneLine(o.GetString()!)).Where(o => o.Length > 0).Distinct()] : [],
                args.TryGetProperty("urgent", out var urgent) && urgent.GetBoolean(), ct));

        yield return new("user.secret", "Ask the user for a token, password or key. They enter it on a private form and you never see it. Never ask for one in the chat.",
            """
            {"type":"object","properties":{"name":{"type":"string","minLength":1,"maxLength":128},"reason":{"type":"string","minLength":1,"maxLength":1000}},"required":["name","reason"]}
            """, false, HasUser,
            static async (sp, context, viewer, args, ct) => await sp.GetRequiredService<LiveUserRequests>().AskForSecretAsync(viewer, context,
                Text(args, "name")!, Text(args, "reason")!, ct));

        yield return new("secrets.list", "List the names of this project's secrets. Name them in the secrets argument of run_command to use them there.", EmptyObjectSchema, false,
            static (sp, _) => sp.GetService<ProjectSecrets>() is { IsAvailable: true },
            static async (sp, context, _, _, ct) => (await sp.GetRequiredService<ProjectSecrets>().ListAsync(context.Project, ct)).Select(s => new { s.Name, s.UpdatedAt }));
    }

    private static string OneLine(string text) => string.Join(' ', text.Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries));
}
