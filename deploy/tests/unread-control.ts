/**
 * Focused rendering and interaction-contract checks for the independent unread jump control,
 * separate "To the end" button, retry-on-failure button, and view wiring.
 */
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { createElement, isValidElement, type ReactElement, type ReactNode } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { Button } from "../../src/web/game/kit.tsx"
import { FreshControls, Scroll } from "../../src/web/game/chat/scroll.tsx"
import { firstNew, type SeenEntry } from "../../src/web/seen.ts"

type AnyProps = Record<string, unknown>

function collectButtons(node: ReactNode, out: ReactElement<AnyProps>[] = []): ReactElement<AnyProps>[] {
  if (Array.isArray(node)) {
    for (const child of node) collectButtons(child, out)
    return out
  }
  if (!isValidElement(node)) return out
  const props = node.props as AnyProps
  if (node.type === "button" || node.type === Button) out.push(node as ReactElement<AnyProps>)
  if (props.children !== undefined) collectButtons(props.children as ReactNode, out)
  return out
}

const noop = () => {}
const retryButton = /<button(?=[^>]*type="button")(?=[^>]*class="gk-btn fresh-retry")(?=[^>]*aria-label="[^"]*retry[^"]*")[^>]*><span class="gk-btn-label">Retry unread<\/span><\/button>/i

// 1. Bottom state with positive unread backlog: standalone .fresh-count only, no .fresh.
{
  const html = renderToStaticMarkup(createElement(FreshControls, {
    away: false,
    unreadCount: 3,
    onJumpUnread: noop,
    onToEnd: noop,
  }))
  assert.match(html, /class="fresh-controls"/)
  assert.match(html, /<button[^>]*type="button"[^>]*class="fresh-count"[^>]*>3 new<\/button>/)
  assert.match(html, /aria-label="[^"]*3[^"]*first unread[^"]*"/i)
  assert.doesNotMatch(html, /class="fresh"/)
  assert.doesNotMatch(html, /fresh-retry/)
}

// 2. Bottom state with singular unread count.
{
  const html = renderToStaticMarkup(createElement(FreshControls, {
    away: false,
    unreadCount: 1,
    onJumpUnread: noop,
    onToEnd: noop,
  }))
  assert.match(html, /<button[^>]*type="button"[^>]*class="fresh-count"[^>]*>1 new<\/button>/)
  assert.match(html, /aria-label="[^"]*1[^"]*first unread[^"]*"/i)
}

// 3. Away state with positive unread backlog: separate .fresh-count and .fresh[data-unread].
{
  const html = renderToStaticMarkup(createElement(FreshControls, {
    away: true,
    unreadCount: 4,
    onJumpUnread: noop,
    onToEnd: noop,
  }))
  assert.match(html, /<button[^>]*type="button"[^>]*class="fresh-count"[^>]*>4 new<\/button>/)
  assert.match(html, /<button[^>]*type="button"[^>]*class="fresh"[^>]*data-unread="true"[^>]*>.*To the end.*<\/button>/)
  const endButtonMatch = html.match(/<button[^>]*class="fresh"[\s\S]*?<\/button>/)
  assert.ok(endButtonMatch, "expected separate .fresh button")
  assert.doesNotMatch(endButtonMatch[0], /fresh-count/, ".fresh-count must not live inside .fresh")
}

// 4. Away state with zero unread: .fresh without data-unread, no .fresh-count.
{
  const html = renderToStaticMarkup(createElement(FreshControls, {
    away: true,
    unreadCount: 0,
    onJumpUnread: noop,
    onToEnd: noop,
  }))
  assert.match(html, /<button[^>]*type="button"[^>]*class="fresh"[^>]*>.*To the end.*<\/button>/)
  assert.doesNotMatch(html, /data-unread/)
  assert.doesNotMatch(html, /fresh-count/)
  assert.doesNotMatch(html, /fresh-retry/)
}

// 5. Bottom state with zero unread: nothing rendered.
{
  const html = renderToStaticMarkup(createElement(FreshControls, {
    away: false,
    unreadCount: 0,
    onJumpUnread: noop,
    onToEnd: noop,
  }))
  assert.equal(html, "")
}

// 6. Failure at bottom with stale positive count: retry shown, false count hidden.
{
  const html = renderToStaticMarkup(createElement(FreshControls, {
    away: false,
    unreadCount: 5,
    unreadFailed: true,
    onJumpUnread: noop,
    onRetryUnread: noop,
    onToEnd: noop,
  }))
  assert.match(html, retryButton)
  assert.doesNotMatch(html, /fresh-count/)
  assert.doesNotMatch(html, /5 new/)
  assert.doesNotMatch(html, /class="fresh"/)
}

// 7. Failure while away with stale positive count: retry + .fresh without data-unread, no .fresh-count.
{
  const html = renderToStaticMarkup(createElement(FreshControls, {
    away: true,
    unreadCount: 5,
    unreadFailed: true,
    onJumpUnread: noop,
    onRetryUnread: noop,
    onToEnd: noop,
  }))
  assert.match(html, retryButton)
  assert.match(html, /class="fresh"/)
  assert.doesNotMatch(html, /data-unread/)
  assert.doesNotMatch(html, /fresh-count/)
  assert.doesNotMatch(html, /5 new/)
}

