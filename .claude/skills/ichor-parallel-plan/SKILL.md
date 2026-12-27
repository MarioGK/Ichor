---
name: ichor-parallel-plan
description: Plan a single Ichor outcome across independent builders and minimize dependency waits.
---
Use one builder per independent change with "after":[] and a self-contained brief. Combine tiny edits. Start the longest dependency chain first.
Give each file one writer, including wiring and tests. Agree on exact names, types and formats in briefs so producers and consumers can start together. Use "after" only for actual output. Shared files serialize edits. Prefer new files where useful.
For a fan-out, make siblings depend only on the shared prerequisite. Assign each check once. Builders only write. Ichor checks the joined work once so nobody compiles or tests a single task.
