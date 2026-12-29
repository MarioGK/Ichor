import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { TabsView } from "../../src/web/game/kit/controls.tsx"
import {
  isLocalViewChange,
  isVisiblePanel,
  resolveTabPanel,
  viewDirection,
} from "../../src/web/game/local-view-motion.ts"

const read = (path: string) => readFileSync(path, "utf8")

// 1. Route-backed local view detection for route-motion.ts
assert.equal(isLocalViewChange("w/alpha/board", "w/alpha/todo"), true)
assert.equal(isLocalViewChange("#w/alpha/todo", "#w/alpha/leaders"), true)
assert.equal(isLocalViewChange("w/alpha/leaders", "w/alpha/trophies"), true)
assert.equal(isLocalViewChange("w/alpha/trophies", "w/alpha/board"), true)
assert.equal(isLocalViewChange("w/alpha/board", "w/beta/todo"), false)
assert.equal(isLocalViewChange("w/alpha/board", "w/alpha/board"), false)
assert.equal(isLocalViewChange("w/alpha/board", "w/alpha/board/q1"), false)
assert.equal(isLocalViewChange("w/alpha/board", "w/alpha/chat"), false)
assert.equal(isLocalViewChange("w/alpha/board", "w/alpha/history"), false)
assert.equal(isLocalViewChange("w/alpha/board", "inbox"), false)

assert.equal(isLocalViewChange("w/alpha/quest/q1", "w/alpha/quest/q1/agents"), true)
assert.equal(isLocalViewChange("w/alpha/quest/q1", "w/alpha/quest/q1/threads"), true)
assert.equal(isLocalViewChange("w/alpha/quest/q1/agents", "w/alpha/quest/q1/changes"), true)
assert.equal(isLocalViewChange("w/alpha/quest/q1/changes/quest", "w/alpha/quest/q1/proof"), true)
assert.equal(isLocalViewChange("w/alpha/quest/q1/proof", "w/alpha/quest/q1"), true)
assert.equal(isLocalViewChange("w/alpha/quest/q1/evidence", "w/alpha/quest/q1/changes/task-1"), true)
assert.equal(isLocalViewChange("w/alpha/quest/q1/changes/quest", "w/alpha/quest/q1/changes/task-1"), false)
assert.equal(isLocalViewChange("w/alpha/quest/q1", "w/alpha/quest/q1/task/t1"), false)
assert.equal(isLocalViewChange("w/alpha/quest/q1", "w/alpha/quest/q2/agents"), false)
assert.equal(isLocalViewChange("w/alpha/quest/q1", "w/beta/quest/q1/agents"), false)
assert.equal(isLocalViewChange("w/alpha/quest/q1", "w/alpha/quest/q1/agent/thr1"), false)
assert.equal(isLocalViewChange("not-a-route", "also-not"), false)

// 2. Ordered travel direction (-1 backward, 1 forward)
const boardOrder = ["board", "todo", "leaders", "trophies"]
assert.equal(viewDirection(boardOrder, "board", "todo"), 1)
assert.equal(viewDirection(boardOrder, "board", "trophies"), 1)
assert.equal(viewDirection(boardOrder, "trophies", "board"), -1)
assert.equal(viewDirection(boardOrder, "leaders", "todo"), -1)

const questOrder = ["quest", "agents", "changes", "proof"]
assert.equal(viewDirection(questOrder, "quest", "agents"), 1)
assert.equal(viewDirection(questOrder, "proof", "quest"), -1)

const filterOrder = ["all", "you", "run", "wait", "done"]
assert.equal(viewDirection(filterOrder, "all", "done"), 1)
assert.equal(viewDirection(filterOrder, "done", "you"), -1)
assert.equal(viewDirection(filterOrder, "unknown", "run"), 1)

assert.equal(viewDirection(["unified", "split"], "unified", "split"), 1)
assert.equal(viewDirection(["unified", "split"], "split", "unified"), -1)

// 3. Minimal fake HTMLElement tree to verify visibility + panel ownership resolution
class FakeElement {
  tagName: string
  id: string
  hidden = false
  isConnected = true
  parentElement: FakeElement | null = null
  nextElementSibling: FakeElement | null = null
  children: FakeElement[] = []
  attrs = new Map<string, string>()
  classes = new Set<string>()
  ownerDocument: { getElementById: (id: string) => FakeElement | null }

