# Ichor

A self-hosted home for bots that own work. A bot has a name, a memory and its own Git repository. It plans missions, gives the work to its agents on your servers, checks the result and asks you when it needs a decision.

> **Ichor is being rewritten.** The C# version is on its way out. The new one is written in [Blood](https://github.com/anomalyco/blood) with [Datastar](https://data-star.dev) for live pages and [TerraScale](https://terrascale.tech) for data and sign-in. [The plan](docs/plan.md) says what comes when.

## Documentation

| Document | What it covers |
|---|---|
| [Plan](docs/plan.md) | Decisions, bots, missions, releases, tests and risks |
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
