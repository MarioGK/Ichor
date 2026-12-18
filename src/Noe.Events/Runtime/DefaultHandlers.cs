namespace Noe.Events.Runtime;

/// <summary>
/// The built-in <c>@noe/events</c> handlers. <see cref="DefaultPrFlow"/> is the executable default PR flow of plan §16.7
/// (and <c>docs/events-cookbook.md</c> Recipe 1): valid TypeScript <b>and</b> valid ES2022, so it runs unchanged under
/// the facade.
/// </summary>
public static class DefaultHandlers
{
    /// <summary>The handler name declared in <see cref="DefaultPrFlow"/>'s <c>meta</c>.</summary>
    public const string DefaultPrFlowName = "default-pr-flow";

    /// <summary>The five-handler default PR flow.</summary>
    public const string DefaultPrFlow = """
import { on, emit, bot, specialist, gates, merge } from "@noe/events";

export const meta = {
  name: "default-pr-flow",
  version: 3,
  capabilities: [
    "gates.run",
    "dispatch:qa",
    "dispatch:review",
    "dispatch:coding",
    "merge.request",
    "bot.postSummary",
    "bot.askUser",
    "emit:custom.release.*",
  ],
};

// Dispatch only. The trusted C# VerificationRound reducer joins gates, QA, Review and external CI (§17.2).
on("pr.created", { filter: { "/payload/draft": false } }, async (ctx) => {
  const { prNumber, headSha, baseSha } = ctx.event.payload;
  await Promise.all([
    gates.run({ prNumber, headSha, baseSha, stepKey: "gates" }),
    specialist.dispatch({ role: "qa", prNumber, headSha, stepKey: "qa" }),
    specialist.dispatch({ role: "review", prNumber, headSha, angles: ["bugs", "security", "tests"], stepKey: "review" }),
  ]);
});

on("pr.checks_failed", { routing: "react" }, async (ctx) => {
  const { prNumber, headSha, failedChecks } = ctx.event.payload;
  await specialist.dispatch({ role: "coding", prNumber, reason: "checks_failed", failedChecks, stepKey: `fix-${headSha}` });
});

// A request only: the merge service re-validates the authoritative round and holds the credential (§17.4).
on("proof_of_work.verified", async (ctx) => {
  const { prNumber, headSha, roundKey } = ctx.event.payload;
  await merge.request({ prNumber, expectedHeadSha: headSha, roundKey, method: "squash", stepKey: `merge-${roundKey}` });
});

on("pr.merged", { filter: { "/payload/baseRef": "main" } }, async (ctx) => {
  const { prNumber, mergeSha } = ctx.event.payload;
  await emit({ type: "custom.release.candidate", payload: { prNumber, mergeSha }, stepKey: "release-candidate" });
  await bot.postSummary({ text: `Auto-merged PR #${prNumber} (\`${mergeSha.slice(0, 7)}\`).`, stepKey: "summary" });
});

on("branch.checks_failed", { filter: { "/payload/branch": "main" } }, async (ctx) => {
  const { headSha } = ctx.event.payload;
  await bot.askUser({
    title: `main CI failed on ${headSha.slice(0, 7)}`,
    options: ["Open revert PR", "Dispatch Coding to hotfix", "Ignore"],
    urgent: true,
    stepKey: `main-red-${headSha}`,
  });
});
""";
}
