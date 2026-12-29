# Quota inside Ichor

The owner opens the external Quota app in a sandboxed frame at `QUOTA_URL`. Its browser session and preferences belong to that origin. Signing in there does not sign in Ichor's shared reader. Ichor neither reads the frame's document nor forwards keystrokes to it.

Members get no frame, gateway address or account controls. [The member response](../src/quota-member.ts) combines enabled accounts by provider and shows remaining percentages, reset times and reading time. [The shared reader](../src/quota-live.ts) runs independently, by default every two minutes while people look or work, every twenty minutes when idle and sooner after a model reports a limit. Opening Ichor's page does not start a shared reading. Without a usable login, the reader [waits for the owner to sign in](../deploy/tests/quota-idle.ts) without repeatedly scanning quests. The first successful reading restarts the regular schedule.

## What the owner gets

These are **source observations**, from HomeLab `projects/cliproxy-quota-ui` (last change inspected at `eab9035e`). They do not establish which revision is live or what works on a particular browser. The controls come from `quota.html` and `quota-assets/quota.js`. The rows below name the external code and why [Ichor](../src/web/game/quota.tsx) leaves each item out of its own interface.

| Item | External owner app | Why Ichor leaves it out |
|---|---|---|
| Theme switch | Dark, Light and HC. `applyTheme` and saved preferences affect the frame. | Ichor's own pages are always dark. |
| High contrast theme | HC selects the app's high contrast palette. | The frame owns its styles. Ichor has no second host palette. |
| Auto 5m switch | `scheduleTimers` refreshes a visible, signed-in app every five minutes when enabled. The choice persists. | One browser must not change the shared reader's schedule for everyone. |
| Management link | Present in markup but hidden by `tryProxyUnlock` after gateway sign-in. HomeLab `blood/bots/quota.blood` does not serve `/management.html`. | The gateway permits reading quota. Ichor grants no management access. |
| R shortcut | The app's document handles R when focused, outside inputs and textareas, without Ctrl, Meta or Alt. | A global shortcut would intercept typing and commands outside the frame. |
| Failed-account error number | `buildHeadlineCell` shows the HTTP status when known, otherwise ERR. | A provider failure belongs to one private account, separate from Ichor's login status. |
| Failed-account hint | `buildDetailDrawer` uses `quota-core.js`'s `friendlyHttpHint` for 401, 403, 404 and 429. Other failures may lack a hint. | Members cannot repair credentials. Provider diagnostics can disclose account information. |
| Credential file | The drawer shows the credential name, with a fallback if missing. | File names can identify accounts. |
| Auth index | The drawer shows the account's index or `--`. | It selects an individual credential for provider requests. |
| Project ID | The drawer shows the project when returned, for example by Antigravity. | A cloud project identifies the owner's resources. |
| xAI user ID | The drawer shows it when supplied in billing data. | It identifies an individual user. |
| xAI team ID | The drawer shows it when supplied in billing data. | It identifies a billing team. |

In `quota.js`, `init` loads preferences before `tryProxyUnlock` selects `visibleAccounts()`. Enabling Disabled also probes previously skipped accounts, so a reading immediately after toggling proves little about reopening. Antigravity uses Gemini groups for meters. `buildMetaPills` omits the model chips. Model names can still belong in meter labels and details.

## Check the first reading with synthetic accounts

From the Ichor checkout, with Bun, Python 3 and a supported browser installed, run

```sh
export OUT="$(mktemp -d)"
echo "$OUT"
QUOTA_DIR="$HOME/Projects/HomeLab/projects/cliproxy-quota-ui" \
  bun deploy/tests/quota-page.ts
```

Use only local HomeLab assets. The harness starts throwaway Ichor and gateway instances with made-up logins and provider replies. Only the fake gateway adds a frame inspection helper.

1. Check the browser name and the real assets path. With Disabled off, the first list must populate Dan and make zero usage requests for Fay.
2. The harness clicks Disabled, waits for Fay, resets the counters and reopens in the same browser. Look for one account list, one disabled usage request and 80% weekly remaining on Fay. The test inspects the first completed cycle without Refresh or a five-minute wait.
3. Check the Gemini summary request count and Dan's 72% and 64% meters. The test inspects chips in Dan's row only. Compare the browser's `-disabled.png` and `-gemini.png` pictures.
4. Inspect `-failure.png`. The fake gateway fails only Ann's probes with 429 on a separate opening. The harness expands her row and checks the status and rate-limit hint. Never force failures on real accounts or publish real credential drawers.

Without `QUOTA_DIR`, `bun deploy/tests/quota-page.ts` uses a minimal fixture for first navigation, independent frame sign-in and persistence, framing restrictions and member privacy. It cannot verify the external controls or rows. Missing requested assets fail explicitly. Missing browsers or Python are reported as unverified. Even a real-assets pass covers local rendering against synthetic replies only. Live gateway policy, real provider data and physical phone behavior need separate observation.
