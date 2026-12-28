import assert from "node:assert/strict"
import { existsSync } from "node:fs"

if (!existsSync("deploy/capability-audit.ts"))
  throw Error("Absent capability audit: no public sites() to identify the Edit control")
const { sites } = await import("../capability-audit.ts")
const scan = (source: string) => sites("web/edit.tsx", source)
const edit = (jsx: string) => scan(`function Edit() { return <>${jsx}</> }`)
const button = '<button onClick={save}>Save</button>'
const saved = edit(button)
assert.equal(saved.length, 1)
assert.deepEqual(edit(button.replace(">Save<", ">Save changes<")), saved, "button copy changed coverage")
assert.deepEqual(saved, ["Edit/button.onClick:onClick={save}"])
assert.deepEqual(edit(button + button), [...saved, ...saved])
assert.notDeepEqual(edit(button.replace("{save}", "{erase}")), saved)

const keyed = edit('<button id="draft" title="Save" onClick={save} onFocus={focus}>Save</button>')
assert.deepEqual(edit(`<button onFocus={focus} aria-label="Save changes"
  onClick = { /* same handler */ save } label="Save changes" id='draft' />`), keyed)
assert.notDeepEqual(edit('<button onFocus={focus} id="live" onClick={save} />'), keyed)
const long = (last: string) => edit(`<button onClick={() => { ${"prepare(); ".repeat(20)} ${last}() }} />`)
assert.notDeepEqual(long("save"), long("erase"))
assert.deepEqual(edit('<button onClick={()=>save("a  b")}/>'), edit("<button onClick={ () => save( 'a  b' ) } />"))
assert.notDeepEqual(edit('<button onClick={()=>save("a  b")}/>'), edit('<button onClick={()=>save("a b")}/>'))

for (const descriptor of ['const options = [ENTRY]', 'const commands = { edit: ENTRY }']) {
  const action = (label: string, route: string, run: string) =>
    scan(descriptor.replace("ENTRY", `{ label: "${label}", route: "${route}", run: ${run} }`))
  const original = action("Save", "/draft", "save")
  assert.deepEqual(action("Save changes", "/draft", "save"), original)
  assert.notDeepEqual(action("Save", "/live", "save"), original)
  assert.notDeepEqual(action("Save", "/draft", "erase"), original)
}

const send = (op: string, value: string) =>
  scan(`import { order as post } from "./live.ts"; const send = post; send(${op}, { title: "${value}" })`)
assert(send("name", "a").includes("module/dynamic:name"))
assert(send('ok ? "save" : "erase"', "a").includes("module/order:erase"))
assert.notDeepEqual(send('"save"', "a"), send('"save"', "b"))
assert.notDeepEqual(send('"save"', "a"), send('"erase"', "a"))
const writes = scan(`function Edit() { localStorage.setItem("draft", value); return ${button} }`)
assert.deepEqual(writes, [...saved, 'Edit/setItem:"draft", value @ localStorage'].sort())
assert.notDeepEqual(scan('localStorage.setItem("x", v)'), scan('sessionStorage.setItem("x", v)'))
assert.notDeepEqual(scan("localStorage.draft = a"), scan("localStorage.draft = b"))
console.log("Edit copy retained", saved[0], "and two buttons retained two sites")
