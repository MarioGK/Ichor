# Live model testing

Unit tests, mocks, and recorded-response fakes are banned in Noe. Verification uses real integration tests (`tests/Noe.IntegrationTests`) and end-to-end journey tests (`tests/Noe.JourneyTests`) running the production Noe host with projects `TestA` and `TestB` backed by Claude `haiku` and Codex `gpt-6-luna`.

Before any live model call, verify that the account offers an allowed model, validate its ID with `scripts/live-test-model.sh`, then pass that exact ID to the test. A missing model or missing CLI login blocks the live call rather than falling back to mocks. The script performs no inference and returns the validated model ID on standard output.

| Provider argument | Approved models |
| --- | --- |
| `claude` | `haiku`, `claude-haiku-4-5`, `claude-haiku-5-5` |
| `codex` | `gpt-6-luna`, `gpt-5.4-mini`, `gpt-5.3-codex-spark` |
| `antigravity` | `gemini-2.5-flash`, `gemini-3-flash` |
| `opencode` | `anthropic/claude-haiku-4-5`, `openai/gpt-5.4-mini`, `google/gemini-2.5-flash` |

Use the guard as a separate, checked step so the provider command cannot start after validation fails:

```bash
claude_model=$(scripts/live-test-model.sh claude haiku) || exit $?
codex_model=$(scripts/live-test-model.sh codex gpt-6-luna) || exit $?
```

In Noe, pin `TestA` to `claude` (`haiku`) and `TestB` to `codex` (`gpt-6-luna`), and verify the effective selection before sending. Always run tests against an isolated temporary data directory and temporary Git repositories so saved user and production settings are never modified.

Set `NOE_REQUIRE_LIVE_JOURNEY=1` to fail instead of skipping when local `claude` or `codex` credentials are unavailable.
