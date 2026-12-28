# Ichor product handbook

A workspace brings together a project, the people who can use it and its God. Choose a God in the **Gods** directory to open workspace chat. A wish in chat can become a quest. A Leader plans it, builders make changes, and an Angel checks the result. Follow the quest through delivery to see what actually shipped.

## Find a feature

| I want to… | Start here |
| --- | --- |
| Open God chat, Quests, private priorities, a diff or history | [Getting around](navigation.md) |
| Invite someone or check what they can see and change | [Access and privacy](access.md) |
| Ask the God, refine a wish or track a follow-up | [Conversations](conversation.md) |
| Brainstorm privately or coordinate several projects before Start | [Plan first and Grand Quests](planning.md) |
| Dictate, share a file or mark a screenshot | [Voice and attachments](media.md) |
| Understand a plan, queue, campaign or state change | [Quest lifecycle](quests.md) |
| Answer a question, manage alerts or recover stalled work | [Decisions and recovery](recovery.md) |
| Check proof, release a change or take it back | [Delivery](delivery.md) |
| Find where a thread runs or manage rented capacity | [Servers and threads](fleet.md) |
| Choose models or understand a limit | [Models and quota](models.md) |
| Authorize or stop a policy, schedule work, maintain memory or edit instructions | [Policies, routines, files and skills](automation.md) |
| Run, inspect, pause or deploy Ichor | [Operations](operations.md) |
| Find a control by intent, compare choices or check exclusions | [Control index](capabilities.md) |
| Look up a route, setting, permission, order or stored type | [Generated reference](reference.md) |

## Decide when to ask

For Ichor, ask the owner before implementing a major change. Describe the current behavior, proposed result, trade-offs and affected guides. Wait for a clear decision in the thread or [owner question](recovery.md). Keep the decision with the work so other agents can reuse it for the same scope. If declined, preserve the existing behavior and guide. Reopen the decision if the impact materially expands.

| Example | Action |
| --- | --- |
| Replace the quest approval workflow, remove a core feature, change permissions or migrate stored data | Ask before implementation, even for a small diff. |
| Implement the specific proposal the owner approved | Update the relevant guide and proof in the same change automatically. |
| Fix a broken link, restore documented behavior or clarify current behavior | Proceed directly and edit only what needs correction. |

A handbook edit that changes what users are promised follows the same approval rule. Before delivery, the reviewer checks the agreed scope, working behavior and guide together.

## Keep work across threads

1. Before planning, read the relevant guides and their linked checks. Compare the latest main branch with your starting point. Identify what must keep working, including member access, saved work and recovery after interruption.
2. Put the affected guide in the plan alongside the implementation and tests. Give one task responsibility for each shared page. Record unfinished work and decisions on the quest so a later thread can pick them up. Only describe shipped behavior here.
3. Change the smallest relevant section in the same commit as the feature. Explain who can use it, how to reach it, the visible result, what happens on failure and how to verify it. Link the source and regression check. For a new area, add a page and link it here.
4. After integrating concurrent changes, compare both versions of overlapping sections. Preserve the other feature and its checks. Rebuild the reference from the combined code with `bun deploy/product-docs.ts --write`. Never resolve a generated conflict by picking one side.
5. Run `bun deploy/tests/product-docs.ts` and the feature checks. Try the path as its intended user. Include evidence on the quest. The reference check detects changed tables, unlisted pages and broken local file links. A person or agent still needs to check the meaning of the prose.

For code ownership see [design](../design.md). For interface conventions see [UI](../ui.md). The [repository instructions](../../AGENTS.md) apply to every change.
