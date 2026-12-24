# Get threads back

Everything that a thread says is in two places: TerraScale, and for the last changes the journal of the brain. Its files are on the server of the thread, and a safe copy of what is not pushed is on another one.

## Read threads

| You want | Do this |
|---|---|
| A list of all threads | Open `/export/threads`. It is a CSV file with id, title, project, server and dates |
| One thread | Menu of the thread, Download transcript, or open `/t/<id>/transcript` |
| Everything | Copy the database of TerraScale. Each collection in `brain.collections()` is one kind of document, and `threads` and `items` belong together by `items.thread` |

## When a server is gone

1. Open the thread. The dialog **Continue on another server** says from when its safe copy is.
2. Choose a server and press **Move**. After 15 minutes without the old server Ichor does this by itself for threads that wait or run. Settings, Threads changes the time.

The files are in `safe/` in the data folder of the server that keeps them. A `.bundle` is a Git bundle: `git clone <file>` does not need Ichor. A `.tar` is a plain archive.

## When the brain is gone

Start a new brain with the same database and the same `age` key. It reads all documents at its start. When its old disk still exists, put `ICHOR_DATA/db` in place first: its journal has what TerraScale did not get yet.

## Old folders

A thread that moved leaves its folder on the old server for two weeks. The note in the thread names it. `git worktree list` in `projects/<project>/repo.git` shows all of them.
