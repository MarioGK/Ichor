# The journey

The one test of Noe. It opens a real browser and does what a person does, against the real brain, two real agents and
its own TerraScale database.

## Run it

```sh
journey/run.sh
```

This is `blood test journey` with a longer limit. Blood stops a test after 30 seconds by default, and then nothing can
clean up: the database stays until a later run deletes it.

| It needs | Where it looks |
|---|---|
| Chromium or Chrome | `CHROME`, then the Playwright folder, then the usual places |
| Caddy, `blood`, `git` | `PATH` |
| `age` and `age-keygen` | `PATH`. Without them the steps with secrets are reported as missing |
| The TerraScale key | `~/.config/noe/terrascale.header` |
| The key of Agent 37, for one machine that costs less than a cent | `~/.config/noe/agent37.header`. Without it that step is reported as missing |
| CLIProxyAPI | `run.sh` fetches the pinned version on Linux. Without it the steps with accounts are reported as missing |
| Sign-ins of the providers | Your home folder. They are only read, and the copy has no refresh token |

`NOE_SKIP_MODELS=1` runs without models. Steps that need one are then reported as missing.

The report is printed and written to `out/journey/report.txt`. Pictures of every page in both sizes are next to it.

### Agent tools

`journey/run.sh tools delegate peers far noes` exercises agent calls across threads and workers. Use
`NOE_TOOLS_PROVIDER=antigravity` to run the provider-independent steps with the approved Antigravity model.
The Claude helper and cross-provider steps still need Haiku. The browser and MCP parts cover recording and bot tools.

The tools part starts a disposable Forgejo on loopback for pull requests. On Linux, `run.sh` downloads the pinned
binary and checks its checksum. Two other steps need explicitly designated test resources:

- `NOE_TEST_GITHUB_REPO` (`owner/name`), `NOE_TEST_GITHUB_TOKEN`, `NOE_TEST_GITHUB_CI_PULL` (number) and
  `NOE_TEST_GITHUB_CI_CHECK` (exact job name) select a failed GitHub Actions job. The step reads the end of its log
  and **reruns the job**. Use a disposable repository and a token scoped to that repository alone.

When a resource is absent, the journey reports the corresponding step as missing.

The `projectx` check for `repo_status` reads a disposable public `NOE_TEST_GITHUB_REPO` without credentials.
`NOE_TEST_GITHUB_FAILED_SHA` names a commit with compiler and failed-test annotations. `NOE_TEST_GITHUB_DEPLOYED_SHA`
names a different commit with a successful check and `deploy/` status. Use full commit IDs reachable from branches.

The `projectx` publishing steps require a dedicated `NOE_TEST_GITHUB_PUBLISH_USER` that owns the test repository
and a `NOE_TEST_GITHUB_TOKEN` for that account. These steps create three private repositories with random names
starting with `noe-journey-` and leave them in the disposable account. The account switch also requires
`NOE_TEST_GITHUB_SECOND_USER` and `NOE_TEST_GITHUB_SECOND_TOKEN`. Never use a personal account for these steps.

### Pull requests

`journey/run.sh pulls pullread pullcode pullguide pullhub pullroute` runs the list, conversation, reviews, guides, GitHub and linked Noe
steps. Forgejo and Gitea run on loopback with new users and repositories for each part. The GitHub and GitLab public
steps only read. For GitHub writes, use `NOE_TEST_GITHUB_REPO` and `NOE_TEST_GITHUB_TOKEN` only for a disposable
test repository. The journey makes a branch, comments on and reviews a pull request, closes it and deletes the branch.
The closed pull request stays on GitHub. `NOE_TEST_GITHUB_APP_CLIENT` and `NOE_TEST_GITHUB_APP_SLUG` select a
separate GitHub App with Device Flow enabled. The journey requests and cancels a code. Approval needs a person.
With `NOE_TEST_GITHUB_APP_APPROVAL=yes` it waits up to five minutes for approval by the test account instead.
`NOE_TEST_GITHUB_ARTIFACT_PULL` selects a pull request with HTML and Markdown artifacts. Publishing requires both
`NOE_TEST_GITHUB_PUBLISH_USER` (the owner of the disposable repository) and `NOE_TEST_GITHUB_PUBLISH_ORG`.
This creates two private `noe-journey-…` repositories in those dedicated test spaces. They remain there after the run.

