# Access and privacy

[Handbook](README.md) · [Full permission tables](reference.md)

The [control index](capabilities.md) lists possible audiences. A listed control still requires access to its target, and private device results stay out of shared conversations.

[Administration receipts](../../src/admin/journal.ts) are private to the account and workspace that made the change. History checks current permission for every affected control. Shared conversations and other accounts cannot retrieve these receipts. See the [privacy checks](../../deploy/tests/admin-recovery.ts).

If [private controls](../../src/web/private-admin.ts) fail to load, the page clears their contents, tries once more and listens for a reconnect. It [reopens the view](../../deploy/tests/private-admin.ts) only while the same account and workspace are still selected. An action that failed to load is never sent automatically.

## Who can change a control

[Q134](https://ichor.mariogk.com/ichor/134) uses the [December 27 option C approval](recovery.md#option-c) for a shared way to apply and verify changes. It grants no new privileges. Existing direct God actions, including schedules and to-dos, keep their own permissions.

The server binds the signed-in person, workspace, request source, device and turn. A project Owner who is a Member elsewhere has only Member rights there. Immediately before each change, Ichor rechecks the live session, role, target and allowed values. Losing access while a request is pending blocks the change. Plan first is read-only for administration. Shared messages, quoted instructions, other agents and routines cannot speak for the owner.

For a consequential change, check the workspace, target, old and new values and consequences. Human confirmation applies once to that exact preview and revision. If anything changes, review a fresh preview. Inspection and previews alone change nothing. For a protected step, follow the stated reason and open the original control for its required approval.

Only the global owner can send a [private policy draft](../../src/admin/mcp-policy.ts) and authorize its exact terms in [Standing policies](automation.md#standing-policies). A project Owner cannot grant this authority. The service rechecks the owner and workspace at execution even after the page closes. Sign-in, keys, spending, rentals and owner data deletion stay outside policy authority. Use protected Settings or the original approval flow for those actions. Release gates still apply. See [policy access checks](../../deploy/tests/policy-management.ts).

Only the requester receives personal results and private change history through an authenticated private connection. They stay out of shared chat. Results and history exclude raw orders, keys, credentials and the owner bearer token. See [how to verify or undo a change](recovery.md#verify-an-administrative-change).

Device receipts and their Undo are available only on the original connection. After reconnecting, check the saved value on the original device before retrying. See the [private device checks](../../deploy/tests/admin-device.ts) and [signed-in access and privacy evidence](../god-admin-evidence.md#signed-in-administration).

See [connection identity](../../src/admin/origin.ts), [control access](../../src/capabilities/access.ts), [permission checks](../../src/allow.ts), [preview checks](../../deploy/tests/capability-preview.ts) and [live role checks](../../deploy/tests/project-owner-live.ts). For an example of a write, compare the [deadline handler](../../src/orders/quest-deadline.ts) with the [role and revision checks](../../deploy/tests/quest-deadline-store.ts).

## Sharing a workspace

In **Settings → You → Signed in as**, [your account](../../src/web/settings/tabs/you.tsx) lists the active workspaces where you’re a **Project Owner**. **Global owner** applies across Ichor. A promotion or demotion [updates this list while it’s open](../../deploy/tests/settings-priority.ts).

Open the workspace you want to share, then go to **Settings → People**. The global owner and project Owners can invite people here. Everyone who joins can read the shared chat from the first message.

1. Enter the email address the person uses to sign in. Invitations default to **Member**. Only the global owner can choose **Owner** to give someone responsibility for this project.
2. Check the address, project and role before confirming. A known verified account can join immediately. Otherwise the invitation stays pending until the person signs in with that verified address. They then receive the invited role.
3. If the address is wrong, cancel the pending invitation. If the person has already joined, remove their access instead.

- **Members** can see who belongs to the workspace. They cannot see other people’s account emails, pending invitations or management controls.
- **Project Owners** can see project roles and pending Member invitations. They can invite Members, cancel Member invitations and remove Members unless they have a pending Owner invitation. They cannot remove themselves, another Owner or the global owner.
- **The global owner** can also see account emails and pending Owner invitations, and choose roles. Only the global owner can cancel a pending Owner invitation. A project Owner cannot replace it with a Member invitation.

| Audience | What to expect |
| --- | --- |
| Guest | Home, menu and limited personal settings. Workspace links require access. |
| Member | God chat from the first message, presence, quests, changes and proof for their workspaces. Some workspace settings and quest actions are editable. |
| Project Owner | Member access plus putting quests first within the project, managing Members, answering questions and approving releases. |
| Global owner | All projects, Owner assignments, repository and live policy, private files, schedules, to-dos, agent transcripts, full Inbox and credentials. |

The [workspace routes](../../src/web/routes.ts) apply the same access checks to [old bookmarks](../../deploy/tests/workspace-home.ts) and new links. Only the global owner sees [private priorities](../../deploy/tests/workspace-priorities.ts) and God follow-ups. Both views are read-only. Only the God manages the list. Ask in private chat for changes. [Older clients](../../src/orders/todo.ts) cannot write directly, and [administration](../../deploy/tests/capability-work.ts) can only inspect reminders. Each sender sees only their own [pending messages](conversation.md#what-happens-after-send) in the current workspace.

On quest 170 the global owner answered “Approve this Agents dashboard” for a read-only [Agents overview](navigation.md#agents-across-workspaces) on desktop and a fifth phone tab. The four existing tabs stay in place with slightly less room each. Project Owners, Members and guests keep their existing navigation and permissions. Neither a bookmark nor a direct request to `GET /agents/overview/current` gives them access.

The [server](../../src/agents/route.ts) restricts the [snapshot](../../src/agents/overview.ts) to the global owner. It excludes credentials, private transcripts and raw errors. Quest, Agents and Proof links require a matching workspace and quest, even when two workspaces share a quest number. Existing [proof permissions](delivery.md) still apply. The dashboard adds no tracking, spending or administrative controls. See the [access and isolation checks](../../deploy/tests/agents-overview.ts).

Only the global owner can open [Full thread](fleet.md#reading-a-full-thread), including tool inputs and results, export its Markdown or use [Mission control and Agent tree](fleet.md#following-several-agents). Each child read rechecks the worker’s recorded delegation and the child’s parent chain in the same project. The [agent route](../../src/agents/route.ts) resolves a recorded quest run or God turn on the server. Knowing a thread ID, sharing the chat or owning the project does not grant access. Check [transcript permissions](../../deploy/tests/agents.ts).

The global owner’s review and delivery recovery lists do not change who can open a quest, see its proof or approve release. [Historical records](../../deploy/tests/retired-city-storage.ts) keep their saved data. The [member view](../../src/member.ts) omits obsolete layout fields.

Keep secrets in the appropriate settings. Each person has their own [scoped drafts](../../src/web/kept-text.ts) and read positions (see [draft privacy checks](../../deploy/tests/draft-privacy.ts)). A member speaks through a separate God thread with restricted context. The shared conversation carries messages between the threads. Private instructions, machine addresses and keys stay out of member context.

## Private plans

Only the author can see a [planning draft](planning.md#start-or-return-later) or its **Continue your plan** question beside a participating God. Members and project Owners can plan in one workspace at a time. Only the global owner can combine projects. The [server](../../src/planning.ts) checks the author and access to every selected workspace. Each resulting quest is visible in its own workspace under the usual rules.

The [private index](../../src/web/unfinished-plans.ts) in All Gods, the Gods menu and chat hides previews when you disconnect, switch accounts or lose access. Another account on the same device sees neither your draft nor a cached question or unsent reply. Even with a [link to a plan](../../deploy/tests/plan-links-page.ts), Ichor checks the author, the linked workspace, membership in every participating workspace and whether the plan already started. Once access returns, use **Saved plans** to find drafts and started work.

See the [draft permission checks](../../deploy/tests/planning.ts) and [same-device account switch](../../deploy/tests/plan-resume-page.ts).

### Whose access does the Angel compare?

The Angel repeats the same journey with isolated, synthetic test accounts. A new Member, a returning project Owner and a second Member with the same permissions on a controlled poor connection can all read shared chat history from the first message. Drafts stay private to their authors. The comparison grants no access and changes neither sign-in nor live membership.

In **Settings → People**, neither Member can invite anyone. The project Owner can invite Members and cancel pending Member invitations in this workspace. Only the global owner can invite Owners, change roles or see account emails. A missing invitation control for a Member is expected. Losing a saved draft after a reload is a regression, even on a poor connection.

If a step cannot be observed, the Angel reports unavailable evidence for that step. A timeout alone cannot prove a permission denial. See [Delivery](delivery.md) for the comparison, [access rules](../../src/access.ts) and [member view](../../src/member.ts) for the boundaries, and the [isolated journey](../../deploy/angel-journey.ts) and [journey checks](../../deploy/tests/angel-journey.ts) for proof.

## Private skill drafts

Only the global owner sees **Make skill** on a delivered quest in an unarchived workspace. The [server](../../src/orders/skill-drafts.ts) checks that access and the quest’s eligibility on every `skills.draft` request. Guests, Members and project Owners cannot open, save, cancel or accept a draft, even if they know the quest ID. Permission to approve a release grants no access to the draft.

The same [owner-only checks](../../src/orders/skill-drafts.ts) apply to [Hero drafts](navigation.md#make-a-skill-from-a-hero), including when reopening them. A read-only trial session cannot use either workflow. The Hero must exist in an active workspace. Work from another workspace cannot supply evidence, and making a skill leaves the Hero’s history and quest drafts intact.

Saved drafts stay outside shared workspace history, Git and worker synchronization. The global owner can reopen one from the same quest or Hero. Canceling shares nothing. Only **Accept and share** sends the [reviewed revision](automation.md#make-a-skill-from-a-delivered-quest) to the shared library for owned and rented workers. See the [permission and privacy checks](../../deploy/tests/skill-drafts.ts).

## Private quest watches

Open a quest in an active workspace and choose **Watch** to follow milestones, even when someone else requested the work. **Unwatch** stops your subscription. Only the global owner can set or clear a private deadline. Forecast warnings require a quest with estimates. Changing a deadline leaves the watch alone, and unwatching keeps the deadline.

Your [settings](../../src/quest-watch.ts) stay out of shared history and other people’s views. The [server](../../src/orders/quest-watch.ts) checks your current access on every request. Removal, workspace archival or deletion ends the watch. After reinvitation or restoration, choose **Watch** again. See the [privacy and restart checks](../../deploy/tests/quest-watch.ts).

## Project ownership

The [God checks the author’s current workspace role](../../src/note-author.ts) even in a conversation that began before a role change. A project Owner can choose **Try again** on their own failed, open God chat message in that project. The [server checks the sender, project and attempt](../../src/note-retry.ts) again when tapped. The global owner can also recover an eligible project Owner’s direct message in place. The original author stays responsible for the request. Check [both workspaces, demotion and denial cases](../../deploy/tests/project-owner-note-page.ts).

Several people can be Owners of the same project. Only the permanent global owner can grant or revoke that role. The global owner always has access and cannot be demoted or removed, so every project keeps at least one Owner. Project ownership gives no authority over other workspaces, credentials, infrastructure or global administration.

In **Settings → People**, the compact summary above the roster says Owners answer all questions including sensitive ones, approve releases and manage Members. Expand **Role details** (closed initially) for shared history, Member access, project boundaries, invitation powers, global-only role changes and permanent protection.

The global owner sees **Member** and **Owner** beside each person who has joined. The selected button shows the saved role. The global owner’s own row stays compact with a single **Owner · Permanent** designation and no role or removal controls. Pending invitations show the intended role and grant no access until the person joins.

- Choose **Owner** to let someone answer **all project questions**, including sensitive ones, alongside the global owner. They can also approve releases and manage Members in this project.
- Choose **Member** to end those permissions while keeping access to shared chat and quests.
- Use the separate **Take out** action to end workspace access entirely. Only the global owner can remove a project Owner.

Check the person, project and intended access, then confirm with **Make owner**, **Make member** or **Take out**. **Cancel** keeps the saved access. Choosing the selected role does nothing.

If the list changes while you’re confirming, the dialog can close. Review the updated list. If the server rejects a stale change, refresh **People** and check the saved role or pending invitation again. Someone may already have joined. Choose and confirm the change again only if it’s still needed.

The global owner approved Member management and [release approval](delivery.md#release) within each owned project. For Bryta and Ichor the global owner approved Rafael as a project Owner, including sending wishes and answering all project questions there, even sensitive approvals. Q32 covers the original Bryta assignment. Access follows the saved project role, never an email exception.

Promotion makes [pending and new questions](recovery.md#work-needs-a-person) available immediately. Demotion removes the extra controls and scoped Inbox access for that project while keeping Member access. Removal ends workspace access. These changes apply across open pages. After a reconnect or server restart, current saved roles determine access. A page that was away during a promotion and a later removal drops that workspace when it returns. The server refuses replies and release approvals sent with revoked permissions.

The God uses the same saved role. On every turn in a shared chat it is told whether the writer is a project Owner or a Member of this workspace now, so a long conversation follows a promotion or demotion with the next message. It never treats a project Owner as “not the owner” of the project, and it still keeps global controls with the global owner. Each project Owner’s messages get a turn of their own, separate from other people’s. See the [author’s role](../../src/note-author.ts) and [God role checks](../../deploy/tests/project-owner-god.ts).

Reinviting a former Owner defaults to Member. To restore ownership, the global owner must choose Owner again. To change a pending role, cancel the invitation and invite the person again. If they have already joined, change their role in People.

### Which quests an Inbox answer unblocks

The global owner sees [Inbox questions](recovery.md#work-needs-a-person) across active projects. Project Owners see them only in projects they own. A question addressed directly to a Member stays with that recipient. Membership alone gives no access to the project Inbox.

Tap **This answer unblocks 3 quests** to see the three quests waiting only for that answer. The [count and list](../../src/web/game/inbox-impact.ts) use the same accessible quests in the question’s project. A quest in another workspace cannot change either result, even if it has the same number. If another blocker appears, the quest drops out of both without revealing private blocker details.

Demotion or removal immediately clears that project’s impact counts and lists, even for a previously open card. Archived projects stay out of Inbox. See the [member view](../../src/member.ts) and [impact privacy checks](../../deploy/tests/inbox-impact-access.ts).

### Private Inbox reminders

The global owner and project Owners can snooze an open [Inbox question](recovery.md#work-needs-a-person) from a quest or God chat only while they can answer it in that active project. The reminder is private to your account and syncs across your devices. Other people’s queues stay the same.

The [linked quest choices](../../src/inbox-snooze-targets.ts) include only unfinished quests you can see in the question’s workspace. Ichor checks recorded links and excludes unrelated or ambiguous matches, the question’s own quest, quests that depend on your answer and circular dependencies. The reminder uses the workspace and stable quest ID. A matching quest number in another workspace cannot trigger it.

At the chosen local time or on verified delivery of the linked quest, the question returns once if it still needs your answer. **Return now** clears the reminder early. In either case the question stays unanswered, the same work stays blocked and no approval is granted. Snooze leaves answer permissions, personal settings and notification defaults unchanged.

The [reminder order](../../src/orders/inbox-snooze.ts) checks current access and matches the project, question key and creation time when you set or clear a reminder. [Private storage](../../src/inbox-snooze-store.ts) rechecks current permissions and rejects changes from a stale page. Reconnecting or restarting checks eligibility again.

- If you lose access to the linked quest alone, the open question returns without revealing the quest’s details. The question also returns if the quest stops, disappears or is no longer linked.
- If you lose access to the question or another authorized person answers it, the reminder disappears and cannot bring the question back.

See the [linked quest and access checks](../../deploy/tests/inbox-snooze-quest-store.ts), [authorization checks](../../deploy/tests/inbox-snooze-auth.ts), [privacy and reconnect checks](../../deploy/tests/inbox-snooze-store.ts) and [local time and expiry checks](../../deploy/tests/inbox-snooze-state.ts).

### Visibility of conversation answers

For a shared question from the God, the server accepts the first valid direct reply from a project Owner or the global owner, whether sent in chat or through **Inbox**. If the God asks a Member directly, only that Member can answer. Stale replies and submissions made with revoked permissions receive no credit. If someone else answers first, your draft stays saved.

The [Answered label](../../src/web/game/chat.tsx) beside the reply identifies the person by name, distinguishes each project Owner from the global owner and shows the reply time. Only readers who can already see both messages see the label. It grants no additional Inbox access and reveals no private questions, hidden answer text, credentials or account emails.

The [server](../../src/conversation-answer.ts) verifies the signed-in author and the link to the question the reply resolved. Ordinary messages, automated responses and older replies with ambiguous evidence stay unlabeled. See [answering in chat](conversation.md#who-answered-a-gods-question), [answer checks](../../deploy/tests/conversation-answer.ts) and [privacy checks](../../deploy/tests/conversation-answer-privacy.ts).

### Decision visibility

[Search → Decisions](navigation.md#find-a-past-decision) uses your current permissions in each workspace, even under **All Gods**. Hidden questions and answers cannot produce matches. Masked answer text cannot match a topic or appear in results or snippets. A visible decision gives you no additional access.

After demotion or revocation, search shows only what you can still see. Opening a link checks access again at the destination, so an old result cannot open work you can no longer view.

See the [decision journal](../../src/decision-journal.ts), [Search](../../src/web/game/search.tsx), [journal checks](../../deploy/tests/decision-journal.ts) and [Search page checks](../../deploy/tests/decision-journal-page.ts).

### How the server checks a role change

The server checks each change against the current project. Invitations, cancellations and removals accept the current `peopleRev`. An Owner invitation requires it. With `people.add`, omitting `role` means Member. The server stores pending Owner addresses in `expectedOwners` until verified sign-in or cancellation. Older invitations without this field grant Member access.

The global owner can also send `people.inviteOwner` with exactly `project`, `email` and the current `peopleRev`. This can upgrade a pending Member invitation or promote a verified Member. A current verified session adds the account to both `members` and `owners` immediately. Otherwise the address stays in `expected` and the global owner’s private `expectedOwners` list until [verified sign-in](../../src/auth.ts). Pending invitations give no extra access. Only the global owner can cancel an Owner invitation with `people.unadd` (project and email). See the [invitation checks](../../deploy/tests/project-owner-invite.ts) and [restart checks](../../deploy/tests/store.ts).

The `people.role` order takes exactly the workspace ID (`project`), an existing Member’s account ID (`user`), `role` (`owner` or `member`) and the current `peopleRev` (a nonnegative safe integer). The server checks the global owner’s authority and rejects a stale revision. Missing `owners` and `peopleRev` values mean an empty list and revision zero.

An old Owner entry for someone who has left gives them no access. The next membership or role change drops that entry in the same write, advancing the revision once. Rejected requests and choosing the current role leave the record untouched.

See [PeopleView](../../src/web/settings/tabs/people.tsx), [server orders](../../src/orders/people.ts) and [access rules](../../src/access.ts). Focused checks cover the [browser role flow](../../deploy/tests/settings-page.ts), the [initial-viewport regression](../../deploy/tests/people-first-view.ts), [invitations and membership](../../deploy/tests/people.ts), [People and release controls](../../deploy/tests/project-owner-controls.ts), [conflicting requests](../../deploy/tests/rights.ts) and [live revocation and restart](../../deploy/tests/project-owner-live.ts).

## Release goal access

Only the global owner can attach or view a [release goal](delivery.md#measure-whether-a-release-helped). Project Owners can still approve a release where permitted. That permission gives them no access to the measure. The [server](../../src/release-goal-route.ts) checks the signed-in account, session and quest identity. Trial sessions and archived workspaces are ineligible. The page receives aggregate times and counts. Individual histories and verification receipts stay private. No new tracking or external data is used.

For each automatic read, [Ichor](../../src/release-goals.ts) checks the original requester’s current account, workspace rights and eligibility for the measure before and after reading. Signing out alone leaves those rights intact. Revocation blocks a pending read or discards one already in progress. Restoring access cannot fill in a sample saved as unavailable.

Each viewer needs current access even for saved results. Losing access hides the result without deleting it. See the [revocation checks](../../deploy/tests/release-goals.ts) and [quest page checks](../../deploy/tests/release-goal-ui.ts).

## When a control is missing

Check the workspace, the user’s role, who requested the quest and its current state. For example a member may pause a shared quest, but **Go** and **Stop** require their own wish. Members and project Owners can [send wishes and create quests](conversation.md#what-happens-after-send) directly in each workspace they belong to. Project Owners can approve a push and [put a quest first](quests.md#quest-priority-and-queue-order) within their project. Joining, taking a quest back and choosing the first quest across all workspaces require the global owner. A visible settings tab does not grant every operation within it. Members see a reduced [quota view](../quota.md).

## Quest deadline privacy

Only the global owner can see, set, edit or clear a [quest deadline](quests.md#set-a-quest-deadline). Project Owners, Members and guests have no deadline controls. The [member view](../../src/member.ts) omits both the deadline and its revision from initial data and live updates.

The [`quest.deadline` order](../../src/orders/quest-deadline.ts) checks current global ownership and rejects impersonated requests, missing quests and archived workspaces. Each accepted change advances the deadline revision, including a clear. An unauthorized or [outdated request](recovery.md#recover-a-deadline-edit) leaves the saved value untouched. See the [permission and persistence checks](../../deploy/tests/quest-deadline-store.ts).

The [deadline warning](recovery.md#when-a-deadline-warning-returns) is private to the global owner. Project Owners and Members can follow shared work without receiving the target, the warning or its saved forecast and dependency details. Each warning belongs to one workspace, quest and saved deadline revision. A Q1 in a different workspace cannot trigger or clear it. See the [warning identity and delivery rules](../../src/deadline-alerts.ts) and [access and isolation checks](../../deploy/tests/deadline-alerts.ts).

## When two workspaces have Q1

Members see and can act on quests only in workspaces they belong to. Knowing another quest’s internal ID gives no access to its details or updates.

With the owner’s bearer key, use `/api/quest/1?project=Harbor` to read or change Harbor’s Q1. Supply one workspace ID or exact name. IDs take precedence. If a name is shared, use the workspace ID. Without a project, the number must be unique across all workspaces, including archived ones. An ambiguous request returns 409 without making a change. An internal quest ID works on its own, but pairing it with the wrong workspace returns 404.

See the [quest resolver](../../src/quest-ref.ts), [API routes](../../src/main.ts), [two-workspace API check](../../deploy/tests/quest-project-api.ts) and [member privacy check](../../deploy/tests/rights.ts).

## What Search can show

[Quest filters](navigation.md#search-for-quests) narrow results within the selected workspace. Choose **All Gods** when available to include other workspaces you can access. Removing a filter never grants access.

**My** matches your signed-in account only when the original requester is known to be you. If the requester is unknown, the quest matches neither you nor other requesters. Remove the requester filter to include those quests. Hidden screenshots cannot make a quest match **With screenshots** or change the count you see.

If you lose access to a workspace, its results disappear when Search receives the change. After reconnecting, Search uses your current permissions. An old result link cannot restore access.

See [search visibility](../../src/search.ts), the [member view](../../src/member.ts), [search privacy checks](../../deploy/tests/search.ts) and [filter panel checks](../../deploy/tests/search-filter-panel.ts).

## Adding a capability

Check the route, [order and action rules](../../src/rights.ts), handler and [outgoing member fields](../../src/member.ts) together. Scope a member order to its target and permitted fields. New document fields stay hidden until allowed. Apply the same boundary to initial state, live updates, history, search and attached content. Keep credentials in [private storage](../../src/private-store.ts).

Try a second workspace with a unique name, then revoke membership with the first page open. Check that neither private data nor further updates cross the boundary.

## Delete an archived project

Only the global owner can delete a project, and only while it is archived. Open **Settings → Archive**, choose **Delete…**, review what belongs to it and type its exact name.

**Delete hides the project and preserves its records.** The project and its quests, messages, files, Leaders and routines disappear from ordinary pages, search and the API. They still take up storage. The repository, its branches, keys, logins, servers and other projects stay intact. The same repository can be added again as a new project.

Ichor blocks deletion while an agent is at work, a release or take-back is unfinished, or a rented server belongs to the project. If the project changes after your review, check the list again. Unfinished quests remain saved. If the reply gets lost, choose **Try again**. Repeating the request is safe.

Under **Deleted projects**, choose **Put back in archive**. The project stays archived and no work starts. Choose **Bring back** separately to reopen the workspace and restore member access. There is no permanent erase.

See the [deletion rules](../../src/project-delete.ts), [private marker](../../src/project-trash.ts), [race, privacy and restart checks](../../deploy/tests/project-delete.ts) and [browser checks](../../deploy/tests/project-delete-page.ts).
