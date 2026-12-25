<p align="center"><img src="src/web/brand/icon.svg" alt="" width="96"></p>

# Ichor

One God for each of your projects. You write what you want; it makes quests of it. A Leader plans, a party builds side by side on all your servers, a judge tests, and the result goes to the main branch.

Ichor is a companion of [T3 Code](https://github.com/pingdotgg/t3code): every agent is a thread there. Ichor only decides who does what, and where. TypeScript on [Bun](https://bun.sh), one process, no build step. The data is at [TerraScale](https://terrascale.tech), and live in every open page.

```sh
bun install
bun run dev                     # http://127.0.0.1:4100, reloads while you write; without TS_KEY the data stays in a local file
bun run check                   # types, and a start with an empty home
bun run ship "what changed"     # check, commit, push; main goes live on beta by itself, in seconds
bun deploy/ichor.ts help        # Ichor on the command line
```

- **On beta** one container follows `main` (`deploy/follow.ts`). A version that does not answer is taken back. `deploy/up.sh` makes the container again, `deploy/switch.sh back` brings the Blood version back.
- **Delivered means live** when a workspace sets its live address: after pushing to `main`, Ichor watches that address until the pushed commit (or a later one on `main`) is running, and marks the quest stuck after 30 minutes if it is not.
- **Overlapping quests wait their turn.** When two plans change much the same files, the later quest waits until the earlier one is out of the way and then starts from the newer main branch, unless you start it anyway.
- **No code and no model runs in Ichor itself.** Git and agents work on the servers of the pool.
- **Rented machines never hold a key.** They reach the model proxy and GitHub through `/relay/` (`src/relay.ts`) with a token of their own, which may push only to `ichor/` branches and parked refs. Ichor needs `MODEL_URL`, `MODEL_KEY`, `GITHUB_TOKEN` and `ICHOR_ORIGIN` for it. `bun deploy/relay-test.ts` tries it.
- **Notifications and sharing** reach your phone or browser when Ichor is closed (turn Web Push on in Settings), and sharing text, links or pictures into the installed app drops them into the composer unsent.
- **Agents that change Ichor** use the skill `babysit-ichor`: they send the wish to Ichor's own God and stay until it is live.

The version before, written in Blood, is on the branch `blood`.
