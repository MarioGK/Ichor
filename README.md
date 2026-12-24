<p align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="web/ichor/wordmark-light.svg">
    <img src="web/ichor/wordmark.svg" alt="Ichor" width="360">
  </picture>
</p>

A self-hosted home for the Gods of your projects. Each workspace has one God. You write to it what you want; it turns that into quests, and Leaders with their Parties plan, build, test and deliver them on your servers. You see one chat, a quest board and what came back.

Written in [Blood](https://github.com/anomalyco/blood) with [Datastar](https://data-star.dev) for live pages and [TerraScale](https://terrascale.tech) for data and sign-in.

## Documentation

| Document | What it covers |
|---|---|
| [Gods and quests](docs/quests.md) | How Ichor works, and what is decided |
| [Servers](docs/servers.md) | One pool of servers for all projects |
| [Deploy](docs/deploy.md) | Setting it up, updating it, going back |
| [Plan](docs/plan.md) | Decisions, releases, tests and risks |
| [Architecture](docs/architecture.md) | Programs, packages, live updates, data |
| [Feature gaps](docs/feature-gaps.md) | What T3 Code and Orca have that Ichor does not |

## Develop

You need Blood 0.0.19 and Clang 16 or newer.

```sh
curl -fsSLO https://github.com/anomalyco/blood/raw/HEAD/tools/install/install.sh && sh install.sh
```

Agents find Blood's own instructions in [`.agents/skills/blood`](.agents/skills/blood/SKILL.md), at the version of the compiler. [`AGENTS.md`](AGENTS.md) has the rules for work in this repository.

## License

[MIT](LICENSE). Licenses of others are in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
