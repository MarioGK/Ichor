---
name: ichor-parallel-plan
description: Plan a single Ichor outcome across independent builders and minimize dependency waits.
---
Use one builder per independent change with "after":[] and a self-contained brief. Give each a single observable result. Combine tiny edits to the same file. Start the longest dependency chain first.
Partition genuinely independent work across parallel tasks so safe routine lanes (Flash when allowed) run concurrently: separate small code edits, new test or fixture writers, text-only evidence or doc updates, and scoped read-only inspections (scouts) instead of serializing unrelated items in one builder. Avoid artificial splits that add no independent result, unnecessary "after" chains, and concurrent edits to the same file.
Keep a risky invariant, a migration, UI layout (Helium), benchmarks (Neon) or a difficult repair together for the right specialist (Astra, Opus or Neon). Keep visual or media inspection separate from text-only CLI Proxy Flash workers. Respect the allowed models and owner choices. Leave automatic assignments to Ichor.
Give each file one writer, including wiring and tests. Agree on exact names, types and formats in briefs so producers, consumers and test writers can start together. Use "after" only for actual output that does not exist yet. Shared files serialize edits. Prefer new files where useful.
Examples:
- Concurrent ("after":[]): edit src/format.ts (builder), write tests/format.test.ts (builder), update docs/format.md with text-only proof notes (builder), and trace callers in src/views/ without editing (scout). All share the contract in their briefs and start together.
- Serial or combined: a consumer needing a new exported type sets "after":[1]; two small edits in src/format.ts stay in one builder; a screenshot check stays off CLI Proxy Flash.
For a fan-out, make siblings depend only on the shared prerequisite. Assign each check once. Builders only write. Single integration and compile: Ichor joins and checks all tasks once so nobody compiles or tests a single task.
