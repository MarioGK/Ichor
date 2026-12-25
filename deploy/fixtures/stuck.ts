/** Real texts from the stuck quests that motivated automatic recovery by the God. */

export const Q36 = {
  taskTitle: "Read what is in a file, safely",
  checkText:
    `deploy/push.ts and deploy/tests/kinds.ts are modified although the brief allows changes only to package.json and bun.lock among existing files; kinds.ts also loosens an exact count check from === 7 to >= 7 (diff line: need(manifest.length >= 7, ...)).; readable.ts is intermittent: first run exit 1 with 'locked.pdf should report password in missing, got ["This PDF is damaged and could not be read."]'; three later runs passed.`,
  builderText:
    `Both deploy/push.ts (previously hardcoded @terrascale/sdk,react,react-dom) and deploy/tests/kinds.ts (tightened to exact manifest.length === 8 instead of >= 7) require those 1-line updates for bun run check to pass after adding pinned pdfjs-dist 6.4.299 to package.json and locked.pdf to files.json.`,
}

export const Q10 = {
  findings: [
    `src/logo.ts matchLogoName/normalizeStem accept only exact names such as logo, icon, <repo>-logo, plus sizes and -light/-dark. Files in the usual places whose name has logo, icon, brand or favicon as a whole word plus a colour or shape word are neither used nor offered: TerraScale's root logo-icon-blue.svg, Ku's assets/logo_primary.svg, logo_white.svg and logo_black.svg, bryta's docs/brand/logo_B_amarelo.svg. Recognise these as candidates, ranked behind the exact names. All of them must appear in the settings list. Add tests with these names, including one repository whose only picture is a root logo-icon-blue.svg.`,
    `src/logo.ts matchLogoName gives a file named only like the repository (base === repo) rank 1 and namedLogo=true, so choice() skips the README unsure rules and shapeOf lets rasters up to 4:1 through. A screenshot such as docs/acme.png (1280x720, README alt 'Screenshot of Acme') in repository acme becomes the logo with confidence. A picture named only like the repository may be sure only when it is nearly square and its README alt text does not say screenshot, diagram, demo or preview; otherwise keep the sigil and only offer it.`,
  ],
}

export const Q11 = {
  finding:
    `src/god.ts reading() and apply(): when the God asks for a "read" and in the same answer marks the note "answer" (or makes a quest from it), the note is closed and the read is silently dropped. The owner gets 'I'm opening the release skill now' and never an answer, and requested changes are never made. Repair: when an answer holds a "read" that is allowed and still within the two reads, always do the read turn in the same thread, and keep the notes that are only marked "answer" open until the turn after it.`,
}

export const Q4 = {
  cutBrief:
    `Add a check to deploy/trial.ts that the 'done' message, the 'push' message and the message to the asking God hold the judge's built, or the first sentence of the task su`,
  hiddenNote: `(left out: it looked like a key)`,
  finding:
    `src/secret.ts, MIXED: a long id in the query of an http(s) link is hidden, so links to shared documents are destroyed.`,
}