  constructor(tagName: string, opts: {
    id?: string
    classes?: string[]
    attrs?: Record<string, string>
    hidden?: boolean
    doc?: { getElementById: (id: string) => FakeElement | null }
  } = {}) {
    this.tagName = tagName.toUpperCase()
    this.id = opts.id ?? ""
    this.hidden = !!opts.hidden
    for (const c of opts.classes ?? []) this.classes.add(c)
    for (const [k, v] of Object.entries(opts.attrs ?? {})) this.attrs.set(k, v)
    this.ownerDocument = opts.doc ?? { getElementById: () => null }
  }

  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null
  }

  contains(other: FakeElement | null): boolean {
    let cur = other
    while (cur) {
      if (cur === this) return true
      cur = cur.parentElement
    }
    return false
  }

  matches(selector: string): boolean {
    return selector.split(",").map(s => s.trim()).some(part => {
      if (part.startsWith(".")) return this.classes.has(part.slice(1))
      const attrMatch = /^\[([a-z-]+)(?:="([^"]*)")?\]$/.exec(part)
      if (attrMatch) {
        const val = this.attrs.get(attrMatch[1]!)
        if (attrMatch[2] === undefined) return val !== undefined
        return val === attrMatch[2]
      }
      return this.tagName === part.toUpperCase()
    })
  }

  append(...kids: FakeElement[]) {
    for (const k of kids) {
      if (this.children.length > 0) this.children[this.children.length - 1]!.nextElementSibling = k
      k.parentElement = this
      k.nextElementSibling = null
      this.children.push(k)
    }
  }
}

const origHTMLElement = globalThis.HTMLElement
const origGetComputedStyle = globalThis.getComputedStyle
try {
  // @ts-expect-error test shim
  globalThis.HTMLElement = FakeElement
  // @ts-expect-error test shim
  globalThis.getComputedStyle = () => ({ display: "block", visibility: "visible" })

  // Explicit panel beats aria-controls and sibling
  const byId = new Map<string, FakeElement>()
  const doc = { getElementById: (id: string) => byId.get(id) ?? null }
  const shell = new FakeElement("div", { classes: ["gb-shell"], doc })
  const header = new FakeElement("header", { classes: ["gb-topbar"], doc })
  const tabWrap = new FakeElement("div", { classes: ["gb-topbar-tabs"], doc })
  const tablist = new FakeElement("div", { attrs: { role: "tablist" }, doc })
  const selected = new FakeElement("button", { attrs: { role: "tab", "aria-selected": "true", "aria-controls": "board-panel" }, doc })
  const panel = new FakeElement("div", { id: "board-panel", classes: ["gb-panel"], attrs: { role: "tabpanel" }, doc })
  const explicit = new FakeElement("div", { classes: ["gb-panel"], doc })
  byId.set("board-panel", panel)
  tablist.append(selected)
  tabWrap.append(tablist)
  header.append(tabWrap)
  shell.append(header, panel)

  assert.equal(isVisiblePanel(panel as unknown as HTMLElement), true)
  assert.equal(resolveTabPanel(tablist as unknown as HTMLElement, selected as unknown as HTMLElement, explicit as unknown as HTMLElement), explicit)
  assert.equal(resolveTabPanel(tablist as unknown as HTMLElement, selected as unknown as HTMLElement), panel)

  // Hidden explicit panel falls back to aria-controls
  explicit.hidden = true
  assert.equal(isVisiblePanel(explicit as unknown as HTMLElement), false)
  assert.equal(resolveTabPanel(tablist as unknown as HTMLElement, selected as unknown as HTMLElement, explicit as unknown as HTMLElement), panel)

  // Empty Inbox state inside bar-sibling container resolves properly
  const inboxBody = new FakeElement("div", { classes: ["ib-body"], doc })
  const inboxHead = new FakeElement("header", { classes: ["ib-head"], doc })
  const inboxTabs = new FakeElement("div", { classes: ["ib-filters"], attrs: { role: "tablist" }, doc })
  const inboxEmpty = new FakeElement("div", { classes: ["ib-empty"], doc })
  const inboxNotice = new FakeElement("p", { classes: ["sched-offline"], attrs: { role: "status" }, doc })
  inboxHead.append(inboxTabs)
  inboxBody.append(inboxHead, inboxNotice, inboxEmpty)
  assert.equal(resolveTabPanel(inboxTabs as unknown as HTMLElement), inboxEmpty)

  // Boundary prevents escaping above main
  const main = new FakeElement("main", { doc })
  const outer = new FakeElement("div", { classes: ["gb-panel"], doc })
  const innerWrap = new FakeElement("div", { doc })
  const lonelyTabs = new FakeElement("div", { attrs: { role: "tablist" }, doc })
  const wrapper = new FakeElement("div", { doc })
  innerWrap.append(lonelyTabs)
  main.append(innerWrap)
  wrapper.append(main, outer)
  assert.equal(resolveTabPanel(lonelyTabs as unknown as HTMLElement), null)

  // Skips inline <select> inside filter bar and resolves sibling panel
  const trophiesWrap = new FakeElement("div", { doc })
  const filterLine = new FakeElement("div", { classes: ["gt-filter-line"], doc })
  const campTabs = new FakeElement("div", { classes: ["gt-camp-pills"], attrs: { role: "tablist" }, doc })
  const campSelect = new FakeElement("select", { doc })
  const shelf = new FakeElement("div", { classes: ["gt-shelf"], doc })
  filterLine.append(campTabs, campSelect)
  trophiesWrap.append(filterLine, shelf)
  assert.equal(resolveTabPanel(campTabs as unknown as HTMLElement), shelf)
} finally {
  globalThis.HTMLElement = origHTMLElement
  globalThis.getComputedStyle = origGetComputedStyle
}

