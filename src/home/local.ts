/** The private files of each God in a local bare Git repository. */
import { lstat, mkdir, mkdtemp, rm } from "node:fs/promises"
import { join } from "node:path"
import type { LocalRequest, LocalResult } from "../local-files.ts"
import { looksSecret } from "../secret.ts"
import { all, home } from "../store.ts"
import type { Project } from "../types.ts"
import { slugify } from "./paths.ts"
import { planText } from "./write.ts"
import { peekInstructions, readCached } from "./read.ts"
import { MAX_FILE_BYTES, MAX_HISTORY, MAX_LIST_FILES, SECRET_REFUSAL } from "./types.ts"

const MAIN = "refs/heads/main"
const ZERO = "0".repeat(40)
const SHA = /^[0-9a-f]{40}$/
const IMPORT = "Import workspace instructions"
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })

function safePath(path: string) {
  if (!path || Buffer.byteLength(path) > 240 || /[\\:\x00-\x1f\x7f]/.test(path)) return false
  return path.split("/").every(part => part && part === part.trim() && part !== "." && part !== ".."
    && !/^(?:\.git(?:~\d+)?|\.gitmodules)$/i.test(part) && !part.endsWith("."))
}

function filename(path: string) {
  if (!safePath(path) || looksSecret(path)) throw new Error("Give a relative file path inside this God's repository.")
  return path
}

async function git(dir: string, args: string[], input?: string, index?: string) {
  const process = Bun.spawn(["git", "-C", dir, "--literal-pathspecs", ...args], {
    env: {
      PATH: Bun.env.PATH ?? "/usr/bin:/bin",
      LANG: "C",
      GIT_CEILING_DIRECTORIES: join(home, "gods"),
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_NO_REPLACE_OBJECTS: "1",
      GIT_TERMINAL_PROMPT: "0",
      GIT_AUTHOR_NAME: "Ichor",
      GIT_AUTHOR_EMAIL: "ichor@localhost",
      GIT_COMMITTER_NAME: "Ichor",
      GIT_COMMITTER_EMAIL: "ichor@localhost",
      ...(index && { GIT_INDEX_FILE: index }),
    },
    stdin: input === undefined ? "ignore" : new Blob([input]),
    stderr: "ignore",
    stdout: "pipe",
  })
  const [bytes, code] = await Promise.all([new Response(process.stdout).bytes(), process.exited])
  return { code, bytes, text: () => utf8.decode(bytes) }
}

async function checked(dir: string, args: string[], input?: string, index?: string) {
  const result = await git(dir, args, input, index)
  if (result.code) throw new Error("Git could not complete the file operation.")
  return result.text().trimEnd()
}

async function folder(path: string) {
  await mkdir(path, { recursive: true, mode: 0o700 })
  if (!(await lstat(path)).isDirectory()) throw new Error("The local repository directory is unavailable.")
}

async function head(dir: string) {
  const result = await git(dir, ["show-ref", "--verify", "--hash", MAIN])
  return result.code === 0 ? result.text().trim() : undefined
}

type Entry = { path: string; version: string; size: number }
async function tree(dir: string, commit: string | undefined, path?: string) {
  if (!commit) return []
  const result = await git(dir, ["ls-tree", "-r", "-l", "-z", commit, ...(path ? ["--", path] : [])])
  if (result.code) throw new Error("Git could not read the file list.")
  const entries: Entry[] = []
  for (const row of result.text().split("\0")) {
    const m = /^(100644|100755) blob ([a-f0-9]{40}) +([0-9]+)\t(.*)$/u.exec(row)
    if (!m || !safePath(m[4]!) || looksSecret(m[4]!)) continue
    entries.push({ path: m[4]!, version: m[2]!, size: Number(m[3]) })
  }
  return entries
}

