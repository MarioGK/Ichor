/** Split citation controls, cards and shadow selection from the public entry point. */
import type { Move } from "./move.ts"

export const move: Move = {
  from: "src/web/cite.tsx",
  stay: ["GONE_OR_CHANGED_LINE", "readValidSelection", "CiteLayer", "CiteTarget", "CiteIcon", "alnum", "citeHandlers", "pendingJump", "registerCiteHandler"],
  to: {
    "src/web/game/cite-jump.ts": {
      what: "Open a citation locally or navigate to its source.",
      names: ["citeOpenSeq", "openCite"],
    },
    "src/web/game/cite-position.ts": {
      what: "Place the floating button without covering the selected words.",
      names: ["placeFloatButton"],
    },
    "src/web/game/cite-cards.tsx": {
      what: "Cited passages in drafts, outbox entries, sent messages and missing places.",
      names: ["GONE_LINE", "CiteGoneBanner", "ComposerCites", "OutboxCites", "SentCiteCard", "MessageCites"],
    },
    "src/web/game/cite-controls.tsx": {
      what: "Floating Cite button, standalone touch bar and comment bar outside the chat.",
      names: ["CiteControls"],
    },
    "src/web/game/cite-diff.ts": {
      what: "Read a passage selected in a shadow-rooted Changes view.",
      names: ["lastDiffAnchor", "diffPointerDown", "DiffCiteMeta", "findOpenShadowRoot", "readDiffCiteMeta", "clampedRowRange", "unionRectBoxes", "clearShadowSelections", "readShadowDiffSelection"],
    },
  },
  unfold(_, code) {
    // Keep the page listeners and status region mounted even when the controls are absent.
    const layer = code.indexOf("export function CiteLayer()")
    if (layer < 0) return code
    const pointer = code.indexOf("      const path =", code.indexOf("    const onPointerDown", layer))
    const after = code.indexOf("      if (targetEl?.closest", pointer)
    if (pointer < 0 || after < 0) throw new Error("Cannot separate diff pointer tracking")
    const track = code.slice(pointer, after).trimEnd().replace(/^    /gm, "")
    code = code.slice(0, pointer) + "      const hitDiffGutter = diffPointerDown(e)\n\n" + code.slice(after)
    code += "\nfunction diffPointerDown(e: PointerEvent) {\n" + track + "\n  return hitDiffGutter\n}\n"
    // The receiving page and the deferred jump both update the pending request.
    code = code.replace("let pendingCiteRequest: CiteOpenRequest | undefined", "const pendingJump: { current?: CiteOpenRequest } = {}")
      .replaceAll("pendingCiteRequest", "pendingJump.current")
    const refs = code.indexOf("  const touchBarRef", layer)
    const events = code.indexOf("  // Track visualViewport", refs)
    const listeners = code.indexOf("  // Single page-wide", events)
    const show = code.indexOf("  const showFloat", events)
    const status = code.indexOf('      <div className="sr-only"', show)
    const button = code.indexOf("      {showFloat", status)
    if (Math.min(refs, events, show, status, button, listeners) < 0) throw new Error("Cannot separate CiteLayer")
    return code.slice(0, refs) + code.slice(events, show) +
      "  return (\n    <>\n" + code.slice(status, button) +
      "      <CiteControls floatRef={floatRef} />\n    </>\n  )\n}\n\n" +
      "function CiteControls({ floatRef }: { floatRef: React.RefObject<HTMLButtonElement | null> }) {\n" +
      code.slice(code.indexOf("  const sel = useCiteSelection()", layer), code.indexOf("  const ann =", layer)) +
      code.slice(refs, events) + code.slice(show, status) + code.slice(button)
  },
}
