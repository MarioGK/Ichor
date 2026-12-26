/**
 * Finds what is used above its own declaration (TS2448). Such a line throws each time it runs, and an Ichor with it still starts.
 * The whole type check takes too long before going live. This one looks only at the files of the server, each by itself.
 */
import { join } from "node:path"
import ts from "typescript"

const dir = process.argv[2] ?? join(import.meta.dir, "../src")
const files = [...new Bun.Glob("*.ts").scanSync({ cwd: dir, absolute: true })].sort()
const program = ts.createProgram(files, { target: ts.ScriptTarget.ESNext, noResolve: true, noLib: true, types: [], allowImportingTsExtensions: true, noEmit: true })
const found = files.flatMap(f => program.getSemanticDiagnostics(program.getSourceFile(f))).filter(d => d.code === 2448)
for (const d of found) console.error(`${d.file!.fileName}:${d.file!.getLineAndCharacterOfPosition(d.start!).line + 1}: ${ts.flattenDiagnosticMessageText(d.messageText, " ")}`)
process.exit(found.length ? 1 : 0)
