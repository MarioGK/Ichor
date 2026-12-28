# Working on Ichor

Ichor is the easiest and most fun way to get real work done: it feels like playing a game, while something that matters is delivered. Every part must make the work quicker, clearer or easier. What is only decoration, or costs an extra tap, stays out.

Where new code goes, so that quests do not meet in the same file, is in `docs/design.md`: read it before you write code. How it is built is in `README.md`. Bun, TypeScript and React, no build step. How the pages look, and where they are, is in `docs/ui.md`: read it before you change a page.

The word people see is "Angel"; only code and data say "judge" (state `judging`, role `judge`, `models.judge`), so every new text says Angel.

## Keep the product handbook current across threads

1. Before planning, read [the product handbook](docs/product/README.md) and only the guides relevant to the request. Preserve existing features, permissions and recovery paths outside the approved scope.
2. **Ask the owner before implementing a major change.** This includes adding or retiring a core feature, materially changing a workflow or default, breaking compatibility, migrating stored data or changing who can do what. Apply the same rule to a handbook rewrite that redefines expected behavior. Show what changes, what users could lose and which guides will change. Ask one focused question in this thread or through the quest’s owner question. Wait for explicit approval. If declined, leave that behavior and its description intact.
3. Reuse explicit approval for the same proposal across tasks. Record its scope in the quest or conversation. Ask again only if the impact materially expands. Routine fixes, clarifications and documentation of existing behavior proceed automatically.
4. **Update affected guides in the same change** as any new behavior, including every approved major change. No second approval is needed to document it. Assign one writer per affected page, link implementation and proof, and add new pages to the index. For unchanged behavior, check accuracy and fix moved links without rewriting unrelated text.
5. Reconcile concurrent edits after joining main. Regenerate changed tables with `bun deploy/product-docs.ts --write` and run `bun deploy/tests/product-docs.ts`. Reviewers and Angels must return changes missing approval or accurate documentation before delivery.

## From done to live, without asking

The owner wants finished work on `main` and live by itself. Do not ask whether to commit, push or deploy.

- **You work for a quest of Ichor** (your prompt names a quest or a task): commit, and push only the branch that your prompt names. Never push to `main` yourself. When the Angel has passed the quest, Ichor puts it on `main` and live by itself.
- **You work outside of a quest:** send the change to Ichor's God (skill `babysit-ichor`), and it goes the same way. Edit directly only when Ichor itself is down, or when the owner asks for it in this thread. Direct shipping, whether `bun run ship "what changed"` or an authorized manual push, keeps existing authorization and Git safety and does all of this:
  1. Commit with a message describing the change for the owner. Run `git fetch origin main` and rebase onto `origin/main`. Resolve conflicts and review the final diff.
  2. On the exact final clean commit, the tests that concern your change pass, `bun run starts` passes, and you read your own diff. All other tests still run after it is live. (`bun run ship "what changed"` runs the startup check, commits, integrates and rebases.)
  3. Record the full clean commit SHA (`git rev-parse HEAD`) and, from the repository root, independently run `bun x tsc --noEmit` across `src` and all `deploy`, including `deploy/tests`. Keep the attempt number, SHA, command, exit code and diagnostics from stdout and stderr, and the outcome. A stale result from another commit, missing or inconclusive diagnostics, or any nonzero exit is a failure, not a pass. Fix type errors, commit, integrate and rebase again, and run a fresh full check on the new final clean commit.
  4. Immediately before pushing, recheck that the work tree is clean and `HEAD` is still the recorded SHA. If anything changed or a push was rejected, run a fresh full `bun x tsc --noEmit` plus startup check on the new final clean commit first. Push only that explicit checked SHA to `main` without force (`git push origin <full-sha>:main`). `bun run ship "what changed"` runs the startup and full TypeScript checks on the final clean commit and pushes only that explicit checked SHA. Failed verification stops the push.
  5. If infrastructure (network, remote, tool or host) fails so a check or push is inconclusive, wait and retry without pushing. Stop after three verification attempts. Fetch and rebase again before retrying a rejected push.
  6. `bun deploy/ichor.ts live COMMIT` waits until it runs on beta, about 20 seconds. Then try the change on the live page.
  7. When it is broken there: `git revert`, integrate and rebase, run the same fresh startup and `bun x tsc --noEmit` verification on the corrected final clean commit, push that checked SHA without force, and say so.

In addition to major changes, require owner approval before deleting owner data, spending money, changing who may sign in or touching keys. Never commit a plaintext key.

## Operator secrets (SOPS)

Operator credentials for `https://ichor.mariogk.com` (`ICHOR_URL` and `ICHOR_KEY` for `deploy/ichor.ts`) live as SOPS + age ciphertext in `secrets/ichor.env` (rules in `.sops.yaml`), encrypted to Mario's SSH key (`~/.ssh/id_ed25519`, used by `sops` by default) and the recovery age key.

- Use `sops exec-env secrets/ichor.env '<cmd>'` (for example, `sops exec-env secrets/ichor.env 'bun deploy/ichor.ts state'`).
- Never print, log, pass in argv, or write decrypted values to disk; pipe updates through stdin (`sops encrypt --filename-override secrets/ichor.env --input-type dotenv --output-type dotenv /dev/stdin`).

## Proof, not words

The owner wants proof of the work and no summaries. It counts only when it was run and seen, never because somebody says so. This holds for the God, the Leaders, those who build and check, and the Angel.

- **Everything that is said to be done has its proof beside it:** the exact command, its exit code and the lines of its real output; or a picture of the real page; or the address where it can be tried. Copy the output, never write it from memory.
- **Show that it was not so before.** A repair: the test fails on the old code and passes on the new. Something new: what one could not do before, done now. Something faster: both times measured, the same way, more than once.
- **Try the real thing,** the way the owner uses it: the page in a browser, the command, the real service. Types and tests passing is a start, not the proof.
- **Ask for it.** A plan says for each task how it will be proven. What comes back without proof is not done and goes back. Whoever built something never proves it alone.
- **"Not proven" is an honest answer.** Say what was not tried and why. "Should work" and "probably" mean not proven.

Report the proof first, then at most two sentences. Do not tell what you did.

## Great on the phone, always

The owner uses Ichor mostly on the phone. A change that shows on a page is done only when it works great there. Run `bun run phone` (also part of `bun run check` where browsers are installed; runs Chromium and, where installed such as on gamma, WebKit) and inspect `$HOME/ichor/shots/phone-sheet.png` (the Angel looks at it and shows it as proof). If an intentional first-page change needs a new weight baseline, run `bun run phone -- --update-budget` to update `deploy/phone-budget.json`. Ichor is always dark: there is no light mode, so write no light styles (`deploy/tests/dark-only.ts` checks it). Try it in a browser at 360 and 390 px with touch:

- Nothing scrolls sideways, nothing is cut off or covered, also by the bar at the bottom, the notch, and the open keyboard.
- What can be tapped is at least 44 px high and within reach of the thumb. Nothing works only with a mouse, hover or keyboard.
- Text fields are 16 px or larger, so that the iPhone does not zoom. What one writes is never lost.
- The next step is seen without scrolling. The first page stays light: load what is large only when it is opened.
- Slow or no connection, long names, no entries and very many entries look right.
- It must also work in Safari on the iPhone. Say plainly what you could not try on a real phone.

Then the same at 1440 px.

Icons come only from the one set in `src/web/game/sigil/` through `Icon` (names and meanings: `docs/sigils/icons.md`): one solid colour (the colour of the text), no red or grey parts, heavy straight edges like the voice icon, no thin or round lines, no emoji; `bun deploy/icons.ts` draws them all.