// 8. Positive count without onJumpUnread does not render a dead shortcut.
{
  const html = renderToStaticMarkup(createElement(FreshControls, {
    away: false,
    unreadCount: 2,
    onToEnd: noop,
  }))
  assert.equal(html, "")
}

// 9. Separate action & keyboard semantics (e.detail === 0 -> viaKeyboard: true).
{
  const calls: string[] = []
  const tree = FreshControls({
    away: true,
    unreadCount: 3,
    onJumpUnread: viaKeyboard => calls.push(`jump:${viaKeyboard}`),
    onRetryUnread: () => calls.push("retry"),
    onToEnd: () => calls.push("end"),
  })
  const buttons = collectButtons(tree)
  const jumpBtn = buttons.find(b => b.props.className === "fresh-count")
  const endBtn = buttons.find(b => b.props.className === "fresh")
  assert.ok(jumpBtn && endBtn, "expected separate jump and end buttons")
  const onJumpClick = jumpBtn.props.onClick as (e: { detail: number }) => void
  const onEndClick = endBtn.props.onClick as () => void

  onJumpClick({ detail: 1 })
  onJumpClick({ detail: 0 })
  onEndClick()
  assert.deepEqual(calls, ["jump:false", "jump:true", "end"])
}

// 10. Retry action invokes only onRetryUnread.
{
  const calls: string[] = []
  const tree = FreshControls({
    away: true,
    unreadCount: 3,
    unreadFailed: true,
    onJumpUnread: viaKeyboard => calls.push(`jump:${viaKeyboard}`),
    onRetryUnread: () => calls.push("retry"),
    onToEnd: () => calls.push("end"),
  })
  const buttons = collectButtons(tree)
  assert.equal(buttons.some(b => b.props.className === "fresh-count"), false)
  const retryBtn = buttons.find(b => b.props.className === "fresh-retry")
  assert.ok(retryBtn, "expected retry button")
  ;(retryBtn.props.onClick as () => void)()
  assert.deepEqual(calls, ["retry"])
}

// 11. Scroll SSR renders standalone .fresh-count at initial bottom, retry on failure, and nothing at zero.
{
  const scrollProps = {
    scrollRef: { current: null },
    chatKey: "w:test",
    divider: "",
    count: 2,
    children: createElement("div", { className: "gchat-item" }, "hi"),
  }
  const bottomUnread = renderToStaticMarkup(createElement(Scroll, {
    ...scrollProps,
    unreadCount: 2,
    onJumpUnread: noop,
  }))
  assert.match(bottomUnread, /<button[^>]*class="fresh-count"[^>]*>2 new<\/button>/)
  assert.doesNotMatch(bottomUnread, /class="fresh"/)

  const bottomZero = renderToStaticMarkup(createElement(Scroll, {
    ...scrollProps,
    unreadCount: 0,
    onJumpUnread: noop,
  }))
  assert.doesNotMatch(bottomZero, /fresh-count/)
  assert.doesNotMatch(bottomZero, /class="fresh"/)

  const bottomFailed = renderToStaticMarkup(createElement(Scroll, {
    ...scrollProps,
    unreadCount: 2,
    unreadFailed: true,
    onJumpUnread: noop,
    onRetryUnread: noop,
  }))
  assert.match(bottomFailed, retryButton)
  assert.doesNotMatch(bottomFailed, /fresh-count/)
}

// 12. firstNew parity includes eligible quest rows and messages.
{
  const me = { id: "u-owner", role: "owner" as const }
  const questFirst: SeenEntry[] = [
    { key: "quest-q1", at: 20, quest: { id: "q1" } },
    { key: "m2", at: 30, message: { from: "god" } },
  ]
  const foundQuest = firstNew(questFirst, 10, me, [me])
  assert.equal(foundQuest.count, 2)
  assert.equal(foundQuest.first?.quest?.id, "q1")

  const msgFirst: SeenEntry[] = [
    { key: "m1", at: 15, message: { from: "god" } },
    { key: "quest-q2", at: 25, quest: { id: "q2" } },
  ]
  const foundMsg = firstNew(msgFirst, 10, me, [me])
  assert.equal(foundMsg.count, 2)
  assert.equal(foundMsg.first?.key, "m1")
  assert.equal(foundMsg.first?.quest, undefined)
}

// 13. Coordinator wiring and CSS guardrails.
{
  const view = readFileSync("src/web/game/chat/view.tsx", "utf8")
  assert.match(view, /visit\.unreadReady/)
  assert.match(view, /visit\.unreadFailed/)
  assert.match(view, /visit\.retryUnread/)
  assert.match(view, /jump\.jumpTo\(questId,\s*"quest",\s*viaKeyboard\)/)
  assert.match(view, /jump\.jumpTo\(msgId,\s*"msg",\s*viaKeyboard\)/)
  assert.match(view, /onJumpUnread=\{onJumpUnread\}/)
  assert.match(view, /unreadFailed=\{visit\.unreadFailed\}/)
  assert.match(view, /onRetryUnread=\{visit\.retryUnread\}/)

  const css = readFileSync("src/web/reply.css", "utf8")
  assert.match(css, /\.fresh-controls\b/)
  assert.match(css, /\.fresh-count\b/)
  assert.match(css, /\.fresh-retry\b/)
  assert.match(css, /min-height:\s*var\(--tap\)/)
  assert.match(css, /:focus-visible/)
  assert.match(css, /var\(--vv-bottom,\s*0px\)/)
}

console.log("unread-control checks passed")
