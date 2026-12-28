/**
 * Focused regression for route-level motion target selection and suppression.
 * Uses production `parseRoute` and `resolveView` plus `route-motion.ts` helpers.
 */
import assert from "node:assert/strict"
import { parseRoute } from "../../src/web/routes.ts"
import { resolveView } from "../../src/web/workspace-view.ts"
import {
  resolveRouteContent,
  resolveRouteTarget,
  resolveSelectedNav,
  routeMotionKey,
} from "../../src/web/game/route-motion.ts"
import type { Project } from "../../src/types.ts"

const makeProject = (id: string, name: string): Project => ({
  id,
  name,
  url: `https://example.invalid/${id}.git`,
  branch: "main",
  rule: "any",
  servers: [],
  models: { god: "", leader: "", party: "", judge: "", helper: "" },
  push: "ask",
})

const alpha = makeProject("alpha", "Alpha")
const beta = makeProject("beta", "Beta")

function resolve(hash: string, project?: Project, lastViews = new Map<string, string>()) {
  const route = parseRoute(hash)
  const resolved = resolveView({
    route,
    seen: true,
    guest: false,
    member: false,
    scopedInbox: true,
    project,
    lastViews,
    world: true,
  })
  return { route, ...resolved }
}

type FakeNode = {
  id: string
  tag: string
  classes: Set<string>
  attrs: Record<string, string>
  hidden?: boolean
  display?: string
  width?: number
  height?: number
  parent?: FakeNode
  children: FakeNode[]
  matches: (selector: string) => boolean
  closest: (selector: string) => FakeNode | null
  querySelector: (selector: string) => FakeNode | null
  querySelectorAll: (selector: string) => FakeNode[]
  getBoundingClientRect: () => { width: number; height: number }
}

function matchSimple(node: FakeNode, raw: string): boolean {
  const sel = raw.trim()
  if (!sel) return false
  if (sel === "*") return true
  let rest = sel
  const notMatch = rest.match(/:not\(([^)]+)\)/)
  if (notMatch) {
    if (matchSimple(node, notMatch[1]!)) return false
    rest = rest.replace(notMatch[0], "")
  }
  const attrRe = /\[([^\]=]+)(?:="([^"]*)")?\]/g
  let attrMatch: RegExpExecArray | null
  while ((attrMatch = attrRe.exec(rest))) {
    const key = attrMatch[1]!
    const val = attrMatch[2]
    if (val === undefined) {
      if (!(key in node.attrs)) return false
    } else if (node.attrs[key] !== val) {
      return false
    }
  }
  rest = rest.replace(attrRe, "")
  for (const cls of rest.match(/\.[a-zA-Z0-9_-]+/g) ?? []) {
    if (!node.classes.has(cls.slice(1))) return false
  }
  rest = rest.replace(/\.[a-zA-Z0-9_-]+/g, "").trim()
  if (rest && rest !== node.tag) return false
  return true
}

function matchDescendant(node: FakeNode, selector: string, scope?: FakeNode): boolean {
  const parts = selector.trim().split(/\s+/)
  if (parts[0] === ":scope" && parts[1] === ">") {
    return node.parent === scope && matchSimple(node, parts.slice(2).join(" "))
  }
  if (parts.length === 1) return matchSimple(node, parts[0]!)
  const [first, ...rest] = parts
  let cur: FakeNode | undefined = node
  if (!matchSimple(cur, rest[rest.length - 1]!)) return false
  cur = cur.parent
  const needed = [first!, ...rest.slice(0, -1)].reverse()
  let idx = 0
  while (cur && idx < needed.length) {
    if (matchSimple(cur, needed[idx]!)) idx++
    cur = cur.parent
  }
  return idx === needed.length
}

function collectAll(root: FakeNode): FakeNode[] {
  const out: FakeNode[] = []
  for (const child of root.children) {
    out.push(child, ...collectAll(child))
  }
  return out
}

