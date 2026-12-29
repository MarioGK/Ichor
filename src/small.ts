/**
 * Pure rules for the fast lane (small quests): forbidden-place path checks,
 * git diff -z parsing, effort adjustment with allowed-model limit tracking,
 * and small-quest main-chain verification. No store, no git, no servers.
 */

import type { Prove } from "./types.ts"

export type ChangedFile = { status: string; path: string }

export const SMALL_MAX_FILES = 8

/** What fits the fast lane, in the same words for the God, the builder and the Angel. Files are counted by forbiddenSmall, never by a model. */
export const SMALL_SCOPE = "one clear result in one area that is quickly built and checked. The test, guide and styles it needs belong to it, and keeping other behavior, access and the phone layout as they are does not make it bigger"

/** For the God. Being wrong is safe: the builder, the changed files and the Angel can each still send a quest to a Leader. */
export const SMALL_RULE = `Set "small" on every quest. true: ${SMALL_SCOPE}, such as moving, restyling or rewording something, or a known small fix. false: changing sign-in, access, keys, money, saved data, deletion, release or engine work; several independent results; a redesign; a new feature; or a fault whose cause is unknown.`

/**
 * Exact src/ paths that never go the fast lane: the engine, who may enter and see,
 * keys, money, saved data, deleting and going live.
 */
