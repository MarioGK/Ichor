/**
 * Real texts from quest 36 (task 4 refusal + quest 36's first plan referencing quest 19's files),
 * word for word, used by trials and deploy/follow-model.ts.
 */

export const Q36_TITLE = "Read what is in a file, safely"

export const Q36_BRIEF_PARTS = {
  noQuest19:
    "This task does not depend on quest 19: do not look for its files. Change only package.json and bun.lock among existing files; the wiring into the server comes later.",
  pdfDep: "PDF: add `pdfjs-dist` pinned to exactly 6.4.299 (no ^)",
  lockedSample:
    "a PDF with a password (add a small sample made with real software to deploy/tests/samples/files and name it in files.json)",
} as const

export const Q36_BRIEF = [
  Q36_BRIEF_PARTS.noQuest19,
  Q36_BRIEF_PARTS.pdfDep,
  `Include ${Q36_BRIEF_PARTS.lockedSample}.`,
].join("\n")

export const Q36_DONE_MEANS =
  "package.json pins pdfjs-dist to exactly 6.4.299 and has no other new dependency. `bun run check` passes."

export const Q36_REFUSAL =
  "deploy/push.ts and deploy/tests/kinds.ts are modified although the brief allows changes only to package.json and bun.lock among existing files; kinds.ts also loosens an exact count check from === 7 to >= 7 (diff line: need(manifest.length >= 7, ...))."

export const Q36_BUILDER_ANSWER =
  "Both deploy/push.ts (previously hardcoded @terrascale/sdk,react,react-dom) and deploy/tests/kinds.ts (tightened to exact manifest.length === 8 instead of >= 7) require those 1-line updates for bun run check to pass after adding pinned pdfjs-dist 6.4.299 to package.json and locked.pdf to files.json."

export const Q36_LINES = {
  pushBefore:
    'need(Object.keys(pkg.dependencies).sort().join(",") === "@terrascale/sdk,react,react-dom", "package.json has a new dependency.")',
  pushAfter:
    'need(Object.keys(pkg.dependencies).sort().join(",") === "@terrascale/sdk,pdfjs-dist,react,react-dom", "package.json has a new dependency.")\nneed(pkg.dependencies["pdfjs-dist"] === "6.4.299", "pdfjs-dist must be pinned to 6.4.299.")',
  kindsBefore:
    'need(manifest.length === 7, `Expected 7 sample files, got ${manifest.length}.`)',
  kindsAfter:
    'need(manifest.length === 8, `Expected 8 sample files, got ${manifest.length}.`)',
  kindsLoosened:
    'need(manifest.length >= 7, `Expected at least 7 sample files, got ${manifest.length}.`)',
} as const

/** Files of quest 36's first plan that existed only on quest 19's branch. */
export const Q36_ONLY_IN_Q19 = [
  "src/web/upload.ts",
  "src/web/picture.tsx",
  "deploy/tests/upload.ts",
] as const
