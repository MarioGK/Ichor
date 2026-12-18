# Multiplayer & Workspaces

Teammates on the same **NetBird** mesh share workspaces and Project Bots in real time—with no per-viewer server UI circuit and explicit attribution on every action.

---

## 1. Access Model & Roles

- **Mesh membership:** NetBird Cloud's free plan supports up to 5 users; self-hosted NetBird is unlimited.
- **Workspace roles:**
  - **`owner`** — Full administration: invites, role changes, vault reveal (step-up), unfreeze, policy edits, authority transfer/recovery, Drive learning approval, and `share.public_route`.
  - **`collaborator`** — Chats with Project Bots, runs work under workspace grants (or their own personal provider accounts), writes `aside` messages, claims `Needs you` cards, proposes Drive learnings. Write-only secret access (no reveal).
  - **`viewer`** — Read-only access to shared workspaces, threads, PoW cards, and terminal output (no PTY input, no mutations).
- **Network + app separation:** Mesh access is not authorization. Separate NetBird access groups (`noe-admin`, `noe-users`, `noe-sandboxes`) restrict sandbox-to-user-device traffic, and Noe enforces device-bound sessions on top. Optionally bind sessions to the NetBird user owning the request's source mesh IP via `IMeshProvider.ResolvePeerByAddressAsync`.

## 2. Onboarding a Teammate & Sessions

1. An owner creates an invite (`noe workspace invite` or UI). Invite tokens are hashed, role-scoped, and expire in **≤ 72 h**.
2. The teammate opens the invite URL **over the mesh** and picks a display name and passphrase (stored as PBKDF2-SHA256, 600k iterations, for step-up auth).
3. Noe issues a device-bound session cookie:
   - **`__Host-noe_session`** on HTTPS (`HttpOnly; Secure; SameSite=Strict`)
   - **`noe_session`** on desktop loopback (`HttpOnly; SameSite=Strict`)

**Step-up window (10 minutes):** Required for vault reveal (owner-only, auto-re-masks after 10 s, audited), policy edits, unfreeze, authority transfer/recovery, and member role changes. Revoking a session (`app_sessions.revoked_at`) replicates immediately.

## 3. Real-Time Shared Chat (Viewer-Independent SSE)

- Every connected teammate subscribes to the **same `stream_events` topics** (`project:{id}`, `thread:{id}`, `presence:{project}`) over their own Datastar SSE stream (`GET /sse/app`).
- **Per-viewer server state is only `(cursor, topicSet, viewer)`**—zero persistent UI circuits.
- **Render once, fan out to N:** Fragment HTML is viewer-independent and cached per `(stream_seq, kind)`. Per-viewer affordances use local Datastar signals (prefixed with `_`, never sent back on commands):
  - `data-show="$_me === 'u_42'"`
  - `data-attr:disabled="$_role === 'viewer'"`
- **Presence & typing:** Stored ephemerally in `noe-stream.db` (`presence` table). `POST /cmd/presence/typing` is throttled to once per **3 s** on the client and expires after **5 s** on the server.

## 4. Actor Attribution & `runAs`

Every message, command, event, approval, effect, and audit row carries:

- **`actorUserId`** — the human who caused it (or `system`)
- **`runAsPolicy`** — `workspace` (workspace-granted credentials) or `user:{id}` (personal provider accounts)
- **`authorityTerm`**

**No silent credential escalation.** A run started by collaborator `U` executes with `runAs = workspace` unless `U` owns the required provider account or an explicit `provider_grants` row shares it with the workspace. Otherwise the Project Bot raises a `Needs you` card asking the owner to grant access or switch to the workspace API key.

### Consumer Subscription Credentials

Personal subscription logins use each vendor's official CLI login flow inside that user's provider home:
- Claude Pro/Max: `claude /login`
- ChatGPT/Codex: `codex login`

These stay **user-scoped**, are **never** synced into the workspace vault, and run only for `runAs = user:{id}` (or explicit grants where vendor terms permit). Commercial API keys may be workspace-scoped.

## 5. `aside` Chat, Claims & Notes

### `aside` Chat (Talk to Teammates Without Waking the Bot)
Prefix a message with `aside ` or toggle `aside` in `<noe-composer>` (shortcut **`A`**). Messages store as `kind = aside`, display muted in the timeline, and are **never sent to the bot**—excluded from turn input, compaction, and handoff. Click **Promote to bot** to convert one into a normal message.

### Atomic First-Responder `Needs you` Claim
`Needs you` claims are serialized as an AUTH command:

```sql
UPDATE needs_you
SET state = 'claimed', claimed_by = @user, claimed_at_ms = @now, version = version + 1
WHERE request_id = @id AND state = 'open' AND version = @v
RETURNING *;
```

The first responder sees the editable card; everyone else sees `"Claimed by <Name>"` streamed live. Claims expire after **10 minutes** of inactivity via a persisted `queue_items` deadline, reopening the request.

### Private Notes & Drive Learning Gate
- **Private user notes** (`user_notes`, `R-CAS`) are injected **only** into runs where `actorUserId` matches that user.
- **Shared team notes** live in the Project Drive (`BOT.md`, `TEAM.md`, `NOTES.md`, `DIGEST.md`, `pages/`, `reports/`, `handoffs/`).
- When a collaborator's correction would update `BOT.md` or `TEAM.md`, Noe creates a `drive_learning_proposals` row. With `drive_learning_requires_owner_approval = true` (default for multi-member workspaces), only an owner's approval applies the version-CAS write. Owners' own edits apply directly.

## 6. Read-Only Shared Snapshot Links

Share a **frozen, read-only** PoW card, Page, report, or thread excerpt without granting session access, live bot control, or credentials:

- **Token format:** `snap_<snapshotId>.<expiryEpoch>.<base64url(HMAC-SHA256(k_share, snapshotId|contentDigest|expiry))>`
- **Revocation:** Revoke individual links (`revoked_at`), or rotate vault key `k_share` to revoke all links at once.
- **Listener scoping:** Served at `GET /s/{token}` on the **private listener** by default. Served on the **public listener** only if an owner sets `share.public_route = true` in `noe.toml`.
- **Sandboxed rendering:** Frozen HTML renders inside `<iframe sandbox srcdoc>` with **no `allow-scripts`** and `Content-Security-Policy: default-src 'none'; img-src data:; style-src 'unsafe-inline'`. Images are inlined as `data:` URIs at freeze time. Every view is rate-limited, counted, and audited.

## 7. Key Tables & CLI

| Table (in `noe.db` unless noted) | Class | Purpose |
|---|---|---|
| `users`, `workspaces`, `workspace_members`, `invites` | `AUTH` | Identity, membership, roles, ≤ 72 h invites |
| `workspace_projects` | `R-SET` | Project links across workspaces |
| `app_sessions`, `devices` | `AUTH` | Device-bound sessions, instant revocation, push links |
| `shared_snapshots` | `AUTH` | Frozen CAS HTML/JSON snapshots, expiry, view counts |
| `user_notes` | `R-CAS` | Private per-user, per-project notes |
| `drive_learning_proposals` | `AUTH` | Owner approval gate for `BOT.md` / `TEAM.md` updates |
| `provider_grants` | `AUTH` | Explicit workspace/user grants for provider accounts |
| `audit_log` | `R-APPEND` | Immutable actor, `runAs`, `authorityTerm`, action digest |
| `presence` (`noe-stream.db`) | `L` | Ephemeral online/away/typing state |

```bash
noe workspace create | invite | members | role | remove
noe share create | list | revoke
```