export const ICHOR_ENGINE_PATHS: ReadonlySet<string> = new Set([
  "src/quests.ts",
  "src/god.ts",
  "src/small.ts",
  "src/prompts.ts",
  "src/models.ts",
  "src/t3.ts",
  "src/git.ts",
  "src/going.ts",
  "src/servers.ts",
  "src/relay.ts",
  "src/elastic.ts",
  "src/agent37.ts",
  "src/main.ts",
  "src/rooms.ts",
  "src/home.ts",
  "src/media.ts",
  "src/webpush.ts",
  "src/push.ts",
  "src/quota.ts",
  "src/about.ts",
  "src/absent.ts",
  "src/add.ts",
  "src/after.ts",
  "src/agent.ts",
  "src/agent-say.ts",
  "src/agents.ts",
  "src/asked.ts",
  "src/behind.ts",
  "src/builds-on.ts",
  "src/care.ts",
  "src/catalog.ts",
  "src/changes.ts",
  "src/check-recheck.ts",
  "src/clock.ts",
  "src/cut.ts",
  "src/deferred.ts",
  "src/feed.ts",
  "src/files.ts",
  "src/film.ts",
  "src/first.ts",
  "src/fresh-notes.ts",
  "src/github.ts",
  "src/github-app.ts",
  "src/gods-home.ts",
  "src/groups.ts",
  "src/habits.ts",
  "src/hear.ts",
  "src/hearing.ts",
  "src/history.ts",
  "src/ill.ts",
  "src/lane.ts",
  "src/leaders.ts",
  "src/leftovers.ts",
  "src/lessons.ts",
  "src/line.ts",
  "src/live-try.ts",
  "src/logo.ts",
  "src/model-view.ts",
  "src/move.ts",
  "src/move-proofs.ts",
  "src/moved.ts",
  "src/near.ts",
  "src/own.ts",
  "src/owner-view.ts",
  "src/proof.ts",
  "src/proving.ts",
  "src/quota-live.ts",
  "src/quota-parse.ts",
  "src/review-only.ts",
  "src/same.ts",
  "src/saying.ts",
  "src/schedules.ts",
  "src/schedule-recovery.ts",
  "src/search.ts",
  "src/shared.ts",
  "src/shop.ts",
  "src/skills.ts",
  "src/slow.ts",
  "src/speech.ts",
  "src/spread.ts",
  "src/structure.ts",
  "src/stuck.ts",
  "src/suggest.ts",
  "src/takeback.ts",
  "src/thread-pending.ts",
  "src/threads.ts",
  "src/tighten.ts",
  "src/todos.ts",
  "src/touched.ts",
  "src/train.ts",
  "src/model-list.ts",
  "src/orders.ts",
  "src/orders/agent.ts",
  "src/orders/home.ts",
  "src/orders/leader.ts",
  "src/orders/memory.ts",
  "src/orders/people.ts",
  "src/orders/quest.ts",
  "src/orders/model.ts",
  "src/orders/server.ts",
  "src/teach-try.ts",
  "src/taught.ts",
  "src/teach.ts",
  "src/undo.ts",
  "src/undo-data.ts",
  "src/undo-train.ts",
  "src/unpack.ts",
  "src/task-dispatch.ts",
  "src/task-routing.ts",
  "src/task-routing-media.ts",
  "src/flash-work.ts",
  "src/task-routing-match.ts",
  "src/together.ts",
  "src/tryout.ts",
  "src/turn.ts",
  "src/types.ts",
  "src/voice.ts",
  "src/wait-chain.ts",
  "src/wake-block.ts",
  "src/zip.ts",
  "src/hear.py",
  // State writers and the boundaries where private text is filtered before saving or sending.
  "src/agent-workshop.ts",
  "src/campaign.ts",
  "src/parts.ts",
  "src/proof-evidence.ts",
  "src/proof-scope.ts",
  "src/proven.ts",
  "src/quick-answer.ts",
  "src/voice-results.ts",
  "src/words.ts",
  // Views that construct or dispatch release actions on the owner’s behalf.
  "src/web/game/board.tsx",
  "src/web/game/quest.tsx",
  "src/web/game/golive.tsx",
  "src/web/game/chat.tsx",
  "src/web/game/glance.ts",
  "src/web/game/search.tsx",
  "src/web/game/world.tsx",
  "src/web/quest.tsx",
  "src/web/game/chat/requests.tsx",
  "src/web/game/board/priorities.tsx",
  "src/web/game/board/progress.tsx",
  // Controls that can discard saved work, change access, handle keys, or start paid servers.
  "src/web/add.tsx",
  "src/web/add-branch.ts",
  "src/web/agent.tsx",
  "src/web/app.tsx",
  "src/web/attach.ts",
  "src/web/attach-folder.tsx",
  "src/web/chip.tsx",
  "src/web/cite.tsx",
  "src/web/composer.tsx",
  "src/web/device.ts",
  "src/web/dictation.tsx",
  "src/web/folder.tsx",
  "src/web/fresh.tsx",
  "src/web/game/gate.tsx",
  "src/web/game/github.tsx",
  "src/web/game/heroes.tsx",
  "src/web/game/notes.tsx",
  "src/web/game/question.tsx",
  "src/web/game/servers.tsx",
  "src/web/game/takeback.tsx",
  "src/web/habits.tsx",
  "src/web/kept-text.ts",
  "src/web/live.ts",
  "src/web/models.tsx",
  "src/web/notify.tsx",
  "src/web/outbox.ts",
  "src/web/promises.tsx",
  "src/web/schedules.tsx",
  "src/web/settings/save.ts",
  "src/web/settings/tabs/github.tsx",
  "src/web/settings/rent-parts.tsx",
  "src/web/game/servers-rent-panel.tsx",
  "src/web/settings/tabs/live.tsx",
  "src/web/settings/tabs/memory.tsx",
  "src/web/settings/tabs/people.tsx",
  "src/web/settings/tabs/end.tsx",
  "src/web/share-pending.ts",
  "src/web/skills.tsx",
  "src/web/sw.js",
  "src/web/teach/cards.tsx",
  "src/web/teach/deepseek.tsx",
  "src/web/teach/try.tsx",
  "src/web/todo.tsx",
  "src/web/ui.tsx",
  "src/web/upload.ts",
  "src/web/upload-limits.ts",
  "src/web/voice/keep.ts",
  "src/web/voice/take.ts",
  "src/web/voice-upload.ts",
  "src/web/worker.ts",
])

