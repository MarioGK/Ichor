# Homelab Quickstart

Set up an always-on **anchor** node on your homelab or small VPS, connect it over **NetBird**, optionally wire **Agent 37** sandboxes, join your laptop, and onboard your first GitHub repository.

## Prerequisites

- **Anchor host:** 24/7 Linux x64 machine (homelab box, NAS VM, or small VPS) with persistent disk for `/var/lib/noe`.
- **.NET 11 SDK (`11.0.100`)** if building from source (`global.json`). No Node.js or frontend build toolchain is required.
- **NetBird** account (Cloud free tier supports up to 5 users; self-hosted is unlimited) or your own private HTTPS ingress.
- **GitHub App** with repository access for webhooks, Check Runs, and PR merging.
- **Agent 37 API key** *(optional)* for autoscaled cloud sandboxes, plus LLM API keys (e.g., DeepSeek Flash, Meta Muse Ember 1.1, frontier models).
- **DNS control** (e.g., Cloudflare) if using ACME DNS-01 certificates for `noe.<domain>`.

## 1. Choose Your NetBird Deployment

Noe separates the **private UI listener** (UI, Datastar SSE, commands, uploads, PTY WebSocket) from the **public webhook listener** (`/hooks/*`, plus `/s/*` only if `share.public_route = true`).

| Deployment | Flag | Private UI (mesh-only) | Public webhooks | Notes |
|---|---|---|---|---|
| **NetBird Cloud + BYOP** | `cloud-byop` | Anchor terminates TLS itself on its mesh IP (`noe.<domain>` via ACME DNS-01 or cert file). | NetBird public route or `netbird expose` → anchor public listener (`hooks.<domain>`). | Shared Cloud clusters lack NetBird's `Private` reverse-proxy capability; Noe never relies on it there. |
| **Self-hosted NetBird** | `self-hosted` | Embedded proxy route in `Private` mode → anchor private listener. | Embedded proxy public path route → public listener. | `noe init` verifies the `Private` capability and certificate readiness. |
| **Direct private HTTPS** | `direct` | Kestrel HTTPS on the mesh IP with a publicly trusted DNS-01 certificate. | Any public ingress/tunnel → public listener. | Simplest trust setup for iOS PWA push notifications. |

Recommended NetBird access groups: `noe-admin` (anchor & owner desktops), `noe-users` (teammate devices), and `noe-sandboxes` (Agent 37 guests). Configure NetBird ACLs to block sandbox-to-user-device traffic.

## 2. Build and Initialize the Anchor

```bash
git clone https://github.com/MarioGK/Noe.git
cd Noe
dotnet publish src/Noe.Host -c Release -r linux-x64 --self-contained false -o /opt/noe

noe init --role anchor --mesh-deployment cloud-byop
```

`noe init` bootstraps the random vault encryption key (with optional password-derived wrapping key), generates `noe.toml`, registers the private and public Kestrel listeners, and walks through NetBird and GitHub App setup.

## 3. Review `noe.toml`

Key sections for an anchor node (full reference in the v2 plan §24.1):

