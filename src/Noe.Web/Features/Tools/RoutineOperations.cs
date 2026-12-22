using System.Globalization;
using System.Text.Json;
using Microsoft.Extensions.DependencyInjection;
using Noe.Abstractions.Ui;
using Noe.Contracts.Ui;

namespace Noe.Web.Projections.Live;

public sealed partial class NoeToolCatalog
{
    private static IEnumerable<OperationDescriptor> CreateRoutineOperations()
    {
        const string routineId = """{"type":"object","properties":{"routineId":{"type":"string","minLength":1,"maxLength":256}},"required":["routineId"]}""";

        yield return new("routines.list", "List the current project's routines (scheduled and automatic work, reminders), with the current time and the user's time zone.",
            EmptyObjectSchema, false, HasBotIntelligence,
            static async (sp, context, viewer, _, ct) =>
            {
                var intel = sp.GetRequiredService<INoeBotIntelligenceService>();
                var routines = await intel.ListRoutinesAsync(viewer, context.Project, ct);
                return new
                {
                    now = DateTimeOffset.UtcNow,
                    timeZone = Zone(sp, viewer),
                    routines = routines.Take(50).Select(DescribeRoutine)
                };
            });

        yield return new("routines.save",
            "Create a routine: work that the bot does by itself later, on a schedule or after something happens. Also for reminders. With routineId, change that routine; fields you leave out stay. " +
            "Give at most one of cron, everyMinutes, at, inMinutes and on. Without any, it only runs on request. " +
            "cron has five fields in timeZone (an IANA name, by default the user's). at is an ISO 8601 time with its offset, for one run. on=idle waits for idleMinutes without activity. " +
            "Each run starts a new turn with only the instruction, so write it complete. It works in the bot's chat, or with newAgent in an agent of its own.",
            $$$"""
            {"type":"object","properties":{
              "routineId":{"type":"string","minLength":1,"maxLength":256},
              "name":{"type":"string","minLength":1,"maxLength":120},
              "description":{"type":"string","maxLength":1000},
              "instruction":{"type":"string","minLength":1,"maxLength":32000},
              "cron":{"type":"string","minLength":1,"maxLength":120},
              "timeZone":{"type":"string","minLength":1,"maxLength":64},
              "everyMinutes":{"type":"integer","minimum":{{{LiveRoutineStore.MinIntervalMinutes}}},"maximum":{{{LiveRoutineStore.MaxIntervalMinutes}}}},
              "at":{"type":"string","minLength":1,"maxLength":40},
              "inMinutes":{"type":"integer","minimum":1,"maximum":{{{LiveRoutineStore.MaxIntervalMinutes}}}},
              "on":{"type":"string","enum":["request","reply","agent","idle"]},
              "idleMinutes":{"type":"integer","minimum":1,"maximum":10080},
              "newAgent":{"type":"boolean"},
              "enabled":{"type":"boolean"}
            }}
            """, true, HasBotIntelligence,
            static async (sp, context, viewer, args, ct) =>
            {
                RequireWorkflowOwner(viewer);
                var intel = sp.GetRequiredService<INoeBotIntelligenceService>();
                var routines = await intel.ListRoutinesAsync(viewer, context.Project, ct);
                string? id = Text(args, "routineId");
                var old = routines.SingleOrDefault(r => r.RoutineId == id);
                if (id is not null && old is null) throw new BotIntelligenceException("routine_not_found", 404);
                // A model that repeats a call would otherwise create the routine twice.
                if (id is null && routines.FirstOrDefault(r => r.Name.Equals(Text(args, "name")?.Trim(), StringComparison.OrdinalIgnoreCase)) is { } same)
                    throw new BotIntelligenceException($"name_already_used_by_routine_{same.RoutineId}", 409);
                var (kind, schedule) = Schedule(args, () => Zone(sp, viewer)) ?? (old?.TriggerKind ?? RoutineTriggerKind.Manual, old?.ScheduleExpression);
                return DescribeRoutine(await intel.SaveRoutineAsync(viewer, context.Project, new(
                    Text(args, "name") ?? old?.Name ?? throw new BotIntelligenceException("name_required"),
                    Text(args, "description") ?? old?.Description ?? "",
                    kind, schedule,
                    Text(args, "instruction") ?? old?.InstructionMarkdown ?? throw new BotIntelligenceException("instruction_required"),
                    AutoLearnSkills: old?.AutoLearnSkills ?? false,
                    Enabled: Flag(args, "enabled") ?? old?.Enabled ?? true,
                    InAgent: Flag(args, "newAgent") ?? old?.InAgent ?? false), old?.RoutineId, ct));
            });

        yield return new("routines.delete", "Delete a routine and its history. To pause it, save it with enabled=false.", routineId, true, HasBotIntelligence,
            static async (sp, context, viewer, args, ct) =>
            {
                RequireWorkflowOwner(viewer);
                return new { deleted = await sp.GetRequiredService<INoeBotIntelligenceService>().DeleteRoutineAsync(viewer, context.Project, Text(args, "routineId")!, ct) };
            });

        yield return new("routines.run", "Run an existing routine once. It starts when the bot is free, at the earliest after this turn.", routineId, true, HasBotIntelligence,
            static async (sp, context, viewer, args, ct) =>
            {
                RequireWorkflowOwner(viewer);
                // Two routines that run each other would never stop.
                if (context.Command is { } turn && LiveRoutineRuns.IsAutomatic(sp.GetRequiredService<SqliteLiveWorkspaceStore>(), context.Thread, turn.Value))
                    throw new BotIntelligenceException("only_a_user_request_can_run_a_routine", 409);
                return await sp.GetRequiredService<INoeBotIntelligenceService>().RunRoutineNowAsync(viewer, context.Project, Text(args, "routineId")!, ct) is { } ran
                    ? DescribeRoutine(ran) : throw new BotIntelligenceException("routine_not_found", 404);
            });

        yield return new("routines.runs", "Read the latest runs of a routine and their results.", routineId, false, HasBotIntelligence,
            static async (sp, context, viewer, args, ct) => (await sp.GetRequiredService<INoeBotIntelligenceService>()
                .ListRoutineRunsAsync(viewer, context.Project, Text(args, "routineId")!, 10, ct)).Select(static run => new
                {
                    run.State, run.Trigger, run.CreatedAt, run.FinishedAt, threadId = run.ThreadId?.Value, run.Outcome
                }));
    }