/** Path words that never belong in the fast lane (checked after splitting punctuation and camelCase). */
export const FORBIDDEN_WORDS: ReadonlySet<string> = new Set([
  "engine", "auth", "login", "signin", "session", "oauth", "password",
  "secret", "key", "keys", "token", "credential", "permission",
  "store", "storage", "database", "db", "schema", "migration", "sql",
  "payment", "billing", "invoice", "checkout", "price", "pricing",
  "delete", "remove", "cleanup", "purge",
  "deploy", "release",
  "authentication", "authorization", "signup", "signout", "logout", "access",
  "rights", "allow", "member", "invite", "money", "rent", "wallet", "cost",
])

const LOCK_FILES = new Set([
  "bun.lock",
  "bun.lockb",
  "package-lock.json",
  "npm-shrinkwrap.json",
  "yarn.lock",
  "pnpm-lock.yaml",
  "pnpm-lock.yml",
  "cargo.lock",
  "poetry.lock",
  "pipfile.lock",
  "uv.lock",
  "gemfile.lock",
  "composer.lock",
  "go.sum",
  "flake.lock",
  "mix.lock",
  "podfile.lock",
  "pubspec.lock",
  "packages.lock.json",
  "gradle.lockfile",
])

const CI_FILES = new Set([
  ".gitlab-ci.yml",
  ".gitlab-ci.yaml",
  ".travis.yml",
  "jenkinsfile",
  "azure-pipelines.yml",
  "azure-pipelines.yaml",
  "bitbucket-pipelines.yml",
  ".drone.yml",
  "cloudbuild.yml",
  "cloudbuild.yaml",
])

const INFRA_DIRS = new Set([
  "infra",
  "infrastructure",
  "terraform",
  "tofu",
  "k8s",
  "kubernetes",
  "helm",
  "ansible",
  "pulumi",
  "cdk",
  "cloudformation",
  "systemd",
])

const INFRA_FILES = new Set([
  "fly.toml",
  "render.yaml",
  "vercel.json",
  "netlify.toml",
  "wrangler.toml",
  "wrangler.json",
  "wrangler.jsonc",
  "procfile",
  "caddyfile",
  "nginx.conf",
  "haproxy.cfg",
  "kustomization.yaml",
  "kustomization.yml",
  "chart.yaml",
  "skaffold.yaml",
  "vagrantfile",
  "nixpacks.toml",
  "railway.json",
  "railway.toml",
  "pulumi.yaml",
  "pulumi.yml",
  "serverless.yml",
  "serverless.yaml",
  "samconfig.toml",
])

const DEPLOY_TEST_FILES = new Set([
  "deploy/trial.ts",
  "deploy/shots.ts",
  "deploy/smoke.ts",
  "deploy/push.ts",
  "deploy/made-up.ts",
])

/** Normalizes a repository-relative path for consistent matching. */
export function normalizePath(p: string): string {
  return p.trim().replace(/\\/g, "/").replace(/^(\.\/)+/, "").replace(/^\/+/, "").replace(/\/+/g, "/")
}

/** Splits a path into words at punctuation, camelCase and letter/digit boundaries. */
export function pathWords(filePath: string): string[] {
  const out: string[] = []
  const segments = filePath.split(/[^A-Za-z0-9]+/).filter(Boolean)
  for (let i = 1; i < segments.length; i++) {
    // sign-in.ts and log_in.ts have the same meaning as signIn.ts and logIn.ts.
    out.push((segments[i - 1]! + segments[i]!).toLowerCase())
  }
  for (const seg of segments) {
    const lower = seg.toLowerCase()
    out.push(lower)
    const split = seg
      .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
      .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
      .replace(/([A-Za-z])([0-9])/g, "$1 $2")
      .replace(/([0-9])([A-Za-z])/g, "$1 $2")
      .split(" ")
    for (let i = 0; i < split.length; i++) {
      const wl = split[i]!.toLowerCase()
      if (wl && wl !== lower) out.push(wl)
      if (i + 1 < split.length) {
        const pair = wl + split[i + 1]!.toLowerCase()
        if (pair && pair !== lower) out.push(pair)
      }
    }
  }
  return out
}