```toml
[node]
role = "anchor"                      # anchor | desktop | worker | sandbox | builder
name = "homelab"
data_dir = "/var/lib/noe"

[authority]
mode = "anchor"                      # anchor (Mode A, default) | quorum (Mode B)
voters = []                          # quorum only: 3 (or 5) coordinator-eligible peers
recover_requires_step_up = true

[web]
# Direct Kestrel TLS defaults to 8443/9443 below; reverse-proxied HTTP deployments (Dockerfile, Compose, systemd) default to 8420/8421.
private_listen = "https://0.0.0.0:8443"         # UI, SSE, commands, uploads, PTY (mesh only)
public_listen  = "https://0.0.0.0:9443"         # /hooks/* (+ /s/* when share.public_route = true)
private_hostname = "noe.example.dev"
public_hostname  = "hooks.example.dev"
protocols = "Http1AndHttp2"                     # or Http1AndHttp2AndHttp3 (requires libmsquic)
loopback_port = 18400                           # desktop shell (HTTP/1.1, bootstrap cookie)
certificate = { source = "acme-dns01", provider = "cloudflare", token_secret = "dns-token" }
theme_default = "oled"                          # oled (#000000) | light

[web.sse]
keepalive_seconds = 15
token_flush_ms = 40                             # 30–60
badge_flush_ms = 500                            # 250–1000
replay_cursor_ttl_seconds = 600
max_lag_events = 10000
max_lag_bytes = 4194304
flush_timeout_seconds = 10

[storage]
noe_db_synchronous = "FULL"
stream_db_synchronous = "NORMAL"
stream_retention_rows = 100000
stream_retention_hours = 24
writer_max_batch = 256
writer_max_batch_delay_ms = 2
writer_max_batch_bytes = 1048576
cache_size_mb = 64
mmap_size_mb = 256
journal_size_limit_mb = 128

[mesh]
provider = "netbird"                            # netbird | tailscale
deployment = "cloud-byop"                       # cloud-byop | self-hosted | direct
management_url = "https://api.netbird.io"
admin_token_secret = "netbird-admin"            # vault reference (admin replicas only)
sandbox_transport = "netstack"                  # netstack | nblink (never both)

[sandboxes.agent37]
api_base = "https://api.agent37.com/v1"
guest_port = 18420
native_auto_sleep = true
native_idle_timeout_seconds = 3600              # safety net only
native_auto_wake = false
native_auto_delete = false                      # sent as auto_delete_seconds: null
idle_sleep_minutes = 12
idle_delete_days = 10
heartbeat_minutes_while_held = 10
monthly_budget_usd = 60
soft_cap_pct = 80

[[sandboxes.pools]]
name = "default"
runtime_type = "default"
region = "us"
shape = "4x16"
disk_gb = 40                                    # explicit (platform default is 12 GB)
trust_groups = ["private", "sensitive"]

[[sandboxes.pools]]
name = "public"
runtime_type = "default"
region = "us"
shape = "4x16"
disk_gb = 40
trust_groups = ["public"]                       # never co-located with private groups

[[sandboxes.pools]]
name = "vm"
runtime_type = "vm"
region = "eu"
shape = "4x32"
disk_gb = 80                                    # max 100 GB on vm

[events]
max_runs_per_hour = 60
max_runs_per_day = 500
coalesce_max_delay_seconds = 120
auto_disable_after_failures = 10
untrusted_handlers_out_of_process = true

[push]
escalation_delay_seconds = 180

[share]
public_route = false
default_expiry_days = 14

[workspaces]
drive_learning_requires_owner_approval = true
```

## 4. Store Secrets and Start the Anchor

```bash
# Secrets are encrypted with AES-256-GCM in noe.db (replicated only to Admin peers)
noe secret set deepseek-api-key
noe secret set agent37-api-key
noe secret set github-app-key

# Start foreground or install the anchor service/container (deploy/noe.service or deploy/docker-compose.anchor.yml)
noe up

# Verify everything end to end
noe doctor
```

`noe doctor` checks NetBird capability, TLS certificates, Agent 37 balance and RAM tier, SQLite integrity, GitHub branch protection and App bypass rules, orphaned sandboxes or peers, golden image staleness, and harness parity.

## 5. Agent 37 Sizing & Cost Budgeting

Agent 37 bills **$0.08/GB-mo** for both persistent disks and stored snapshots.

| Shape / Pool | Compute (awake 24×7) | Disk requested | Total awake 24×7 | Total asleep 24×7 |
|---|---|---|---|---|
| `default` (gVisor, US) 4 vCPU / 16 GB | `$14.40/mo` | 12 GB (platform default) | `$15.36/mo` | `$0.96/mo` |
| `default` (gVisor, US) 4 vCPU / 16 GB | `$14.40/mo` | **40 GB** (Noe default) | **`$17.60/mo`** | **`$3.20/mo`** |
| `vm` (KVM) 4/16 or 4/32 | ≈2.5× default | 40–100 GB (max **100 GB**) | Varies by shape | `$0.08/GB-mo` |

**Worked example:** Three `default` sandboxes awake 8 h/day:
- Compute: `3 × $14.40 × 1/3 ≈ $14.40/mo`
- Disk: `3 × 40 GB × $0.08 = $9.60/mo`
- Snapshots (~12 GB): `12 × $0.08 ≈ $0.96/mo`
- **Total: ≈ `$25/mo`**

Noe configures `auto_sleep: true`, `idle_timeout_seconds: 3600` (safety net), **`auto_wake: false`**, and **`auto_delete_seconds: null`**. Reactive sleep runs after `idle_sleep_minutes` (default 12 min), and deletion runs after `idle_delete_days` (default 10 days) **only after verified evacuation**. Disks continue billing while asleep, so budget alerts fire at `soft_cap_pct` (80%) and stop new reservations at 100% while protecting running turns.