// 4. Shared Tabs SSR markup verifies accessible ownership attributes
const tabsHtml = renderToStaticMarkup(createElement(TabsView, {
  label: "Board sections",
  value: "todo",
  panelId: "board-panel-1",
  motionScope: "board-sections:test",
  onChange: () => {},
  items: [
    { id: "board", label: "Board" },
    { id: "todo", label: "To-do", count: 3 },
    { id: "leaders", label: "Heroes" },
  ],
}))
assert.match(tabsHtml, /role="tablist"/)
assert.match(tabsHtml, /aria-label="Board sections"/)
assert.match(tabsHtml, /aria-controls="board-panel-1"/)
assert.match(tabsHtml, /aria-selected="true"[^>]*aria-controls="board-panel-1"[^>]*tabindex="0"/)
assert.match(tabsHtml, /class="gk-tab-count"[^>]*>3</)

// 5. Production integration invariants across shared Tabs, QuestTabsBar, Board, Inbox, Changes
const localMotionSrc = read("src/web/game/local-view-motion.ts")
assert.match(localMotionSrc, /from "\.\.\/effects\/view-motion\.ts"/)
assert.match(localMotionSrc, /moveView\(\{\s*scope,\s*key,\s*content:\s*contentEl,\s*selected:\s*selectedEl,\s*direction,?\s*\}\)/)
assert.match(localMotionSrc, /export function isLocalViewChange\(from: string, to: string\): boolean/)
assert.match(localMotionSrc, /if \(!enabled \|\| key === prevKey\) return/)

const feelSrc = read("src/web/effects/feel.ts")
assert.match(feelSrc, /opts\?\.el !== undefined \? opts\.el/)

const controlsSrc = read("src/web/game/kit/controls.tsx")
assert.match(controlsSrc, /useLocalViewMotion\(/)
assert.match(controlsSrc, /resolveTabPanel\(/)
assert.match(controlsSrc, /switchFeedback\(\)/)
assert.match(controlsSrc, /if \(id === value\) return/)
assert.match(controlsSrc, /ArrowRight/)
assert.match(controlsSrc, /ArrowLeft/)
assert.match(controlsSrc, /Home/)
assert.match(controlsSrc, /End/)

const questSrc = read("src/web/game/quest.tsx")
assert.match(questSrc, /useLocalViewMotion\(/)
assert.match(questSrc, /scope:\s*`quest-tabs:\$\{effectiveQuestId\}`/)
assert.match(questSrc, /if \(next === activeTab\) return/)
assert.match(questSrc, /switchFeedback\(\)/)

const boardSrc = read("src/web/game/board.tsx")
assert.match(boardSrc, /motionScope=\{`board-sections:\$\{projectId \?\? "all"\}`\}/)
assert.match(boardSrc, /scope:\s*`board-filters:\$\{project\?\.id \?\? "all"\}`/)
assert.match(boardSrc, /\.gb-deck, \.gk-empty/)

const boardFiltersSrc = read("src/web/game/board/filters.tsx")
assert.match(boardFiltersSrc, /switchFeedback\(\)/)
assert.ok(!/onStateFilter\(stateFilter === t\.id[\s\S]{0,80}feel\("switch"\)/.test(boardFiltersSrc))

const boardKeysSrc = read("src/web/game/board/use-board-keys.ts")
assert.match(boardKeysSrc, /key: "1"[\s\S]{0,120}switchFeedback\(\)/)
assert.match(boardKeysSrc, /key: "5"[\s\S]{0,120}switchFeedback\(\)/)

const inboxSrc = read("src/web/game/inbox.tsx")
assert.match(inboxSrc, /panelId=\{panelId\} motionScope="inbox-filter"/)
assert.equal((inboxSrc.match(/id=\{panelId\}/g) ?? []).length >= 3, true)

const changesHeaderSrc = read("src/web/changes/header.tsx")
assert.match(changesHeaderSrc, /useLocalViewMotion\(/)
assert.match(changesHeaderSrc, /order:\s*\["unified",\s*"split"\]/)
assert.match(changesHeaderSrc, /switchFeedback\(\)/)
assert.match(changesHeaderSrc, /if \(effectiveStyle === "unified"\) return/)
assert.match(changesHeaderSrc, /if \(effectiveStyle === "split"\) return/)

console.log("Local view motion direction, route classification, panel ownership, accessibility, and integration invariants passed.")