/** Test files under deploy/ that are allowed despite the word "deploy" in their path. */
export function isDeployTestException(normPath: string): boolean {
  const lower = normPath.toLowerCase()
  return (lower.startsWith("deploy/tests/") && lower.length > "deploy/tests/".length) || DEPLOY_TEST_FILES.has(lower)
}

/**
 * In Ichor's own repository only the page is open to the fast lane. The rest of src/ runs the engine, keeps data or
 * decides who may do what, so a new server file is closed from its first day and nobody has to add it to a list.
 */
export function ichorPathReason(rawPath: string): string | undefined {
  const norm = normalizePath(rawPath), lower = norm.toLowerCase()
  if (!lower.startsWith("src/")) return undefined
  if (!lower.startsWith("src/web/")) return `Touches Ichor outside its page (${norm}).`
  const word = pathWords(norm).find(w => w === "admin" || w === "policy" || w === "policies")
  return word && `Touches forbidden area "${word}" (${norm}).`
}

const VISIBLE = /\.(?:css|scss|sass|less|styl|[jt]sx|vue|svelte|astro|html?|svg)$/i
const NOT_SHOWN = /(?:^|\/)(?:tests?|__tests__|specs?|e2e|fixtures?|trials?)\/|^docs?\/|\.(?:test|spec|stories)\.[^/]+$/i

/** True when a changed file draws a page. Tests and guides draw nothing. */
export const changesPage = (files: readonly ChangedFile[]): boolean =>
  files.some(f => VISIBLE.test(f.path) && !NOT_SHOWN.test(normalizePath(f.path)))

/** Asked of the independent Angel for every visible small change. It stays unproven until the Angel saves a picture. */
export const SMALL_PICTURE: Prove = {
  picture: "The changed place as it is now, seen by the Angel at 360, 390 and 1440 px, with nothing cut off, covered or scrolling sideways.",
  why: "The change shows on a page, so somebody other than its builder looks at it.",
}

/** Returns a plain reason if a single path is forbidden in the fast lane, else undefined. */
export function forbiddenPathReason(rawPath: string): string | undefined {
  const norm = normalizePath(rawPath)
  if (!norm) return "Changed file path is empty."
  const lower = norm.toLowerCase()
  const parts = lower.split("/")
  const base = parts[parts.length - 1] ?? ""

  if (ICHOR_ENGINE_PATHS.has(lower)) return `Touches Ichor engine file (${norm}).`
  if (lower.startsWith("src/orders/")) return `Touches Ichor order handler (${norm}).`
  if (lower.startsWith("src/web/settings/")) return `Touches workspace settings (${norm}).`

  if (base === "package.json") return `Touches package.json (${norm}).`
  if (LOCK_FILES.has(base) || base.endsWith(".lock") || base.endsWith(".lockb")) return `Touches lock file (${norm}).`
  if (base.startsWith(".env")) return `Touches environment file (${norm}).`

  if (
    lower.startsWith(".github/workflows/")
    || lower.startsWith(".github/actions/")
    || lower.startsWith(".circleci/")
    || lower.startsWith(".buildkite/")
    || CI_FILES.has(base)
  ) return `Touches CI workflow (${norm}).`

  if (
    base === "dockerfile"
    || base.startsWith("dockerfile.")
    || base.endsWith(".dockerfile")
    || base === "containerfile"
    || base.startsWith("containerfile.")
    || base === ".dockerignore"
    || /^(?:docker-)?compose(?:\.[^/]+)?\.ya?ml$/.test(base)
  ) return `Touches container file (${norm}).`

  if (
    INFRA_FILES.has(base)
    || base.endsWith(".tf")
    || base.endsWith(".tfvars")
    || base.endsWith(".tf.json")
    || base.endsWith(".hcl")
    || base.endsWith(".service")
    || base.endsWith(".timer")
    || base.endsWith(".socket")
    || parts.slice(0, -1).some(d => INFRA_DIRS.has(d))
  ) return `Touches infrastructure file (${norm}).`

  const allowDeploy = isDeployTestException(lower)
  for (const w of pathWords(norm)) {
    const forbidden = FORBIDDEN_WORDS.has(w) || (w.endsWith("s") && FORBIDDEN_WORDS.has(w.slice(0, -1)))
    if (forbidden && !(allowDeploy && w === "deploy")) {
      return `Touches forbidden area "${w}" (${norm}).`
    }
  }
  return undefined
}