**Golden images:** Build private templates from `docker/` (`linux/amd64`, pinned in `docker/manifest/toolchain.lock.json`) using `noe image build` and verify hygiene with `noe image hygiene-test`. Noe never publishes public images containing vendor CLIs. CI warns above **12 GB** and fails at the 15 GB platform limit.

## 6. Join Your Laptop (and Optional Mode B Quorum)

```bash
# On the laptop (installs role = desktop, loopback UI on :18400)
noe join "<enrollment-uri-from-anchor>"
noe up
```

- **Mode A (default — anchor + laptop):** If your laptop closes, the anchor keeps receiving webhooks, dispatching work, verifying PRs, and merging. If the anchor goes offline, your laptop keeps reading replicas and running owned threads under held grants, while authoritative commands queue as `pending_authority`. Transfer cleanly with `noe authority transfer --to laptop`, or recover when the anchor is confirmed down with `noe authority recover --force` (owner step-up required).
- **Mode B (optional automatic failover — 3 voters):** Add a reliable worker or witness node, set `mode = "quorum"` and `voters = ["homelab", "laptop", "nas"]` in `noe.toml`. A majority-committed `DotNext.Net.Cluster` Raft log lets the remaining two voters elect a new authority automatically. **Sandboxes never vote.**

## 7. Onboard a Repository

```bash
noe project add https://github.com/you/repo.git
noe project onboard your-repo
```

Add `.noe/policy.toml` to your repository's **default (trusted base) branch**:

```toml
schema = 2

[merge]
auto_merge = true
method = "squash"
prefer_merge_queue = true
require_strict_up_to_date = true        # App must NOT be in branch-protection bypass
max_update_attempts = 3
required_checks = ["build", "test", "lint"]
external_checks = [
  { name = "ci / test", app = "github-actions" },
]

[checks.build]
command = ["dotnet", "build", "-c", "Release"]
timeout_minutes = 20
[checks.test]
command = ["dotnet", "test", "-c", "Release", "--no-build"]
timeout_minutes = 30
[checks.lint]
command = ["dotnet", "format", "--verify-no-changes"]

[trust]
group = "private"                       # private | public | sensitive
```

Policy changes, handler changes (`.noe/events/**`), and agent/skill definitions (`.noe/agents/**`, `.noe/skills/**`) take effect **only from the trusted base revision**. A small default protected-path set (`.github/workflows/**`, `CODEOWNERS`, `.noe/**`, `deploy/**`, `infra/**`, etc.) requires a 1-tap owner approval; ordinary PRs merge autonomously.

## 8. Mobile PWA & Push Notifications

1. Open `https://noe.<domain>` on your phone over NetBird.
2. On **iOS 16.4+**, tap **Share → Add to Home Screen** first, then launch the installed app.
3. Click **Enable notifications** (a user gesture is required for `Notification.requestPermission()`).
4. `Needs you` pushes escalate after `escalation_delay_seconds` (**180 s**) if your desktop was active within the last 3 minutes. Answering on any device cancels the pending push.

## 9. Common CLI Commands

| Task | Command |
|---|---|
| Node lifecycle & checks | `noe up \| down \| status \| doctor` |
| Authority Mode A/B | `noe authority status \| transfer --to <peer> \| recover --force` |
| Peers | `noe peer list \| revoke \| retire` |
| Emergency merge freeze | `noe project freeze <slug>` · `noe project unfreeze <slug>` |
| Vault rotation | `noe secret set \| import \| list \| rm \| rotate` |
| MCP & skills | `noe mcp add \| import \| auth \| list \| rm` · `noe skill add \| list \| sync \| rm` |
| Sandboxes | `noe sandbox list \| wake \| sleep \| evacuate \| delete \| logs \| migrate` |
| Golden images | `noe image build \| status \| snapshots \| prune \| hygiene-test` |
| Events & replay | `noe events tail \| emit \| handlers \| dry-run <handler> <event.json> \| replay <runId>` |
| Execution ledger | `noe ledger unsettled \| reconcile <effectId> \| resolve <effectId>` |
| Backups & restore drill | `noe backup create \| list` · `noe restore --from … --into … \| drill` |
