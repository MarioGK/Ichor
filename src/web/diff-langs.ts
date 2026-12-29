export const DIFF_WORKER_PREFIX = "/diff-worker/"
export const DIFF_WORKER_URL = `${DIFF_WORKER_PREFIX}worker.js`

export const DIFF_LANGUAGES: Readonly<Record<string, readonly string[]>> = {
  typescript: ["ts", "cts", "mts"],
  tsx: [],
  javascript: ["js", "cjs", "mjs"],
  jsx: [],
  json: [],
  jsonc: [],
  json5: [],
  html: [],
  css: [],
  scss: [],
  markdown: ["md"],
  mdx: [],
  yaml: ["yml"],
  toml: [],
  xml: [],
  shellscript: ["bash", "sh", "shell", "zsh"],
  docker: ["dockerfile"],
  make: ["makefile"],
  cmake: [],
  python: ["py"],
  go: [],
  rust: ["rs"],
  c: [],
  cpp: ["c++"],
  csharp: ["c#", "cs"],
  java: [],
  kotlin: ["kt", "kts"],
  swift: [],
  dart: [],
  ruby: ["rb"],
  php: [],
  zig: [],
  lua: [],
  sql: [],
  graphql: ["gql"],
  prisma: [],
  hcl: [],
  terraform: ["tf", "tfvars"],
  nix: [],
  ini: ["properties"],
  dotenv: [],
  diff: [],
  nginx: [],
  systemd: [],
  proto: ["protobuf"],
}

export const DIFF_LANG_LOOKUP: ReadonlyMap<string, string> = (() => {
  const m = new Map<string, string>()
  for (const [id, aliases] of Object.entries(DIFF_LANGUAGES)) {
    m.set(id, id)
    for (const a of aliases) m.set(a, id)
  }
  return m
})()

export function isSupportedDiffLang(lang: string): boolean {
  return lang === "text" || lang === "ansi" || DIFF_LANG_LOOKUP.has(lang)
}
