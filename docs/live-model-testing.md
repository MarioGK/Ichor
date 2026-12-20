# Live model testing

Use simulated providers or recorded responses for automated tests. For a live provider smoke test, verify that the account offers an allowed model, validate its ID with `scripts/live-test-model.sh`, then pass that exact ID to the test. A missing model blocks the live call. The script performs no inference and returns the validated model ID on standard output.

| Provider argument | Example approved model |
| --- | --- |
| `codex` | `gpt-5.4-mini` |
| `claude` | `claude-haiku-5-5` |
| `antigravity` | `gemini-2.5-flash` |
| `opencode` | `anthropic/claude-haiku-4-5` |

Use the guard as a separate, checked step so the provider command cannot start after validation fails.

```bash
noe_test_model=$(scripts/live-test-model.sh codex gpt-5.4-mini) || exit $?
codex exec --model "$noe_test_model" "Reply with NOE_OK."
```

In Noe, select the approved model for the test turn and check that the picker shows it before sending. Configure test delegation to use an approved model as well. Use an isolated test thread or workspace and preserve saved account defaults. The Agent 37 and NetBird live smoke tests exercise infrastructure without sending model prompts.
