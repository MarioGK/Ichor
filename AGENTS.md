# Governing rule

`AGENTS.md` may only be edited or changed with explicit approval from a human. Never modify `AGENTS.md` unilaterally.

# Where work runs

THE WORK MUST NEVER RUN INSIDE OF THE NOE COORDINATION SERVER AND BRAIN THAT IS A MUST!

# Testing

Unit tests are banned. Do not add, keep, or recreate unit test projects, isolated component tests, mock-based tests, fake-LLM tests, or recorded-response replay tests.

Only two test suites are allowed:

1. **Integration tests (`tests/Noe.IntegrationTests`)**: Boot the real production Noe host (real Kestrel HTTP, SignalR, SQLite databases, Git repositories, native agents, auth/sessions, soul/workboard/files/git) with projects `TestA` and `TestB` and providers configured for `haiku` (`claude`) and `gpt-6-luna` (`codex`).
2. **Journey tests (`tests/Noe.JourneyTests`)**: End-to-end journeys exercising `TestA` (Claude `haiku`) and `TestB` (Codex `gpt-6-luna`) together across real turns, file/git edits, peer bot messaging between `TestA` and `TestB`, worker delegation, soul/rules/skills/routines, plan mode, and server restart persistence.

For any live model run (including journey tests, manual UI checks, smoke scripts, and delegated QA), explicitly select a verified low-tier model before sending a prompt. Run `scripts/live-test-model.sh PROVIDER MODEL` to validate that choice (`claude haiku`, `codex gpt-6-luna`). Use the exact validated model ID for every turn and delegated run. Check the effective selection in Noe before sending when testing in the UI.

If the environment does not have signed-in CLI credentials or an approved model, skip the live model call honestly and report the missing model/credentials—never substitute mocks or fake providers. Keep every test isolated in a temporary data directory so saved user and production settings are never modified. See [live model testing](docs/live-model-testing.md).

# Finishing work

ALWAYS commit and push to `main` automatically when a piece of work is done. Do not wait to be asked. Run the relevant tests first, rebase on the latest `origin/main`, and never force-push.

When the work is done, committed and deployed, use the `auto-settle-thread` skill to settle the thread. Make it the last step.

Work counts as deployed when the CI run for the pushed commit has passed, `/_noe/version` on Alpha reports that commit or a later one that contains it, and `/_noe/readyz` returns 200. See [deploying to Alpha](docs/deploy-alpha.md). If a push, a CI job or the rollout fails, leave the thread open and report the problem.