/**
 * Pure check of the complete changed-file list of a fast-lane commit.
 * Checks deletions and forbidden paths across every file (never truncated), then the 8-file cap.
 */
export function forbiddenSmall(files: readonly ChangedFile[], ichor = false): string | undefined {
  for (const f of files) {
    if (f.status.trim().toUpperCase().startsWith("D")) {
      return `Deletes a file (${normalizePath(f.path)}).`
    }
  }
  for (const f of files) {
    const why = forbiddenPathReason(f.path) ?? (ichor ? ichorPathReason(f.path) : undefined)
    if (why) return why
  }
  if (files.length > SMALL_MAX_FILES) {
    return `Changes ${files.length} files (at most ${SMALL_MAX_FILES} in the fast lane).`
  }
  return undefined
}

/** Extracts the raw payload between `<startTag>\0` and `<endTag>` from git script stdout. */
export function extractBlock(out: string, startTag: string, endTag: string): string | undefined {
  const marker = `${startTag}\0`
  const from = out.indexOf(marker)
  if (from < 0) return undefined
  const start = from + marker.length
  // A file name can contain the marker, including a newline after it.
  const end = out.lastIndexOf(endTag)
  if (end < start || out[end - 1] !== "\0") return undefined
  return out.slice(start, end)
}

/** Parses complete `git diff --name-status -z --no-renames` output without truncating. */
export function parseNameStatusZ(raw: string): ChangedFile[] {
  if (!raw) return []
  const tokens = raw.split("\0")
  if (tokens.length && tokens[tokens.length - 1] === "") tokens.pop()
  const out: ChangedFile[] = []
  for (let i = 0; i < tokens.length;) {
    const status = tokens[i++] ?? ""
    if (!status) continue
    const code = status[0]?.toUpperCase()
    if (code === "R" || code === "C") {
      const oldPath = tokens[i++] ?? ""
      const newPath = tokens[i++] ?? ""
      if (oldPath) out.push({ status: "D", path: oldPath })
      if (newPath) out.push({ status: "A", path: newPath })
    } else {
      const path = tokens[i++] ?? ""
      if (path) out.push({ status, path })
    }
  }
  return out
}

/** Parses complete `git diff --name-only -z` output without truncating. */
export function parseNameOnlyZ(raw: string): string[] {
  if (!raw) return []
  return raw.split("\0").filter(Boolean)
}

/** Changes the `:effort` suffix on `provider/name:effort`, only when the model already names an effort. */
export function withEffort(model: string, effort: string): string {
  const colon = model.indexOf(":")
  if (colon < 0 || !model.slice(colon + 1)) return model
  return `${model.slice(0, colon)}:${effort}`
}

/** Model name to charge limits against: the allowed model picked by pick(), even when run at another effort. */
export const limitModelOf = (run: { model: string; picked?: string }): string => run.picked ?? run.model

/**
 * Follows `commit` -> `onto` across the project's small quests from `mainTip` back to `mergeBase`.
 * Returns true only when an unbroken chain of small quests connects `mainTip` to `mergeBase`.
 */
export function allFromSmall(
  mainTip: string,
  mergeBase: string,
  smallQuests: readonly { commit?: string; onto?: string }[],
): boolean {
  if (!mainTip || !mergeBase) return false
  if (mainTip === mergeBase) return true
  const byCommit = new Map<string, string>()
  for (const q of smallQuests) {
    if (q.commit && q.onto && q.commit !== q.onto) byCommit.set(q.commit, q.onto)
  }
  let cur = mainTip
  const seen = new Set<string>()
  while (cur !== mergeBase) {
    if (seen.has(cur)) return false
    seen.add(cur)
    const prev = byCommit.get(cur)
    if (!prev) return false
    cur = prev
  }
  return true
}
