# Where work runs

THE WORK MUST NEVER RUN INSIDE OF THE NOE COORDINATION SERVER AND BRAIN THAT IS A MUST!

# Testing

Use mocks and recorded responses for automated provider tests. For any live model test, including manual UI checks, smoke scripts, benchmarks, and delegated QA, explicitly select a verified low-tier model before sending a prompt. Run `scripts/live-test-model.sh PROVIDER MODEL` to validate that choice. Use the exact validated model ID for every turn and delegated run. Check the effective selection in Noe before sending when testing in the UI.

If the account does not offer an approved model, skip the live call and report the missing model. Keep the test isolated from saved user and production model settings. See [live model testing](docs/live-model-testing.md).

# Finishing work

When the work is done, committed and deployed, use the `auto-settle-thread` skill to settle the thread. Make it the last step.

Work counts as deployed when the CI run for the pushed commit has passed, `/_noe/version` on Alpha reports that commit or a later one that contains it, and `/_noe/readyz` returns 200. See [deploying to Alpha](docs/deploy-alpha.md). If a push, a CI job or the rollout fails, leave the thread open and report the problem.
