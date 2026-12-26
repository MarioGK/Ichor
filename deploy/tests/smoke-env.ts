// Parse the launcher without importing smoke.ts, which starts the suite at module load.
import assert from "node:assert/strict"
import ts from "typescript"

const source = await Bun.file(`${import.meta.dir}/../smoke.ts`).text()
const file = ts.createSourceFile("smoke.ts", source, ts.ScriptTarget.Latest, true)
const launcher = file.statements.filter(ts.isVariableStatement)
  .flatMap(statement => [...statement.declarationList.declarations])
  .find(declaration => declaration.name.getText() === "spawnApp")?.initializer

assert(launcher && ts.isArrowFunction(launcher), "Expected spawnApp in deploy/smoke.ts")
const call = launcher.body
assert(ts.isCallExpression(call) && call.expression.getText() === "Bun.spawn", "Expected spawnApp to return Bun.spawn")
const [command, options] = call.arguments
assert(command && ts.isArrayLiteralExpression(command), "Expected a smoke server command")
const entry = command.elements[1]
assert(entry && ts.isStringLiteral(entry) && entry.text === "src/main.ts", "Expected spawnApp to launch src/main.ts")

function property(object: ts.Expression | undefined, key: string) {
  assert(object && ts.isObjectLiteralExpression(object), `Expected a literal object containing ${key}`)
  let value: ts.Expression | undefined
  for (const field of object.properties) {
    assert(ts.isPropertyAssignment(field) && !ts.isComputedPropertyName(field.name), "Expected explicit smoke server options and environment")
    if ((ts.isIdentifier(field.name) || ts.isStringLiteral(field.name)) && field.name.text === key) value = field.initializer
  }
  return value
}

const flag = property(property(options, "env"), "ICHOR_TEST")
assert(flag && ts.isStringLiteral(flag) && flag.text === "1",
  'deploy/smoke.ts spawnApp must explicitly set ICHOR_TEST: "1" in the src/main.ts child environment')
