# Access and privacy

[Handbook](README.md) · [Full permission tables](reference.md)

## Sharing a workspace

The global owner or a project Owner adds an email under the workspace’s **People** settings. A known verified account can join immediately. Otherwise the invitation waits for sign-in with the verified address. Either can cancel a pending Member invite or remove a Member without a pending Owner invitation. Project Owners cannot remove themselves, another Owner or the global owner. Removal also cuts access on open pages.

| Audience | What to expect |
| --- | --- |
| Guest | Home, menu and limited personal settings. Workspace links require access. |
| Member | Shared history from the first message, presence, map, quests, changes and proof for their workspaces. Some workspace settings and quest actions are editable. |
| Project Owner | Member access plus managing Members, answering questions and approving releases in that project. |
| Global owner | All projects, Owner assignments, repository and live policy, private files, schedules, to-dos, agent transcripts, full Inbox and credentials. |

Sharing exposes earlier chat too. Keep secrets in the appropriate settings. Each person has their own drafts and read positions. A member speaks through a separate God thread with restricted context. The shared conversation carries messages between the threads. Private instructions, machine addresses and keys stay out of member context.

## Project ownership

Several Members can be Owners of the same project. Only the permanent global owner can grant or revoke that role. The global owner always has access and cannot be demoted or removed. Project ownership gives no authority over other workspaces, credentials, infrastructure or global administration.

Role changes are available through the [live order](../../src/orders/people.ts) only. Settings has no role selector yet. The global owner approved Member management and [release approval](delivery.md#release) within each owned project. For Bryta, the global owner explicitly approved Rafael answering **all** Bryta questions alongside the global owner, including sensitive approvals. Q32 handles the account assignments. Access follows the saved project role, never an email exception.

Promotion makes [pending and new questions](recovery.md#work-needs-a-person) available immediately. Demotion removes the extra controls and scoped Inbox access for that project while keeping Member access. Removal ends workspace access. These changes apply across open pages. After a reconnect or server restart, current saved roles determine access. The server refuses replies and release approvals sent with revoked permissions.

To invite an Owner by address, the global owner sends `people.inviteOwner` with exactly `project` (workspace ID), `email` and the current `peopleRev`. A current verified session adds that account to both `members` and `owners` immediately. Otherwise the address stays in `expected` and the global owner’s private `expectedOwners` list. A pending invitation gives no additional access. Sign in with the verified address to activate it, then check the account ID in both lists for each intended workspace.

Only the global owner can cancel a pending Owner invitation with `people.unadd` (project and email). If sign-in already activated it, demote or remove the account instead. A later ordinary invitation grants membership only. See the [invitation checks](../../deploy/tests/project-owner-invite.ts), [verified sign-in](../../src/auth.ts) and [restart checks](../../deploy/tests/store.ts).

Send `people.role` with exactly the workspace ID (`project`), an existing Member’s account ID (`user`), `role` (`owner` or `member`) and the current `peopleRev` (a nonnegative safe integer). The global owner’s project record holds the private `owners` list and revision. Missing values mean an empty list and revision zero. If the revision is stale, reload the project, review who still belongs and submit the intended change with the new revision.

Choosing `member` removes ownership and keeps membership. Only the global owner can remove a project Owner, ending both roles. Inviting them back restores membership only.

An old Owner entry for someone who has left gives them no access. The next membership or role change drops that entry in the same write, advancing the revision once. Rejected requests and choosing the current role leave the record untouched. The [access rules](../../src/access.ts) and [socket tests](../../deploy/tests/rights.ts) cover these changes and conflicting requests.

## When a control is missing

Check the workspace, the user’s role, who requested the quest and its current state. For example a member may pause a shared quest, but **Go** and **Stop** require their own wish. Project Owners can approve a push for their project. Joining, moving a quest first and taking it back require the global owner. A visible settings tab does not grant every operation within it. Members see a reduced [quota view](../quota.md).

## When two workspaces have Q1

Members see and can act on quests only in workspaces they belong to. Knowing another quest’s internal ID gives no access to its details or updates.

With the owner’s bearer key, use `/api/quest/1?project=Harbor` to read or change Harbor’s Q1. Supply one workspace ID or exact name. IDs take precedence. If a name is shared, use the workspace ID. Without a project, the number must be unique across all workspaces, including archived ones. An ambiguous request returns 409 without making a change. An internal quest ID works on its own, but pairing it with the wrong workspace returns 404.

See the [quest resolver](../../src/quest-ref.ts), [API routes](../../src/main.ts), [two-workspace API check](../../deploy/tests/quest-project-api.ts) and [member privacy check](../../deploy/tests/rights.ts).

## Adding a capability

Check the route, [order and action rules](../../src/rights.ts), handler and [outgoing member fields](../../src/member.ts) together. Scope a member order to its target and permitted fields. New document fields stay hidden until allowed. Apply the same boundary to initial state, live updates, history, search and attached content. Keep credentials in [private storage](../../src/private-store.ts).

See the [People controls](../../src/web/settings/tabs/people.tsx) and [People and release checks](../../deploy/tests/project-owner-controls.ts). The [access implementation](../../src/access.ts) and [running-server test](../../deploy/tests/rights.ts) cover these boundaries. Try a second workspace with a unique name, then revoke membership with the first page open. Check that neither private data nor further updates cross the boundary.