    private static object DescribeRoutine(BotRoutineSummary routine) => new
    {
        routine.RoutineId, routine.Name, trigger = routine.TriggerKind.ToString(), schedule = routine.ScheduleExpression, routine.Enabled,
        routine.NextRunAt, newAgent = routine.InAgent, routine.LastRunAt,
        lastOutcome = routine.LastOutcome is { } outcome ? RuleIntentDetector.Truncate(outcome, 200) : null,
        instruction = RuleIntentDetector.Truncate(routine.InstructionMarkdown, 300)
    };

    private static string? Zone(IServiceProvider sp, ViewerContext viewer) =>
        sp.GetService<LiveRoutineStore>()?.UserZone(viewer.WorkspaceId, viewer.UserId);

    private static (RoutineTriggerKind Kind, string? Schedule)? Schedule(JsonElement args, Func<string?> userZone)
    {
        List<(RoutineTriggerKind, string?)> found = [];
        if (Text(args, "cron") is { } cron)
            found.Add((RoutineTriggerKind.Cron, cron.StartsWith("TZ=", StringComparison.OrdinalIgnoreCase) || (Text(args, "timeZone") ?? userZone()) is not { } zone ? cron : $"TZ={zone} {cron}"));
        if (args.TryGetProperty("everyMinutes", out var every)) found.Add((RoutineTriggerKind.Interval, every.GetInt64().ToString(CultureInfo.InvariantCulture)));
        if (Text(args, "at") is { } at) found.Add((RoutineTriggerKind.Once, at));
        if (args.TryGetProperty("inMinutes", out var wait)) found.Add((RoutineTriggerKind.Once, LiveRoutineStore.FormatTime(DateTimeOffset.UtcNow.AddMinutes(wait.GetInt64()))));
        if (Text(args, "on") is { } on)
            found.Add(on switch
            {
                "reply" => (RoutineTriggerKind.OnTurnComplete, null),
                "agent" => (RoutineTriggerKind.OnWorkerComplete, null),
                "idle" => (RoutineTriggerKind.Idle, args.TryGetProperty("idleMinutes", out var idle) ? idle.GetInt64().ToString(CultureInfo.InvariantCulture) : null),
                _ => (RoutineTriggerKind.Manual, null)
            });
        return found.Count switch
        {
            0 => null,
            1 => found[0],
            _ => throw new BotIntelligenceException("give_only_one_schedule")
        };
    }

    private static bool? Flag(JsonElement args, string name) => args.TryGetProperty(name, out var value) ? value.GetBoolean() : null;
}
