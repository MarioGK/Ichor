# The look and the feel of Ichor

The owner: "better and easier for a human to understand what is happening, with a clear summary, what it is currently doing, what still needs to be done and ETA", "more game like with effects, sounds", "gamer friendly, easy to understand and have all the information for the developer to see in a single glance instead of asking God".

So Ichor is played like a strategy game: a HUD that tells everything at a glance, and moves that are one tap.

## Every page, in this order, seen without scrolling at 390 x 844

1. **What it is**, in one sentence for somebody who never saw Ichor.
2. **You**: what the owner has to do, in gold with its button, above all else. Nothing to do: nothing there.
3. **Now**: who does what, since when. It moves while it is watched.
4. **Left**: at most five lines, and when it is live.
5. **Numbers** for the developer: round, parts, agents, model, server, tests, changes. Small, always in the same place, each with a tooltip. One tap opens what is behind it.

Done things fold into one line with a number. Technical things are there, below, folded.

## Words

**The Judge is called "Angel" (owner, today): everything a person sees or hears says Angel. Names in code and data (state "judging", role "judge") stay.**

No file names, branches, "merge", "helper check" above the details. Short sentences, active, present. The same words everywhere: they come from `src/web/game/glance.ts`.

## Look

True black, forged silver, arterial red for what lives, one gold that means only "you". `design/game` (branch `origin/design/game`, folder `design/game/`) is the source: atlas, citadel, sheets, the Judge's fight. Sharp frames with cut corners, engraved lines, sigils; no emoji, no stock pictures, no soft glass cards, no gradients for their own sake. Numbers in tabular figures.

## Feel

- Every move answers within 100 ms: it can be seen, heard (when sound is on) and, where the phone can do it, felt.
- Effects tell something: a part done fills a vein, a wound that heals closes, a quest going live lights up and stays lit. What happens often is small, what is rare is big. Never more than one big thing at once, never over something one reads or taps.
- Sound: short, dark, forged; the present sounds in `src/web/effects/sound.ts` are the family. Ambient only when asked for. Off means silent.
- Strength None, Calm, Strong, Wild from the settings counts for all of it. With reduced motion nothing moves and nothing is lost.
- 60 frames on a normal phone with 60 quests; only `transform` and `opacity` move; no big blur; nothing runs while the page is hidden.

## Rules for the code

- New parts live in `src/web/game/`. `types.ts` is the contract: change it only together with whoever owns `glance.ts`.
- `kit.tsx` and `kit.css` hold every shared part. A page takes them and brings only its own layout. No second button, card, tooltip or meter.
- No library. No build step. Load what is large only when it is shown.
- AGENTS.md counts, above all "Great on the phone" and "Proof, not words".
