# Governing rule

`AGENTS.md` may only be edited or changed with explicit approval from a human. Never modify `AGENTS.md` unilaterally.

# Where work runs

THE WORK MUST NEVER RUN INSIDE OF THE ICHOR COORDINATION SERVER AND BRAIN THAT IS A MUST!

# Testing

There is one test: the end-to-end journey in `journey/`, run with `blood test`. Do not add unit tests, integration tests, mocks, fake models or replayed answers.

The journey starts the real brain and two real agents, one for bots and one for workers, against a fresh TerraScale database. It opens a browser, uses every button, link and field, and checks that each one has its effect. A control that no step uses fails the test, so a new control needs a journey step.

For any live model run (the journey, manual checks, smoke scripts and delegated QA), use only these low-tier models: Claude `haiku`, Codex `gpt-6-luna` and Antigravity `gemini-helium-low`. Run `scripts/live-test-model.sh PROVIDER MODEL` first and use the exact ID that it prints. Check the selection in Ichor before you send a message by hand.

If a sign-in or an approved model is missing, skip the live call and report what is missing. Never use a fake instead. Every test uses its own temporary folder and its own TerraScale database, and deletes both. It never changes saved settings or production data.

# Finishing work

ALWAYS commit and push to `main` automatically when a piece of work is done. Do not wait to be asked. Run the relevant tests first, rebase on the latest `origin/main`, and never force-push.

As soon as the commit is pushed to `main`, use the `auto-settle-thread` skill to settle the thread. Make it the last step. Do not wait for CI or the Alpha rollout. If the push fails, leave the thread open and report the problem.