async function read(dir: string, commit: string | undefined, path: string) {
  const entry = (await tree(dir, commit, path)).find(e => e.path === path)
  if (!entry) return
  if (entry.size > MAX_FILE_BYTES) throw new Error("This file is too large to edit here.")
  const result = await git(dir, ["cat-file", "blob", entry.version])
  if (result.code) throw new Error("Git could not read this file.")
  let text: string
  try {
    text = result.text()
  } catch {
    throw new Error("Only UTF-8 text files can be edited here.")
  }
  if (text.includes("\0")) throw new Error("Only UTF-8 text files can be edited here.")
  if (looksSecret(text)) throw new Error(SECRET_REFUSAL)
  return { ...entry, text }
}

async function requireWritablePath(dir: string, commit: string | undefined, path: string) {
  if (!commit) return
  const result = await git(dir, ["ls-tree", "-z", commit, "--", path])
  if (result.code) throw new Error("Git could not check this file.")
  const entry = result.text()
  if (entry && !/^100(?:644|755) blob /.test(entry)) {
    throw new Error("Choose a regular file. Links and directories cannot be edited here.")
  }
}

/** Build a commit in a temporary index and publish only if the previous head still matches. */
async function commitFile(dir: string, parent: string | undefined, path: string, text: string, message: string) {
  await requireWritablePath(dir, parent, path)
  const blob = await checked(dir, ["hash-object", "-w", "--stdin"], text)
  const commit = await publish(dir, parent, [{ path, blob }], message)
  return { version: blob, commit }
}

async function publish(dir: string, parent: string | undefined, entries: { path: string; blob: string }[], message: string) {
  const temp = await mkdtemp(join(dir, "save-"))
  try {
    const index = join(temp, "index")
    if (parent) await checked(dir, ["read-tree", parent], undefined, index)
    const rows = entries.map(e => `100644 ${e.blob}\t${e.path}\0`).join("")
    await checked(dir, ["update-index", "--add", "-z", "--index-info"], rows, index)
    const treeId = await checked(dir, ["write-tree"], undefined, index)
    const commit = await checked(dir, ["commit-tree", treeId, ...(parent ? ["-p", parent] : []), "-m", message])
    const update = await git(dir, ["-c", "core.hooksPath=/dev/null", "update-ref", MAIN, commit, parent ?? ZERO])
    if (update.code !== 0) {
      if (await head(dir) !== parent) throw new Error("This repository changed. Reload the file and try again.")
      throw new Error("Git could not save the new version.")
    }
    return commit
  } finally {
    await rm(temp, { recursive: true, force: true })
  }
}

const opening = new Map<string, Promise<string>>()

function repository(project: Project) {
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(project.id)) throw new Error("That workspace has no local file repository.")
  const pending = opening.get(project.id)
  if (pending) return pending
  const ready = (async () => {
    const root = join(home, "gods")
    await folder(root)
    const dir = join(root, project.id)
    await folder(dir)
    if ((await git(dir, ["rev-parse", "--is-bare-repository"])).text().trim() !== "true") {
      await checked(dir, ["init", "--quiet", "--bare", "--object-format=sha1", "--initial-branch=main", "--template="])
    }
    return dir
  })()
  opening.set(project.id, ready)
  const clear = () => { opening.delete(project.id) }
  void ready.then(clear, clear)
  return ready
}

/** Bring delivered plans into the local browser in one commit. Never replace an owner's edit. */
async function importPlans(project: Project, dir: string, commit: string | undefined) {
  const entries = await tree(dir, commit)
  const paths = new Set(entries.map(e => e.path))
  if (paths.has("plans") || paths.size >= MAX_LIST_FILES) return commit
  const additions: { path: string; blob: string }[] = []
  const quests = all("quest").filter(q => q.project === project.id && q.state === "delivered").sort((a, b) => b.n - a.n)
  for (const q of quests) {
    const path = `plans/${q.n}-${slugify(q.title, 48, "quest")}.md`
    if (paths.has(path) || looksSecret(path)) continue
    const cached = project.folder && q.planFile?.startsWith(`plans/${project.folder}/`) ? readCached(q.planFile) : undefined
    const text = cached ?? planText(q, all("task").filter(t => t.quest === q.id).sort((a, b) => a.n - b.n))
    if (!validText(text) || looksSecret(text)) continue
    additions.push({ path, blob: await checked(dir, ["hash-object", "-w", "--stdin"], text) })
    paths.add(path)
    if (paths.size >= MAX_LIST_FILES) break
  }
  return additions.length ? publish(dir, commit, additions, "Import delivered quest plans") : commit
}

