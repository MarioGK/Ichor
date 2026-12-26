# Quest lifecycle

[Handbook](README.md) · [Actions and permissions](reference.md)

## Read the quest

Start with the status sentence. It tells you what is happening, what comes next and whether anyone needs to act. The saved state describes the stage. A wait inside a stage, such as a busy server, has its own reason.

| Saved state | What happens next |
| --- | --- |
| `posted` | A wish is on the board. The engine can claim it when eligible. |
| `planning` | A Leader proposes tasks, files, dependencies and ways to prove the result. |
| `asking` | Review the proposed plan. Give **Go** or explain what needs changing. |
| `working` | Agents do their parts. Ichor joins and checks their work. A failed part can return here. |
| `judging` | An Angel reviews the combined result and evidence. Required fixes return to the team. |
| `pushing` | Passed work prepares to join the target branch. |
| `push?` | Owner approval is pending before release. Check the changes and proof. |
| `going` | The push succeeded and Ichor is checking the live version. |
| `delivered` | The configured finish condition has been met. A review-only quest delivers a report. |
| `paused` | Work has been deliberately held. Resume returns to the saved stage. |
| `stuck` | Read the diagnosis and [recovery options](recovery.md) before retrying. |
| `stopped` | Work has ended. Check the reason and permissions before starting again. |

## How the plan changes

- **Small change.** A narrow low-risk fix can skip the Leader and go to one builder and a quick Angel review. A deletion, more than eight changed files or sensitive work such as authentication, keys, storage, billing, deployment or engine changes sends it through normal planning.
- **Review only.** Every task must explicitly be a scout. Deliver findings without changing code. Splitting the review or leaving part for another quest is rejected.
- **Campaign.** A first plan over three tasks or fifteen distinct files prompts a request to split it into two to five smaller quests. Keep independently useful outcomes separate. A queued campaign step waits its turn. A true prerequisite can let planning proceed while holding implementation until the earlier work lands.
- **Parallel work.** Independent tasks can run together. Tasks naming the same file run in order. Give each task its own files and proof, including any handbook section it owns. Builders read their diffs and push their assigned branches. [Combined verification](delivery.md) follows.

Use **Pause** for a temporary hold, **Stop** to end work and **Start anyway** only after checking a named prerequisite. A question from an agent can occur within a stage. It is separate from plan approval.

See [state and controls](../../src/status.ts), [engine orders](../../src/engine/orders.ts), [review validation](../../src/review-only.ts), [campaign guidance](../cut-a-wish.md) and [task routing tests](../../deploy/tests/quest-task-routing.ts).