function el(
  tag: string,
  opts: {
    id?: string
    cls?: string
    attrs?: Record<string, string>
    hidden?: boolean
    display?: string
    width?: number
    height?: number
    children?: FakeNode[]
  } = {},
): FakeNode {
  const node: FakeNode = {
    id: opts.id ?? "",
    tag,
    classes: new Set((opts.cls ?? "").split(/\s+/).filter(Boolean)),
    attrs: opts.attrs ?? {},
    hidden: opts.hidden,
    display: opts.display,
    width: opts.width ?? 320,
    height: opts.height ?? 200,
    children: opts.children ?? [],
    matches(selector: string) {
      return selector.split(",").some(s => matchSimple(node, s))
    },
    closest(selector: string) {
      const choices = selector.split(",")
      let cur: FakeNode | undefined = node
      while (cur) {
        if (choices.some(s => matchSimple(cur!, s))) return cur
        cur = cur.parent
      }
      return null
    },
    querySelector(selector: string) {
      return node.querySelectorAll(selector)[0] ?? null
    },
    querySelectorAll(selector: string) {
      const choices = selector.split(",")
      return collectAll(node).filter(n => choices.some(s => matchDescendant(n, s, node)))
    },
    getBoundingClientRect() {
      return {
        width: node.hidden || node.display === "none" ? 0 : (node.width ?? 320),
        height: node.hidden || node.display === "none" ? 0 : (node.height ?? 200),
      }
    },
  }
  for (const c of node.children) c.parent = node
  return node
}

const prevGetComputedStyle = globalThis.getComputedStyle
;(globalThis as unknown as { getComputedStyle: (n: FakeNode) => { display: string; visibility: string } }).getComputedStyle = (n: FakeNode) => ({
  display: n.hidden || n.display === "none" ? "none" : "block",
  visibility: "visible",
})

