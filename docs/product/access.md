# Access and privacy

[Handbook](README.md) · [Full permission tables](reference.md)

## Sharing a workspace

The owner adds an email under the workspace’s **People** settings. A known verified account can join immediately. Otherwise the invitation waits for sign-in with the verified address. The owner can cancel a pending invite or remove a member. Removal also cuts access on open pages.

| Audience | What to expect |
| --- | --- |
| Guest | Home, menu and limited personal settings. Workspace links require access. |
| Member | Shared history from the first message, presence, map, quests, changes and proof for their workspaces. Some workspace settings and quest actions are editable. |
| Owner | Membership, repository and live policy, private files, schedules, to-dos, agent transcripts, Inbox, credentials and release approvals. |

Sharing exposes earlier chat too. Keep secrets in the appropriate settings. Each person has their own drafts and read positions. A member speaks through a separate God thread with restricted context. The shared conversation carries messages between the threads. Private instructions, machine addresses and keys stay out of member context.

## When a control is missing

Check the workspace, the user’s role, who requested the quest and its current state. For example a member may pause a shared quest, but **Go** and **Stop** require their own wish. Pushing, joining and taking back are owner actions. A visible settings tab does not grant every operation within it. Members see a reduced [quota view](../quota.md).

## When two workspaces have Q1

Members see and can act on quests only in workspaces they belong to. Knowing another quest’s internal ID gives no access to its details or updates.

With the owner’s bearer key, use `/api/quest/1?project=Harbor` to read or change Harbor’s Q1. Supply one workspace ID or exact name. IDs take precedence. If a name is shared, use the workspace ID. Without a project, the number must be unique across all workspaces, including archived ones. An ambiguous request returns 409 without making a change. An internal quest ID works on its own, but pairing it with the wrong workspace returns 404.

See the [quest resolver](../../src/quest-ref.ts), [API routes](../../src/main.ts), [two-workspace API check](../../deploy/tests/quest-project-api.ts) and [member privacy check](../../deploy/tests/rights.ts).

## Adding a capability

Check the route, [order and action rules](../../src/rights.ts), handler and [outgoing member fields](../../src/member.ts) together. Scope a member order to its target and permitted fields. New document fields stay hidden until allowed. Apply the same boundary to initial state, live updates, history, search and attached content. Keep credentials in [private storage](../../src/private-store.ts).

The [access implementation](../../src/access.ts) and [running-server test](../../deploy/tests/rights.ts) cover these boundaries. Try a second workspace with a unique name, then revoke membership with the first page open. Check that neither private data nor further updates cross the boundary.
