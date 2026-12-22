# Third-Party Notices

<!-- Generated deterministically by scripts/generate-notices.py from docs/licenses-inventory.json. Do not edit manually; run `python3 scripts/generate-notices.py --write` after updating the inventory. -->

**Noe** original source code is licensed under **MIT** (`https://github.com/MarioGK/Noe`).
This document enumerates all third-party repositories, browser/static assets, native components, NuGet dependencies, operator-installed CLIs, and excluded references.

## Distribution & Licensing Policy

- Noe original source code is licensed under MIT.
- Zero copyleft or noncommercial licenses are permitted in redistributable components or repository NuGet dependencies.
- SIL OFL-1.1 is permitted for bundled static fonts with their accompanying license texts.
- Zero source code is copied from openbot-hub/openbot (PolyForm-Noncommercial-1.0.0).
- Vendor CLIs (claude-code, codex, opencode, pi, agy) are operator-installed in private templates per vendor policy and never redistributed by Noe.
- NetBird is invoked solely as an unmodified BSD-3-Clause client/CLI; upstream AGPLv3 server directories (management/, signal/, relay/, combined/) are never vendored or redistributed.

## Vendored & Ported Repositories

- **CodeAlta** (v5.2.0, `089bd434`) — Copyright (c) 2026, Alexandre Mutel — **BSD-2-Clause** (`https://github.com/CodeAlta/CodeAlta`) — Dependency-closed harvest (37 projects initially, reduced to 28 runtime libraries + 3 dev tools in C08a-C08f); upstream BSD-2-Clause notices retained.
- **codealta-factory** (`25dc45e7`) — Copyright (c) 2026, Bernhard Windisch — **BSD-2-Clause** (`https://github.com/cocoar-dev/codealta-factory`) — Ported Git worktree snapshot, deterministic replay, prompt scoping, and JsEval/TsTranspiler patterns.
- **t3code** (`c4905e18`) — Copyright (c) 2026 T3 Tools Inc. — **MIT** (`https://github.com/pingdotgg/t3code`) — Ported compaction, handoff, AIMD, outbox, and provider algorithms to C#; unofficial derivative with all T3 trademarks and branding excluded.
- **vmbridge** (v1.1.38) — Copyright (c) 2026 Vaibhav Pathak — **MIT** (`https://github.com/vkpdeveloper/vmbridge`) — Ported Agent 37 operational contract, content-addressed base snapshots, sleep gating, placement, and AES-GCM AAD patterns.

## Browser & Static Assets

