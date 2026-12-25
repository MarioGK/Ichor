# Working on Ichor

Ichor is the easiest and most fun way to get real work done: it feels like playing a game, while something that matters is delivered. Every part must make the work quicker, clearer or easier. What is only decoration, or costs an extra tap, stays out.

How it is built is in `README.md`. Bun, TypeScript and React, no build step.

## From done to live, without asking

The owner wants finished work on `main` and live by itself. Do not ask whether to commit, push or deploy.

- **You work for a quest of Ichor** (your prompt names a quest or a task): commit, and push only the branch that your prompt names. Never push to `main` yourself. When the Judge has passed the quest, Ichor puts it on `main` and live by itself.
- **You work outside of a quest:** send the change to Ichor's God (skill `babysit-ichor`), and it goes the same way. Edit directly only when Ichor itself is down, or when the owner asks for it in this thread. Then, when it is done:
  1. `git fetch` and join with `origin/main`.
  2. `bun run check` passes, and you read your own diff.
  3. Commit, with a message that says what is different for the owner, and push to `main`. Never force.
  4. `bun deploy/ichor.ts live COMMIT` waits until it runs on beta, about 20 seconds. Then try the change on the live page.
  5. When it is broken there: `git revert`, push, and say so.

Stop and ask only when it deletes data of the owner, costs money, changes who may sign in, or touches keys. Never commit a key.

## Great on the phone, always

The owner uses Ichor mostly on the phone. A change that shows on a page is done only when it works great there. Try it in a browser at 360 and 390 px with touch, dark and light:

- Nothing scrolls sideways, nothing is cut off or covered, also by the bar at the bottom, the notch, and the open keyboard.
- What can be tapped is at least 44 px high and within reach of the thumb. Nothing works only with a mouse, hover or keyboard.
- Text fields are 16 px or larger, so that the iPhone does not zoom. What one writes is never lost.
- The next step is seen without scrolling. The first page stays light: load what is large only when it is opened.
- Slow or no connection, long names, no entries and very many entries look right.
- It must also work in Safari on the iPhone. Say plainly what you could not try on a real phone.

Then the same at 1440 px.
