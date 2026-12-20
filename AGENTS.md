# Testing

Use mocks and recorded responses for automated provider tests. For any live model test, including manual UI checks, smoke scripts, benchmarks, and delegated QA, explicitly select a verified low-tier model before sending a prompt. Run `scripts/live-test-model.sh PROVIDER MODEL` to validate that choice. Use the exact validated model ID for every turn and delegated run. Check the effective selection in Noe before sending when testing in the UI.

If the account does not offer an approved model, skip the live call and report the missing model. Keep the test isolated from saved user and production model settings. See [live model testing](docs/live-model-testing.md).