| Asset | Package / Version | License | Status & Integrity | Attribution | Project |
|---|---|---|---|---|---|
| `instrument-sans-latin-ext-wght-italic.woff2` | `@fontsource-variable/instrument-sans` 5.3.1 | OFL-1.1 | Vendored (`src/Noe.Web/wwwroot/fonts/instrument-sans/instrument-sans-latin-ext-wght-italic.woff2`, 11648 B, sha256 `2c2d6eb042595041b9e9077ca76962ef3b8dabd7e50169a47de343a24cec05f6`) | Copyright 2022 The Instrument Sans Project Authors (https://github.com/Instrument/instrument-sans) | `https://github.com/Instrument/instrument-sans` |
| `instrument-sans-latin-ext-wght-normal.woff2` | `@fontsource-variable/instrument-sans` 5.3.1 | OFL-1.1 | Vendored (`src/Noe.Web/wwwroot/fonts/instrument-sans/instrument-sans-latin-ext-wght-normal.woff2`, 11144 B, sha256 `c4fcfea41f2c1cfeea9211fa43679845454a1d0e0d7e95e069c7e73c4ae302d2`) | Copyright 2022 The Instrument Sans Project Authors (https://github.com/Instrument/instrument-sans) | `https://github.com/Instrument/instrument-sans` |
| `instrument-sans-latin-wght-italic.woff2` | `@fontsource-variable/instrument-sans` 5.3.1 | OFL-1.1 | Vendored (`src/Noe.Web/wwwroot/fonts/instrument-sans/instrument-sans-latin-wght-italic.woff2`, 31828 B, sha256 `77210cdde0281b5ecb0d592e063a98656f1bc36993a3b98f506eb91ff4a433a5`) | Copyright 2022 The Instrument Sans Project Authors (https://github.com/Instrument/instrument-sans) | `https://github.com/Instrument/instrument-sans` |
| `instrument-sans-latin-wght-normal.woff2` | `@fontsource-variable/instrument-sans` 5.3.1 | OFL-1.1 | Vendored (`src/Noe.Web/wwwroot/fonts/instrument-sans/instrument-sans-latin-wght-normal.woff2`, 30092 B, sha256 `2ee17598a98d8a59e4df8152d015bec9ab8e4d5672cc0ab42bef806b568e3971`) | Copyright 2022 The Instrument Sans Project Authors (https://github.com/Instrument/instrument-sans) | `https://github.com/Instrument/instrument-sans` |
| `jetbrains-mono-latin-ext-wght-italic.woff2` | `@fontsource-variable/jetbrains-mono` 5.3.1 | OFL-1.1 | Vendored (`src/Noe.Web/wwwroot/fonts/jetbrains-mono/jetbrains-mono-latin-ext-wght-italic.woff2`, 16520 B, sha256 `60652c78382d7e5021ce4c3ed8985fc41d8f3d1b1a3bedcec2a44ed8979fe5eb`) | Copyright 2020 The JetBrains Mono Project Authors (https://github.com/JetBrains/JetBrainsMono) | `https://github.com/JetBrains/JetBrainsMono` |
| `jetbrains-mono-latin-ext-wght-normal.woff2` | `@fontsource-variable/jetbrains-mono` 5.3.1 | OFL-1.1 | Vendored (`src/Noe.Web/wwwroot/fonts/jetbrains-mono/jetbrains-mono-latin-ext-wght-normal.woff2`, 15196 B, sha256 `79bfdab9ba467e26eea4122e6f2567e188dd8a09a8c730d501fc487c4ab99c6e`) | Copyright 2020 The JetBrains Mono Project Authors (https://github.com/JetBrains/JetBrainsMono) | `https://github.com/JetBrains/JetBrainsMono` |
| `jetbrains-mono-latin-wght-italic.woff2` | `@fontsource-variable/jetbrains-mono` 5.3.1 | OFL-1.1 | Vendored (`src/Noe.Web/wwwroot/fonts/jetbrains-mono/jetbrains-mono-latin-wght-italic.woff2`, 42964 B, sha256 `a8afa085e9ca5e53434e2ee918ba6b65c7dd4dda56509976b36591478c99d62e`) | Copyright 2020 The JetBrains Mono Project Authors (https://github.com/JetBrains/JetBrainsMono) | `https://github.com/JetBrains/JetBrainsMono` |
| `jetbrains-mono-latin-wght-normal.woff2` | `@fontsource-variable/jetbrains-mono` 5.3.1 | OFL-1.1 | Vendored (`src/Noe.Web/wwwroot/fonts/jetbrains-mono/jetbrains-mono-latin-wght-normal.woff2`, 40404 B, sha256 `18be452724bfdc236c074ca94a249a7f41a86752c7d04ab258ce9ed5651f6a7e`) | Copyright 2020 The JetBrains Mono Project Authors (https://github.com/JetBrains/JetBrainsMono) | `https://github.com/JetBrains/JetBrainsMono` |
| `lucide-icons` | `lucide-static` 1.94.0 | ISC | Planned (`src/Noe.Web/wwwroot/icons/sprite.svg`; not yet vendored) | Copyright (c) 2026 Lucide Icons and Contributors | `https://lucide.dev` |
| `monaco-editor` | `monaco-editor` 0.58.0 | MIT | Vendored (`src/Noe.Web/wwwroot/vendor/monaco/vs/loader.js`, 39848 B, sha256 `35b59df80b41a8b73bf1ceb159b44f040567c2ab53f4e77a3d002d9dc39d55d1`) | Copyright (c) Microsoft Corporation | `https://microsoft.github.io/monaco-editor/` |
| `wterm-core-wasm` | `@wterm/core` 0.6.1 | Apache-2.0 | Vendored (`src/Noe.Web/wwwroot/js/wterm/wterm.wasm`, 55081 B, sha256 `471458b178f3dae014ce4e87278b4bdc4f33220be2bd6ca36ad7de8b2f6de57f`) | Copyright (c) Vercel, Inc. | `https://github.com/vercel-labs/wterm` |
| `wterm-dom` | `@wterm/dom` 0.6.1 | Apache-2.0 | Vendored (`src/Noe.Web/wwwroot/js/wterm/wterm.js`, 157024 B, sha256 `7fc4f760a53d2c17f3a49f14d18a3a16d1555c1db06ed743e98af7c6dc93c398`) | Copyright (c) Vercel, Inc. | `https://github.com/vercel-labs/wterm` |

## Native & Embedded Runtime Components

- **SQLite** (bundled-via-Microsoft.Data.Sqlite) — Public Domain (SQLite authors disclaim copyright) — **Public-Domain** (`https://www.sqlite.org/`) — Embedded SQLite database engine supplied transitively via SQLitePCLRaw.bundle_e_sqlite3 (Apache-2.0 wrapper + Public Domain SQLite).

## NuGet Packages — Redistributable Runtime (38)

| Package | Version | License | Attribution | Project |
|---|---|---|---|---|
| `Acornima` | `1.9.4` | BSD-3-Clause | Adam Simon | `https://github.com/adams85/acornima` |
| `Anthropic` | `13.23.0` | Apache-2.0 | Copyright 2023 Anthropic, PBC. | `https://docs.anthropic.com/claude/reference/` |
| `Azure.AI.OpenAI` | `2.9.0-beta.1` | MIT | © Microsoft Corporation. All rights reserved. | `https://github.com/Azure/azure-sdk-for-net/blob/Azure.AI.OpenAI_2.9.0-beta.1/sdk/openai/Azure.AI.OpenAI/README.md` |
| `BlazorBlueprint.Components` | `4.3.0` | Apache-2.0 | Copyright (c) 2025-present Mathew Taylor | `https://blazorblueprintui.com/` |
| `Cocoar.JsEval.TypeScript` | `5.0.1` | Apache-2.0 | Copyright © COCOAR 2026 | `https://github.com/cocoar-dev/Cocoar.JsEval` |
| `DiffPlex` | `1.9.0` | Apache-2.0 | Authors: Matthew Manela | `https://github.com/mmanela/diffplex/` |
| `DotNext.Net.Cluster` | `6.18.0` | MIT | Copyright © .NET Foundation and Contributors | `https://dotnet.github.io/dotNext/` |
| `Google.GenAI` | `2.7.0` | Apache-2.0 | Authors: Google LLC | `https://github.com/googleapis/dotnet-genai` |
| `Isopoh.Cryptography.Argon2` | `2.0.0` | CC-BY-4.0 (via `LICENSE`) | Michael Heyman 2022 | `https://github.com/mheyman/Isopoh.Cryptography.Argon2` |
| `Jint` | `4.18.2` | BSD-2-Clause | Sebastien Ros | `https://github.com/sebastienros/jint` |
| `JsonPointer.Net` | `7.1.1` | MIT (via `OSMFEULA.txt`) | Authors: Greg Dennis | `https://github.com/json-everything/json-everything` |
| `Lib.Net.Http.WebPush` | `3.3.1` | MIT | Copyright © 2018 - 2025 Tomasz Pęczek | `https://github.com/tpeczek/Lib.Net.Http.WebPush` |
| `Markdig` | `1.6.0` | BSD-2-Clause | Alexandre Mutel | `https://xoofx.github.io/markdig` |
| `Microsoft.Data.Sqlite` | `11.0.1` | MIT | © Microsoft Corporation. All rights reserved. | `https://docs.microsoft.com/dotnet/standard/data/sqlite/` |
| `Microsoft.EntityFrameworkCore.Sqlite` | `11.0.1` | MIT | © Microsoft Corporation. All rights reserved. | `https://docs.microsoft.com/ef/core/` |
| `Microsoft.Extensions.AI.Abstractions` | `11.1.0` | MIT | © Microsoft Corporation. All rights reserved. | `https://dot.net/` |
| `ModelContextProtocol.Core` | `2.5.0` | Apache-2.0 | © Model Context Protocol a Series of LF Projects, LLC. | `https://csharp.sdk.modelcontextprotocol.io/` |
| `NJsonSchema` | `11.6.2` | MIT | Copyright © Rico Suter, 2025 | `http://njsonschema.org/` |
| `NuGet.Versioning` | `8.0.1` | Apache-2.0 | © Microsoft Corporation. All rights reserved. | `https://aka.ms/nugetprj` |
| `Octokit` | `14.0.0` | MIT | Copyright GitHub 2017 | `https://github.com/octokit/octokit.net` |
| `OpenAI` | `2.15.0` | MIT | Copyright (c) 2026 OpenAI (https://openai.com) | `https://github.com/openai/openai-dotnet/tree/OpenAI_2.15.0` |
| `OpenTelemetry` | `1.22.0` | Apache-2.0 | Copyright The OpenTelemetry Authors | `https://opentelemetry.io/` |
| `OpenTelemetry.Exporter.OpenTelemetryProtocol` | `1.22.0` | Apache-2.0 | Copyright The OpenTelemetry Authors | `https://opentelemetry.io/` |
| `OpenTelemetry.Extensions.Hosting` | `1.22.0` | Apache-2.0 | Copyright The OpenTelemetry Authors | `https://opentelemetry.io/` |
| `OpenTelemetry.Instrumentation.AspNetCore` | `1.22.0` | Apache-2.0 | Copyright The OpenTelemetry Authors | `https://opentelemetry.io/` |
| `OpenTelemetry.Instrumentation.Http` | `1.22.0` | Apache-2.0 | Copyright The OpenTelemetry Authors | `https://opentelemetry.io/` |
| `OpenTelemetry.Instrumentation.Runtime` | `1.22.0` | Apache-2.0 | Copyright The OpenTelemetry Authors | `https://opentelemetry.io/` |
| `SharpYaml` | `3.18.0` | MIT | Alexandre Mutel | `https://github.com/xoofx/SharpYaml` |
| `SkiaSharp` | `4.159.0` | MIT | © Microsoft Corporation. All rights reserved. | `https://go.microsoft.com/fwlink/?linkid=868515` |
| `SkiaSharp.NativeAssets.Linux` | `4.159.0` | MIT | © Microsoft Corporation. All rights reserved. | `https://go.microsoft.com/fwlink/?linkid=868515` |
| `SkiaSharp.NativeAssets.macOS` | `4.159.0` | MIT | © Microsoft Corporation. All rights reserved. | `https://go.microsoft.com/fwlink/?linkid=868515` |
| `SkiaSharp.NativeAssets.Win32` | `4.159.0` | MIT | © Microsoft Corporation. All rights reserved. | `https://go.microsoft.com/fwlink/?linkid=868515` |
| `Tomlyn` | `2.11.2` | BSD-2-Clause | Alexandre Mutel | `https://xoofx.github.io/Tomlyn/` |
| `WebDriverBiDi` | `0.0.64` | MIT | Authors: WebDriverBiDi.NET Committers | `https://github.com/webdriverbidi-net/webdriverbidi-net` |
| `XenoAtom.CommandLine` | `2.1.0` | BSD-2-Clause | Alexandre Mutel | `https://github.com/XenoAtom/XenoAtom.CommandLine` |
| `XenoAtom.CommandLine.Terminal` | `2.1.0` | BSD-2-Clause | Alexandre Mutel | `https://github.com/XenoAtom/XenoAtom.CommandLine` |
| `XenoAtom.Glob` | `1.0.1` | BSD-2-Clause | Alexandre Mutel | `https://github.com/xoofx/XenoAtom.Glob` |
| `XenoAtom.Logging` | `1.3.0` | BSD-2-Clause | Alexandre Mutel | `https://github.com/XenoAtom/XenoAtom.Logging` |

## NuGet Packages — Development, Build & Testing Only (4)

These packages are used only during development, code generation, or test execution and are not shipped in runtime distributions.

| Package | Version | Category | License | Attribution | Project |
|---|---|---|---|---|---|
| `Microsoft.EntityFrameworkCore.Design` | `11.0.1` | dev-tool | MIT | © Microsoft Corporation. All rights reserved. | `https://docs.microsoft.com/ef/core/` |
| `Microsoft.NET.Test.Sdk` | `18.13.0` | testing | MIT | © Microsoft Corporation. All rights reserved. | `https://github.com/microsoft/vstest` |
| `xunit` | `2.9.3` | testing | Apache-2.0 | Copyright (C) .NET Foundation | `https://github.com/xunit/xunit` |
| `xunit.runner.visualstudio` | `4.0.2` | testing | Apache-2.0 | Copyright (C) .NET Foundation | `https://github.com/xunit/visualstudio.xunit` |

## Operator-Installed External CLIs (Not Redistributed by Noe)

Noe never redistributes vendor CLIs or publishes public container images containing them. Operators install these tools in private templates in accordance with each vendor's terms.

| Tool | Upstream Package | License | Distribution Model | Project | Notes |
|---|---|---|---|---|---|
| `agy` | `agy` | Proprietary | operator-installed-private-template | `https://antigravity.google/` | Never redistributed by Noe. Downloaded on demand from Google's official release service; official login flows only. |
| `claude-code` | `@anthropic-ai/claude-code` | Proprietary | operator-installed-private-template | `https://github.com/anthropics/claude-code` | Never redistributed by Noe. Operator-installed in private templates per Anthropic commercial and authentication terms; official login flows only; consumer subscription credentials are never centralized in workspace vault (§8.6). |
| `codex` | `@openai/codex` | Apache-2.0 | operator-installed-private-template | `https://github.com/openai/codex` | Operator-installed in private templates; version-pinned and digest-verified in docker/manifest/toolchain.lock.json (S06). |
| `netbird` | `netbird` | BSD-3-Clause | operator-installed-client-cli | `https://github.com/netbirdio/netbird` | Unmodified client/CLI invoked only; AGPLv3 applies solely to upstream server directories (management/, signal/, relay/, combined/) which are NEVER vendored or redistributed by Noe. |
| `opencode` | `opencode-ai` | MIT | operator-installed-private-template | `https://github.com/anomalyco/opencode` | Operator-installed in private templates; version-pinned and digest-verified in docker/manifest/toolchain.lock.json (S06). |
| `pi` | `@mariozechner/pi-coding-agent` | MIT | operator-installed-private-template | `https://github.com/badlogic/pi-mono` | Operator-installed in private templates; version-pinned and digest-verified in docker/manifest/toolchain.lock.json (S06). |

## Provider brand assets

The provider marks identify their respective services. The original marks are distributed as published by their owners.

- **Claude mark** by Anthropic. [Official source](https://claude.com/icon.svg) · [Brand usage terms](https://www.anthropic.com/legal)
- **Google Antigravity full-color icon** by Google. [Official source](https://antigravity.google/assets/image/brand/antigravity-icon__full-color.svg) · [Brand usage terms](https://antigravity.google/press/)
- **OpenAI Blossom (white)** by OpenAI. [Official source](https://assets.ctfassets.net/kftzwdyauwt9/1HZOG40P2AQ264b9J2jklX/c16adce3ceff2f2c98669a1c5e100dd9/OpenAI-logos.zip) · [Brand usage terms](https://openai.com/brand/)
- **OpenCode dark square logo** by Anomaly. [Official source](https://opencode.ai/brand/files/opencode-logo-dark-square.svg) · [Brand usage terms](https://opencode.ai/brand#trademarks)

## Excluded References (Zero Code Copied)

- **openbot-hub/openbot** — **PolyForm-Noncommercial-1.0.0** (`https://github.com/openbot-hub/openbot`) — Zero source code copied. Referenced solely for high-level product UX ideas (§2.1, §2.2).

## Compliance Advisories

- **`Isopoh.Cryptography.Argon2` 2.0.0** (`CC-BY-4.0`): Package LICENSE file is CC-BY-4.0 (not MIT as earlier placeholder notes listed). Permissive and commercial-use allowed, with mandatory attribution satisfied by THIRD_PARTY_NOTICES.md.
- **`JsonPointer.Net` 7.1.1** (`MIT`): Bundled OSMFEULA.txt attaches an Open Source Maintenance Fee to pre-compiled NuGet binary releases for revenue-generating users with >= US$10,000 annual gross revenue. Source code and redistribution remain MIT (Sections 3-4); commercial operators may pay the OSMF, self-compile from MIT source, or substitute an MIT-only package.