## Add a feature

The journey has parts, listed in `steps.blood`. Each part has its own browser, brain, agents and database, and all of
them run at the same time. Add steps to `steps_<part>.blood` where the feature belongs. A part makes everything it needs.

```blood
pub fn note_steps(mut b: Browser, mut w: World) needs { Drive } fails { Fault } {
    b.step("Write a note")?
    b.click_for("side.notes", .Page("/notes"))?
    b.look("notes")?
    b.fill("note.text", "Buy milk")?
    b.click_for("note.save", .Text("Buy milk"))?
}
```

A step ends when the next one starts. If it fails, the rest of the feature is left out and the next feature goes on.

- Controls are named by `data-c`. The same control in many rows has one name. `pick` takes the row that has a text.
- `click` wants any change: an address, the page outside the control, a request or a dialog. `click_for` wants the one
  you name: `Page`, `Text`, `Gone` or `Sends`. Prefer it.
- `open_settings`, `open_panel`, `close_panel` and `open_missions` in `steps_navigation.blood` lead to pages that are not in the menu.
  `enter` starts with the right panel closed.
- There are no pauses. Every function waits for its condition, up to a limit.
- `fill`, `choose` and `set_time` change a field. It counts as used once a request carries it or the page reacts.
- `look` checks the page at 1280 and 390 pixels and takes the pictures. Call it once for each page, menu and dialog.
- `allow_status(404)` permits one status that a step causes on purpose.
- `w.model(.Claude)?` gives the cheap model of a provider, or reports the step as missing.
- `w.restart_brain()?` restarts the brain on the same port. `w.stop_brain()?` leaves it off until `w.start_brain()?`.
- `w.brain_env = ["NAME=value"]` gives the brain another setting from its next start.
- `w.start_accounts()?` starts the accounts with the script that beta uses. They are empty and stay empty: a step goes to the
  link of a provider and no further.
- `w.stop_workers()?` ends the server for work as if its machine was gone, and `w.start_workers()?` brings it back.
- `w.write_threads(list)?` puts threads into the database while the brain is stopped, for what would take days.
- `drag(control, row, onto)` drags a control from the row with one text to the row with another.
- `w.places_with(text)?` finds a text in the log, the journal and the database, for what must never be there.

## The benchmark

`features.tsv` lists every feature of T3 Code and of the old Noe, with what exactly happens. The journey counts how many of
them it really used, and prints the score. The whole list with yes and NO is in `out/journey/benchmark.txt`.

- After a step saw the effect of a feature, it says `b.proves("t3.threads.snooze.until")`. That counts only when the whole
  step passes. Say it only when everything in the fourth column of the list happened, not when a page opened.
- `open` is not built yet. `proven` has a step: a full run in which it is not proven any more fails. `native` is impossible
  in a browser, and `dead` never worked in the old Noe either. `dropped` is what the
  owner does not want. These three are not counted.
- `NOE_BENCHMARK=full journey/run.sh` passes only when every counted feature is proven.

## Texts without a translation

Every `look` collects the texts of Noe itself. The end of the run writes those without a translation to
`out/journey/texts.txt`, and `scripts/translate.py` fills the gaps. It is a list and no mistake: a missing text is English.

## What fails

- A console error, an exception, a failed request, or a status from 400 up. It counts for the step where it happens.
- A control that no step used, and a control without `data-c`. Links inside `.md` are content and need no name.
- A page wider than the window, cut text without an ellipsis, controls that overlap, are smaller than 24 pixels or are
  smaller than their content, and text with a contrast under 4.5 (3 for large text).

`samples.blood` has one page for each of these mistakes. The journey starts with them, so a driver that stops seeing a
mistake fails too.

## What it leaves

Nothing but `out/journey`. If a run is killed, its programs end with it. Its database stays, and a run at least two
hours later deletes it. Only names like `test_0123456789ab` are deleted, because other `test_` databases can be
somebody's work.