async function snapshot(project: Project) {
  const dir = await repository(project)
  let commit = await head(dir)
  if (!(await tree(dir, commit, "INSTRUCTIONS.md")).length) {
    const initial = peekInstructions(project).workspace
    if (initial !== undefined && !looksSecret(initial) && validText(initial)) {
      try {
        commit = (await commitFile(dir, commit, "INSTRUCTIONS.md", initial, IMPORT)).commit
      } catch (error) {
        const current = await head(dir)
        if (current === commit) throw error
        commit = current
      }
    }
  }
  return { dir, commit }
}

function validText(text: string) {
  return !text.includes("\0") && Buffer.byteLength(text) <= MAX_FILE_BYTES && Buffer.from(text).toString("utf8") === text
}

/** An imported snapshot is for browsing. The existing legacy source stays current until the owner edits it locally. */
export async function localInstructions(project: Project) {
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(project.id)) return
  const dir = join(home, "gods", project.id)
  if (!(await lstat(dir).catch(() => undefined))?.isDirectory()) return
  const commit = await head(dir)
  if (!commit) return
  const last = await checked(dir, ["log", "-1", "--format=%s", commit, "--", "INSTRUCTIONS.md"])
  if (last !== IMPORT) return (await read(dir, commit, "INSTRUCTIONS.md"))?.text
}

export async function localFiles(project: Project, request: LocalRequest): Promise<LocalResult> {
  const { dir, commit } = await snapshot(project)
  if (request.op === "list") {
    const current = await importPlans(project, dir, commit)
    return { files: (await tree(dir, current)).slice(0, MAX_LIST_FILES).map(e => e.path), commit: current }
  }
  const path = filename(request.path)
  if (request.op === "read") {
    const revision = request.commit ?? commit
    if (request.commit !== undefined &&
      (!commit || !SHA.test(request.commit) ||
        (await git(dir, ["merge-base", "--is-ancestor", request.commit, commit])).code !== 0)) {
      throw new Error("That file version is unavailable.")
    }
    const file = await read(dir, revision, path)
    if (!file) throw new Error("This file does not exist.")
    return { path, text: file.text, base: file.version, commit: revision }
  }
  if (request.op === "history") {
    const raw = commit ? await checked(dir, ["log", `-${MAX_HISTORY}`, "--format=%H%x09%ct%x09%s", commit, "--", path]) : ""
    const history = raw ? raw.split("\n").map(line => {
      const [revision = "", seconds = "", ...message] = line.split("\t")
      return { commit: revision, at: Number(seconds) * 1000, message: message.join("\t") }
    }) : []
    return { path, history }
  }

  if (!validText(request.text)) throw new Error("Use UTF-8 text up to 100 KB.")
  if (looksSecret(request.text)) throw new Error(SECRET_REFUSAL)
  const file = await read(dir, commit, path)
  if ((file?.version ?? "") !== request.base) throw new Error("This file changed. Reload it before saving.")
  if (file?.text === request.text) return { path, text: file.text, base: file.version, commit }
  if (!file && (await tree(dir, commit)).length >= MAX_LIST_FILES) throw new Error("This repository holds its limit of 1,000 files.")
  const saved = await commitFile(dir, commit, path, request.text, file ? `Edit ${path}` : `Add ${path}`)
  return { path, text: request.text, base: saved.version, commit: saved.commit }
}
