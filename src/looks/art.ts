/** Art wrappers for /looks: wraps existing sigils and brand bloom with unique per-call SVG IDs. */
import { readFileSync } from "node:fs"
import { beingSvg, loadBeings } from "../web/game/sigil/being.ts"
import { anyUiIcon, type AnyUiIconName } from "../web/game/sigil/icons-more.ts"
import { ensureSubjects, questSigil, type ActId, type GroundId, type SubjectId } from "../web/game/sigil/quest.ts"
import { angel, citadel } from "../web/game/sigil/world.ts"
import { data } from "./data.ts"
import type { LookData, LookQuest } from "./types.ts"

export type { AnyUiIconName }

const BLOOM_SVG = readFileSync(new URL("../web/brand/icon.svg", import.meta.url), "utf8").trim()

let seq = 0
let ready: Promise<void> | undefined

/** Escape plain text for HTML content and attribute values. */
export function esc(s: string): string {
  return s
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;")
}

/** Prefix every SVG id and its internal url(#...) / href="#..." references so multiple SVGs never collide. */
function scopeIds(svg: string): string {
  const ids = new Set<string>()
  for (const m of svg.matchAll(/\bid=(["'])([^"']+)\1/g)) {
    if (m[2]) ids.add(m[2])
  }
  if (!ids.size) return svg
  const prefix = `lk${++seq}-`
  let out = svg.replace(/\bid=(["'])([^"']+)\1/g, (_, q: string, id: string) => `id=${q}${prefix}${id}${q}`)
  out = out.replace(/url\((['"]?)#([^)'"]+)\1\)/g, (all, q: string, id: string) => (ids.has(id) ? `url(${q}#${prefix}${id}${q})` : all))
  out = out.replace(/\b((?:xlink:)?href=)(["'])#([^"']+)\2/g, (all, attr: string, q: string, id: string) =>
    ids.has(id) ? `${attr}${q}#${prefix}${id}${q}` : all,
  )
  return out
}

function sizeCitadel(svg: string, width: number): string {
  const height = Math.max(1, Math.round((width * 112) / 160))
  return svg.replace('viewBox="0 0 160 112"', `viewBox="0 0 160 112" width="${width}" height="${height}"`)
}

/** One-colour icon inheriting the surrounding text colour. */
export function icon(name: AnyUiIconName, size?: number): string {
  return scopeIds(anyUiIcon(name, { tone: "mono", ...(size !== undefined ? { size } : {}) }))
}

/** Quest sigil for a LookQuest. */
export function questArt(q: LookQuest, size: number): string {
  return scopeIds(
    questSigil(q.subject as SubjectId, q.act as ActId, q.ground as GroundId, q.sigil, {
      theme: "dark",
      size,
    }),
  )
}

/** Leader, hero, or God being portrait. */
export function beingArt(id: string, size: number, level = 1): string {
  return scopeIds(beingSvg(id, level, "working", { theme: "dark", size }))
}

/** The God's central citadel at any of its 8 stages. */
export function citadelArt(d: LookData["citadel"], size?: number): string {
  const raw = citadel(d.stage, d.state, { tone: "dark" })
  return scopeIds(size !== undefined ? sizeCitadel(raw, size) : raw)
}

/** A city silhouette on the map, using citadel stages 1 to 5 at a small size. */
export function cityArt(stage: 1 | 2 | 3 | 4 | 5, size: number): string {
  return scopeIds(sizeCitadel(citadel(stage, "whole", { tone: "dark" }), size))
}

/** The Angel of Judgement in waiting, fighting, or beaten state. */
export function angelArt(state: "waiting" | "fighting" | "beaten", size: number): string {
  return scopeIds(angel(state, { tone: "dark", size }))
}

/** The God's winged crimson bloom from src/web/brand/icon.svg. */
export function bloom(size: number): string {
  const sized = BLOOM_SVG.replace(/\bwidth="512"\s+height="512"/, `width="${size}" height="${size}"`)
  return scopeIds(sized)
}

/** Preload all being and quest subject packs needed by the sample data. */
export function artReady(): Promise<void> {
  if (!ready) {
    const beings = [
      data.god.being,
      ...data.leaders.map(l => l.being),
      ...data.quest.tasks.map(t => t.being),
    ]
    const subjects = data.quests.map(q => q.subject)
    ready = Promise.all([loadBeings(beings), ensureSubjects(subjects)]).then(() => undefined)
  }
  return ready
}