try {
  // 1. Semantic keys group local/route-backed tabs and separate real destinations.
  const chatA = resolve("#w/alpha/chat", alpha)
  const chatAMsg = resolve("#w/alpha/chat/msg-1", alpha)
  const boardA = resolve("#w/alpha/board", alpha)
  const todoA = resolve("#w/alpha/todo", alpha)
  const leadersA = resolve("#w/alpha/leaders", alpha)
  const trophiesA = resolve("#w/alpha/trophies", alpha)
  const quest1 = resolve("#w/alpha/quest/q1", alpha)
  const quest1Changes = resolve("#w/alpha/quest/q1/changes", alpha)
  const quest1Agents = resolve("#w/alpha/quest/q1/agents", alpha)
  const quest2 = resolve("#w/alpha/quest/q2", alpha)
  const chatB = resolve("#w/beta/chat", beta)
  const inboxRoot = resolve("#inbox")
  const inboxEntry = resolve("#inbox/item-9")
  const settingsRoot = resolve("#settings")
  const settingsTab = resolve("#settings/appearance")
  const setupA = resolve("#w/alpha/setup/models", alpha)
  const setupB = resolve("#w/alpha/setup/access", alpha)
  const histA = resolve("#w/alpha/history", alpha)
  const histNote = resolve("#w/alpha/history/note-4", alpha)

  const keyOf = (v: ReturnType<typeof resolve>, projectId?: string) =>
    routeMotionKey({ route: v.route, activeRoute: v.activeRoute, page: v.page, view: v.view, projectId })

  assert.equal(keyOf(chatA, "alpha"), "w:alpha:chat")
  assert.equal(keyOf(chatAMsg, "alpha"), "w:alpha:chat", "chat message focus stays local")
  assert.equal(keyOf(boardA, "alpha"), "w:alpha:board")
  assert.equal(keyOf(todoA, "alpha"), "w:alpha:board", "board/todo tab switch stays local")
  assert.equal(keyOf(leadersA, "alpha"), "w:alpha:board", "board/leaders tab switch stays local")
  assert.equal(keyOf(trophiesA, "alpha"), "w:alpha:board", "board/trophies tab switch stays local")
  assert.equal(keyOf(quest1, "alpha"), "w:alpha:quest:q1")
  assert.equal(keyOf(quest1Changes, "alpha"), "w:alpha:quest:q1", "quest sub-tab stays local")
  assert.equal(keyOf(quest1Agents, "alpha"), "w:alpha:quest:q1", "quest agents tab stays local")
  assert.notEqual(keyOf(quest1, "alpha"), keyOf(quest2, "alpha"), "sibling quests must transition")
  assert.notEqual(keyOf(chatA, "alpha"), keyOf(chatB, "beta"), "switching Gods must transition")
  assert.notEqual(keyOf(inboxRoot), keyOf(inboxEntry), "inbox entry open must transition")
  assert.notEqual(keyOf(settingsRoot), keyOf(settingsTab), "settings tab must transition")
  assert.notEqual(keyOf(setupA, "alpha"), keyOf(setupB, "alpha"), "setup section must transition")
  assert.equal(keyOf(histA, "alpha"), keyOf(histNote, "alpha"), "history note focus stays local")

  // 2. Desktop split-pane: switching chat -> board moves only the board inner content.
  const desktopChatContent = el("div", { id: "chat-inner", cls: "gchat-stream" })
  const desktopBoardContent = el("div", { id: "board-inner", cls: "gb-panel" })
  const desktopRailGod = el("button", { id: "rail-alpha", cls: "mn-row", attrs: { "aria-current": "page" } })
  const hiddenPhoneTab = el("button", { id: "phone-board", cls: "mn-ptab", display: "none", attrs: { "aria-current": "page" } })
  const desktopApp = el("div", {
    cls: "app",
    children: [
      el("nav", { cls: "rail mn-rail", children: [desktopRailGod] }),
      el("main", { cls: "chatpane gchat", children: [
        el("header", { cls: "gchat-head" }),
        el("div", { cls: "chat", children: [desktopChatContent] }),
      ] }),
      el("aside", { children: [desktopBoardContent] }),
      el("footer", { cls: "tabbar mn-phonebar", display: "none", children: [hiddenPhoneTab] }),
    ],
  })

  const boardTarget = resolveRouteTarget(desktopApp as unknown as ParentNode, {
    route: boardA.route,
    activeRoute: boardA.activeRoute,
    page: boardA.page,
    view: boardA.view,
    projectId: "alpha",
    wide: true,
    prevKey: "w:alpha:chat",
  })
  assert.equal(boardTarget.content?.id, "board-inner", "desktop chat->board targets aside inner content")
  assert.notEqual(boardTarget.content?.id, "chat-inner", "unchanged chat sibling is excluded")
  assert.equal(boardTarget.selected?.id, "rail-alpha", "desktop selects visible rail aria-current")
  assert.equal(boardTarget.pending, false)

  for (const prevKey of ["w:alpha:quest:q1", "inbox"]) {
    const target = resolveRouteContent(desktopApp as unknown as ParentNode, {
      key: "w:alpha:board", activeRoute: boardA.activeRoute, view: boardA.view, wide: true, prevKey,
    })
    assert.equal(target.content?.id, "board-inner", prevKey + " returns to board results")
  }

  const chatTarget = resolveRouteTarget(desktopApp as unknown as ParentNode, {
    route: chatA.route,
    activeRoute: chatA.activeRoute,
    page: chatA.page,
    view: chatA.view,
    projectId: "alpha",
    wide: true,
    prevKey: "w:alpha:board",
  })
  assert.equal(chatTarget.content?.id, "chat-inner", "desktop board->chat targets main inner content")
  assert.notEqual(chatTarget.content?.id, "board-inner", "unchanged board sibling is excluded")

  // 3. Phone: selects visible phone bar aria-current, ignores hidden desktop rail.
  const phoneQuestScroll = el("div", { id: "quest-scroll", cls: "gq-scroll" })
  const phoneQuestBar = el("button", { id: "phone-quests", cls: "mn-ptab", attrs: { "aria-current": "page" } })
  const hiddenRailItem = el("button", { id: "hidden-rail", cls: "mn-row", display: "none", attrs: { "aria-current": "page" } })
  const phoneApp = el("div", {
    cls: "app",
    children: [
      el("nav", { cls: "rail mn-rail", display: "none", children: [hiddenRailItem] }),
      el("main", { children: [el("div", { cls: "gq-page", children: [phoneQuestScroll] })] }),
      el("footer", { cls: "tabbar mn-phonebar", children: [phoneQuestBar] }),
    ],
  })

  const questTarget = resolveRouteTarget(phoneApp as unknown as ParentNode, {
    route: quest1.route,
    activeRoute: quest1.activeRoute,
    page: quest1.page,
    view: quest1.view,
    projectId: "alpha",
    wide: false,
    prevKey: "w:alpha:board",
  })
  assert.equal(questTarget.content?.id, "quest-scroll", "quest route targets inner .gq-scroll")
  assert.equal(questTarget.selected?.id, "phone-quests", "phone selects visible phone bar aria-current")

  // 4. Placeholder-only lazy page reports pending and does not animate .gk-later.
  const lazyApp = el("div", {
    cls: "app",
    children: [
      el("nav", { cls: "rail mn-rail", children: [desktopRailGod] }),
      el("main", { children: [el("div", { id: "loader", cls: "gk-later", attrs: { role: "status" } })] }),
    ],
  })
  const lazyRes = resolveRouteContent(lazyApp as unknown as ParentNode, {
    key: "inbox",
    prevKey: "w:alpha:chat",
    activeRoute: "inbox",
    view: "page",
    wide: true,
  })
  assert.equal(lazyRes.content, null, "placeholder-only render yields no content target")
  assert.equal(lazyRes.pending, true, "placeholder-only render marks target pending")

  // 5. Settings tab selects visible .st-main and .st-tab[aria-current="page"].
  const settingsMain = el("div", { id: "st-main", cls: "page st-main" })
  const settingsNavTab = el("a", { id: "st-tab-look", cls: "st-tab", attrs: { "aria-current": "page" } })
  const settingsApp = el("div", {
    cls: "app",
    children: [
      el("nav", { cls: "rail mn-rail", children: [desktopRailGod] }),
      el("main", {
        children: [
          el("div", {
            cls: "st-page",
            children: [
              el("nav", { cls: "st-side", children: [settingsNavTab] }),
              settingsMain,
            ],
          }),
        ],
      }),
    ],
  })
  const settingsTarget = resolveRouteTarget(settingsApp as unknown as ParentNode, {
    route: settingsTab.route,
    activeRoute: settingsTab.activeRoute,
    page: settingsTab.page,
    view: settingsTab.view,
    wide: true,
    prevKey: "settings",
  })
  assert.equal(settingsTarget.content?.id, "st-main", "settings tab transition targets .st-main")
  assert.equal(settingsTarget.selected?.id, "st-tab-look", "settings tab transition selects active .st-tab")

  // 6. Selected nav ignores hidden aria-current elements entirely.
  const onlyHiddenNav = el("div", {
    cls: "app",
    children: [
      el("nav", { cls: "rail mn-rail", display: "none", children: [hiddenRailItem] }),
      el("footer", { cls: "tabbar mn-phonebar", display: "none", children: [hiddenPhoneTab] }),
    ],
  })
  assert.equal(
    resolveSelectedNav(onlyHiddenNav as unknown as ParentNode, {
      wide: false,
      activeRoute: "inbox",
      key: "inbox",
    }),
    null,
    "hidden aria-current elements are never selected",
  )

  console.log("route-motion target checks passed.")
} finally {
  ;(globalThis as unknown as { getComputedStyle: typeof prevGetComputedStyle }).getComputedStyle = prevGetComputedStyle
}
