/** The text of agents and people: paragraphs, lists, bold, code, diff blocks, safe links, tables, charts and optional chat blocks.
 *  Uses marked's Lexer to build React elements only — never HTML. */
import { Lexer, type Token, type Tokens } from "marked"
import { Button } from "./game/kit.tsx"
import { OutputFence, previewFence } from "./game/output-fence.tsx"
import { Component, Fragment, memo, useEffect, useRef, useState, type ReactNode } from "react"
import { formatValue, parseBlocks, type Align, type BracketBlock, type ChartBlock, type TableBlock } from "../blocks.ts"
import { DiffBlock } from "./diff-lazy.tsx"
import { isT3Link, type PlaceFn as Resolver } from "./places.ts"
import { injectStyleOnce } from "./style-once.ts"
import outputCss from "./game/markdown-output.css" with { type: "text" }

injectStyleOnce("markdown-output", outputCss)

// Readers with a file index can opt in to resolving relative paths in prose and inline code.
type PlaceFn = Resolver & { file?: Resolver }

export type { PlaceFn }

// Fenced Markdown is a display surface. It cannot navigate, even by an
// internal fragment, resolve an agent link or open a file through the host.
const previewText: PlaceFn = (target, label) => ({ text: label ?? (isT3Link(target) ? "agent" : target) })

const DIFF_FOLD_LINES = 2_000

const BARE_TARGET =
  /(file:\/\/[^\s<>"'`]*[^\s<>"'`.,;:!?)\]*]|(?<![\w.-])(?:t3code|t3):(?:\/\/)?[^\s<>"'`]*[^\s<>"'`.,;:!?)\]*])|((?<![\w/.-])\/(?:home|Users|tmp|var|srv|opt|root|workspace|workspaces)\/[^\s<>"'`]*[^\s<>"'`.,;:!?)\]*])/g

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

const newLexer = () => new Lexer({ gfm: true, breaks: false })

function safeHref(href?: string): { href: string; internal: boolean } | undefined {
  if (!href) return undefined
  const s = href.trim()
  if (s.startsWith("#")) return { href: s, internal: true }
  if (/^https?:\/\//i.test(s) && !isT3Link(s)) return { href: s, internal: false }
  return undefined
}

function renderLink(href: string, text: ReactNode, key: string, internal = false) {
  return internal
    ? <a key={key} href={href}>{text}</a>
    : <a key={key} href={href} target="_blank" rel="noopener noreferrer">{text}</a>
}

function plainText(text: string, names: string[], key: string): ReactNode {
  if (!names.length || !text.includes("@")) return text
  const parts = text.split(new RegExp(`(@(?:${names.map(escape).join("|")}))(?![\\p{L}\\p{N}])`, "giu"))
  return parts.map((p, i) => i % 2 ? <b key={`${key}-${i}`} className="mention">{p}</b> : p)
}

function resolveLinkToken(
  target: string,
  label: string | undefined,
  labelNode: ReactNode | undefined,
  place: PlaceFn | undefined,
  key: string,
): ReactNode {
  if (place) {
    const resolved = place(target, label)
    if (resolved) {
      const safe = safeHref(resolved.href)
      if (safe) return renderLink(safe.href, resolved.text, key, safe.internal)
      return resolved.text
    }
  }
  const safe = safeHref(target)
  if (safe) {
    const text = labelNode ?? label ?? target.replace(/^https?:\/\//i, "")
    return renderLink(safe.href, text, key, safe.internal)
  }
  if (labelNode !== undefined) return labelNode
  if (label !== undefined) return label
  if (isT3Link(target)) return "agent"
  return target
}

function relativeFiles(text: string, names: string[], place: PlaceFn | undefined, key: string): ReactNode {
  if (!place?.file || !text.includes(".")) return plainText(text, names, key)
  const parts = text.split(/((?<![\w./-])(?:\.\/)?(?:[\w.-]+\/)*[\w-]+\.[\w-]+(?::\d+|#L\d+)?)(?![\w/-])/g)
  return parts.map((part, i) => {
    const file = i % 2 ? place.file?.(part) : undefined
    return file?.href?.startsWith("#") ? renderLink(file.href, part, key + i, true) : <Fragment key={key + i}>{plainText(part, names, key + i)}</Fragment>
  })
}

function renderPlain(text: string, names: string[], place: PlaceFn | undefined, keyPrefix: string): ReactNode[] {
  const out: ReactNode[] = []
  let last = 0, k = 0
  for (const m of text.matchAll(BARE_TARGET)) {
    const idx = m.index ?? 0
    if (idx > last) out.push(<Fragment key={`${keyPrefix}-p${k}`}>{relativeFiles(text.slice(last, idx), names, place, `${keyPrefix}-m${k}`)}</Fragment>)
    const [all, bareUrl, barePath] = m
    const key = `${keyPrefix}-b${k++}`
    if (bareUrl !== undefined) {
      out.push(<Fragment key={key}>{resolveLinkToken(bareUrl, undefined, undefined, place, key)}</Fragment>)
    } else if (barePath !== undefined) {
      if (place) {
        const resolved = place(barePath)
        if (resolved) {
          const safe = safeHref(resolved.href)
          out.push(<Fragment key={key}>{safe ? renderLink(safe.href, resolved.text, key, safe.internal) : resolved.text}</Fragment>)
        } else {
          out.push(barePath)
        }
      } else {
        out.push(barePath)
      }
    }
    last = idx + all.length
  }
  if (last < text.length) out.push(<Fragment key={`${keyPrefix}-end`}>{relativeFiles(text.slice(last), names, place, `${keyPrefix}-me`)}</Fragment>)
  return out
}

function renderInlineTokens(tokens: readonly Token[], names: string[], place: PlaceFn | undefined, keyPrefix: string): ReactNode[] {
  return tokens.map((tok, i) => {
    const k = `${keyPrefix}-${i}`
    switch (tok.type) {
      case "codespan": {
        const text = (tok as Tokens.Codespan).text
        const file = place?.file?.(text)
        return <code key={k}>{file?.href?.startsWith("#") ? renderLink(file.href, text, k, true) : text}</code>
      }
      case "strong":
        return <strong key={k}>{renderInlineTokens((tok as Tokens.Strong).tokens, names, place, k)}</strong>
      case "em":
        return <em key={k}>{renderInlineTokens((tok as Tokens.Em).tokens, names, place, k)}</em>
      case "del":
        return <del key={k}>{renderInlineTokens((tok as Tokens.Del).tokens, names, place, k)}</del>
      case "link": {
        const l = tok as Tokens.Link
        if (l.autolink && /^mailto:/i.test(l.href)) return <Fragment key={k}>{l.raw}</Fragment>
        if (l.autolink) return <Fragment key={k}>{resolveLinkToken(l.href, undefined, undefined, place, k)}</Fragment>
        const labelNode = l.tokens?.length ? renderInlineTokens(l.tokens, names, place, k) : l.text
        return <Fragment key={k}>{resolveLinkToken(l.href, l.text, labelNode, place, k)}</Fragment>
      }
      case "image":
        return <Fragment key={k}>{(tok as Tokens.Image).text || tok.raw}</Fragment>
      case "br":
        return <br key={k} />
      case "escape":
        return <Fragment key={k}>{(tok as Tokens.Escape).text}</Fragment>
      case "html":
        return <Fragment key={k}>{tok.raw}</Fragment>
      case "checkbox":
        return <Fragment key={k}>{(tok as Tokens.Checkbox).checked ? "[x] " : "[ ] "}</Fragment>
      case "text": {
        const t = tok as Tokens.Text
        if (t.tokens?.length) return <Fragment key={k}>{renderInlineTokens(t.tokens, names, place, k)}</Fragment>
        return <Fragment key={k}>{renderPlain(t.text, names, place, k)}</Fragment>
      }
      default:
        return <Fragment key={k}>{renderPlain(tok.raw, names, place, k)}</Fragment>
    }
  })
}

function inline(text: string, names: string[], place?: PlaceFn, keyPrefix = "i"): ReactNode[] {
  return renderInlineTokens(newLexer().inlineTokens(text), names, place, keyPrefix)
}

class FenceBoundary extends Component<{ code: string; children: ReactNode }, { failed: boolean }> {
  state = { failed: false }
  static getDerivedStateFromError() { return { failed: true } }
  render() {
    if (this.state.failed) return <pre tabIndex={0}><code>{this.props.code}</code></pre>
    return this.props.children
  }
}

/**
 * Renders a ```diff or ```patch block via @pierre/diffs (DiffBlock) only once it comes into view.
 * Shows plain code until then and whenever loading fails. Blocks over 2,000 lines start folded.
 */
function LazyDiffFence({ code, lang }: { code: string; lang?: string }) {
  const lineCount = code ? code.split("\n").length : 0
  const huge = lineCount > DIFF_FOLD_LINES
  const [open, setOpen] = useState(!huge)
  const [inView, setInView] = useState(false)
  const [alertVisible, setAlertVisible] = useState(false)
  const hostRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open || inView) return
    const el = hostRef.current
    if (!el) return
    if (typeof IntersectionObserver === "undefined") return
    const io = new IntersectionObserver(
      entries => {
        if (entries.some(e => e.isIntersecting)) {
          setInView(true)
          io.disconnect()
        }
      },
      { rootMargin: "200px 0px" },
    )
    io.observe(el)
    return () => io.disconnect()
  }, [open, inView])

  useEffect(() => {
    if (!inView || !open) return
    const el = hostRef.current
    if (!el || typeof MutationObserver === "undefined") return
    const sync = () => setAlertVisible(Boolean(el.querySelector('[role="alert"]')))
    sync()
    const mo = new MutationObserver(sync)
    mo.observe(el, { childList: true, subtree: true })
    return () => mo.disconnect()
  }, [inView, open])

  if (!open) {
    return (
      <div className="md-diff md-diff-folded" data-diff-folded="">
        <Button feelKind={false} type="button" className="quiet md-diff-toggle" aria-expanded={false} onClick={() => setOpen(true)}>
          Show diff ({lineCount.toLocaleString()} lines)
        </Button>
      </div>
    )
  }

  return (
    <div ref={hostRef} className="md-diff" data-diff-block="">
      {huge && (
        <div className="md-diff-bar">
          <small>{lineCount.toLocaleString()} lines</small>
          <Button feelKind={false} type="button" className="quiet md-diff-toggle" aria-expanded={true} onClick={() => setOpen(false)}>
            Hide diff
          </Button>
        </div>
      )}
      {inView ? (
        <FenceBoundary code={code}>
          <DiffBlock text={code} lang={lang} />
          {alertVisible && <pre tabIndex={0}><code>{code}</code></pre>}
        </FenceBoundary>
      ) : (
        <pre tabIndex={0}><code>{code}</code></pre>
      )}
    </div>
  )
}

function renderCodeBlock(rawLang: string, code: string, key: string): ReactNode {
  const parts = rawLang.trim().split(/\s+/)
  const lang = (parts[0] ?? "").toLowerCase()
  if (lang === "diff" || lang === "patch") {
    return <LazyDiffFence key={key} code={code} lang={parts[1] || undefined} />
  }
  return <pre key={key} tabIndex={0}><code>{code}</code></pre>
}

function renderBlockTokens(tokens: readonly Token[], names: string[], place: PlaceFn | undefined, keyPrefix: string, inlineText = false): ReactNode[] {
  const out: ReactNode[] = []
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!
    const k = `${keyPrefix}-${i}`
    switch (tok.type) {
      case "space":
      case "def":
        break
      case "heading": {
        const h = tok as Tokens.Heading
        out.push(<p key={k} role="heading" aria-level={h.depth}><strong>{renderInlineTokens(h.tokens, names, place, k)}</strong></p>)
        break
      }
      case "paragraph": {
        const p = tok as Tokens.Paragraph
        out.push(<p key={k}>{renderInlineTokens(p.tokens, names, place, k)}</p>)
        break
      }
      case "text": {
        const t = tok as Tokens.Text
        const inner = t.tokens?.length ? renderInlineTokens(t.tokens, names, place, k) : renderPlain(t.text, names, place, k)
        out.push(inlineText ? <Fragment key={k}>{inner}</Fragment> : <p key={k}>{inner}</p>)
        break
      }
      case "list": {
        const list = tok as Tokens.List
        const items = list.items.map((item, idx) => (
          <li key={`${k}-li-${idx}`}>
            {renderBlockTokens(item.tokens, names, place, `${k}-li-${idx}`, !item.loose)}
          </li>
        ))
        out.push(list.ordered
          ? <ol key={k} start={list.start === "" ? 1 : list.start}>{items}</ol>
          : <ul key={k}>{items}</ul>)
        break
      }
      case "checkbox":
        out.push(<Fragment key={k}>{(tok as Tokens.Checkbox).checked ? "[x] " : "[ ] "}</Fragment>)
        break
      case "code": {
        const c = tok as Tokens.Code
        out.push(renderCodeBlock(c.lang ?? "", c.text, k))
        break
      }
      case "blockquote": {
        const bq = tok as Tokens.Blockquote
        out.push(<blockquote key={k}>{renderBlockTokens(bq.tokens, names, place, k)}</blockquote>)
        break
      }
      case "hr":
        out.push(<hr key={k} />)
        break
      case "html":
        out.push(<p key={k}>{tok.raw}</p>)
        break
      default:
        if (tok.raw.trim()) out.push(<p key={k}>{renderPlain(tok.raw, names, place, k)}</p>)
        break
    }
  }
  return out
}

const alignAttr = (a: Align | undefined) => a && a !== "left" ? a : undefined

export function MarkdownTable({ block, names = [], place }: { block: TableBlock; names?: string[]; place?: PlaceFn }) {
  const headings = block.headers.map((h, i) => inline(h, names, place, `th-${i}`))
  return <div className="md-table-wrap" tabIndex={0} role="region" aria-label="Table">
    <table className="md-table">
      <thead>
        <tr>
          {headings.map((h, i) => <th key={i} scope="col" data-align={alignAttr(block.align[i])}>{h}</th>)}
        </tr>
      </thead>
      <tbody>
        {block.rows.map((row, ri) => <tr key={ri}>
          {row.map((cell, ci) => {
            const value = inline(cell, names, place, `td-${ri}-${ci}`)
            const heading = headings.length > 4 ? headings[ci] : undefined
            return <td key={ci} data-align={alignAttr(block.align[ci])}>
              {heading ? <>
                <span className="md-cell-heading" hidden>{heading}</span>
                <span>{value}</span>
              </> : value}
            </td>
          })}
        </tr>)}
      </tbody>
    </table>
  </div>
}

const trunc = (s: string, max: number) => s.length > max ? `${s.slice(0, Math.max(1, max - 1)).trimEnd()}…` : s
const fmtTick = (v: number, unit: string) => {
  const abs = Math.abs(v)
  const rounded = abs >= 100 ? Math.round(v) : abs >= 10 ? Number(v.toFixed(1)) : Number(v.toFixed(2))
  return formatValue(rounded, unit)
}

function BarSvg({ block, srText }: { block: ChartBlock; srText: string }) {
  const { points } = block
  const vals = points.map(p => p.value)
  const valStrings = points.map(p => formatValue(p.value, p.unit))
  const maxLabelChars = Math.min(14, Math.max(5, Math.max(...points.map(p => p.label.length))))
  const labelW = Math.round(maxLabelChars * 6.4 + 10)
  const maxValChars = Math.min(12, Math.max(4, Math.max(...valStrings.map(s => s.length))))
  const valW = Math.round(maxValChars * 6.6 + 10)
  const width = 360
  const plotLeft = labelW + 8
  const plotRight = width - valW - 8
  const plotW = Math.max(80, plotRight - plotLeft)

  const minVal = Math.min(0, ...vals)
  const maxVal = Math.max(0, ...vals)
  const allZero = minVal === 0 && maxVal === 0
  const span = allZero ? 1 : maxVal - minVal
  const xOf = (v: number) => allZero ? plotLeft : plotLeft + ((v - minVal) / span) * plotW
  const zeroX = xOf(0)

  const topPad = 8
  const rowH = 26
  const barH = 14
  const bottomPad = 20
  const height = topPad + points.length * rowH + bottomPad
  const axisY = topPad + points.length * rowH + 2
  const sharedUnit = points.every(p => p.unit === points[0]!.unit) ? points[0]!.unit : ""

  return <svg className="md-chart-svg" viewBox={`0 0 ${width} ${height}`} role="img" aria-label={srText}>
    <title>{block.title}</title>
    <line className="md-chart-grid" x1={plotLeft} y1={topPad} x2={plotLeft} y2={axisY} />
    <line className="md-chart-grid" x1={plotRight} y1={topPad} x2={plotRight} y2={axisY} />
    <line className="md-chart-axis" x1={zeroX} y1={topPad} x2={zeroX} y2={axisY} />
    {points.map((p, i) => {
      const y = topPad + i * rowH
      const cy = y + rowH / 2
      const xv = xOf(p.value)
      const bx = Math.min(zeroX, xv)
      const bw = p.value === 0 ? 2 : Math.max(3, Math.abs(xv - zeroX))
      const cls = p.value < 0 ? "md-chart-bar md-chart-bar-neg" : p.value === 0 ? "md-chart-bar md-chart-bar-zero" : "md-chart-bar"
      return <g key={i}>
        <title>{`${p.label}: ${valStrings[i]}`}</title>
        <text className="md-chart-label" x={labelW} y={cy} textAnchor="end" dominantBaseline="central">{trunc(p.label, maxLabelChars)}</text>
        <rect className={cls} x={bx} y={y + (rowH - barH) / 2} width={bw} height={barH} rx={3} />
        <text className="md-chart-val" x={width - 4} y={cy} textAnchor="end" dominantBaseline="central">{trunc(valStrings[i]!, maxValChars)}</text>
      </g>
    })}
    <text className="md-chart-tick" x={plotLeft} y={height - 4} textAnchor="start">{fmtTick(minVal, sharedUnit)}</text>
    {minVal < 0 && maxVal > 0 && zeroX - plotLeft > 28 && plotRight - zeroX > 28 &&
      <text className="md-chart-tick" x={zeroX} y={height - 4} textAnchor="middle">0</text>}
    {!allZero && <text className="md-chart-tick" x={plotRight} y={height - 4} textAnchor="end">{fmtTick(maxVal, sharedUnit)}</text>}
  </svg>
}

function LineSvg({ block, srText }: { block: ChartBlock; srText: string }) {
  const { points } = block
  const vals = points.map(p => p.value)
  const rawMin = Math.min(...vals)
  const rawMax = Math.max(...vals)
  let dMin: number, dMax: number
  if (rawMin === rawMax) {
    const pad = Math.abs(rawMin) * 0.2 || 1
    dMin = rawMin - pad
    dMax = rawMax + pad
  } else {
    const pad = (rawMax - rawMin) * 0.14
    dMin = rawMin >= 0 && rawMin - pad < 0 ? 0 : rawMin - pad
    dMax = rawMax <= 0 && rawMax + pad > 0 ? 0 : rawMax + pad
  }

  const sharedUnit = points.every(p => p.unit === points[0]!.unit) ? points[0]!.unit : ""
  const yTicks = [dMax, (dMax + dMin) / 2, dMin]
  const tickLabels = yTicks.map(v => fmtTick(v, sharedUnit))
  const maxTickChars = Math.min(10, Math.max(3, Math.max(...tickLabels.map(s => s.length))))

  const width = 360
  const height = 212
  const plotLeft = Math.round(maxTickChars * 6.4 + 14)
  const plotRight = width - 14
  const plotTop = 22
  const plotBottom = 176
  const plotW = plotRight - plotLeft
  const plotH = plotBottom - plotTop

  const xOf = (i: number) => points.length === 1 ? (plotLeft + plotRight) / 2 : plotLeft + (i / (points.length - 1)) * plotW
  const yOf = (v: number) => plotBottom - ((v - dMin) / (dMax - dMin)) * plotH

  const coords = points.map((p, i) => ({ x: xOf(i), y: yOf(p.value), p, valText: formatValue(p.value, p.unit) }))
  const linePts = coords.map(c => `${c.x.toFixed(1)},${c.y.toFixed(1)}`).join(" ")
  const baseY = Math.min(plotBottom, Math.max(plotTop, yOf(0)))
  const areaPts = coords.length > 1
    ? `${coords[0]!.x.toFixed(1)},${baseY.toFixed(1)} ${linePts} ${coords.at(-1)!.x.toFixed(1)},${baseY.toFixed(1)}`
    : ""

  // Choose readable X tick indices without collisions on a 360px phone screen.
  const xTickIndices: number[] = []
  if (points.length <= 6) {
    for (let i = 0; i < points.length; i++) xTickIndices.push(i)
  } else {
    const count = 5
    for (let k = 0; k < count; k++) {
      const idx = Math.round((k * (points.length - 1)) / (count - 1))
      if (!xTickIndices.includes(idx)) xTickIndices.push(idx)
    }
  }
  const maxXLabelChars = xTickIndices.length <= 3 ? 12 : xTickIndices.length <= 5 ? 9 : 7
  const showPointValues = points.length <= 7

  return <svg className="md-chart-svg" viewBox={`0 0 ${width} ${height}`} role="img" aria-label={srText}>
    <title>{block.title}</title>
    {yTicks.map((v, i) => {
      const y = yOf(v)
      return <g key={i}>
        <line className="md-chart-grid" x1={plotLeft} y1={y} x2={plotRight} y2={y} />
        <text className="md-chart-tick" x={plotLeft - 6} y={y} textAnchor="end" dominantBaseline="central">{trunc(tickLabels[i]!, maxTickChars)}</text>
      </g>
    })}
    {dMin < 0 && dMax > 0 && <line className="md-chart-axis" x1={plotLeft} y1={yOf(0)} x2={plotRight} y2={yOf(0)} />}
    {areaPts && <polygon className="md-chart-area" points={areaPts} />}
    {coords.length > 1 && <polyline className="md-chart-line" points={linePts} />}
    {coords.map((c, i) => {
      const above = c.y > plotTop + 14
      const labelY = above ? c.y - 8 : c.y + 14
      const anchor = i === 0 && coords.length > 1 ? "start" : i === coords.length - 1 && coords.length > 1 ? "end" : "middle"
      return <g key={i}>
        <title>{`${c.p.label}: ${c.valText}`}</title>
        <circle className="md-chart-dot" cx={c.x} cy={c.y} r={3.2} />
        {showPointValues && <text className="md-chart-val" x={c.x} y={labelY} textAnchor={anchor}>{c.valText}</text>}
      </g>
    })}
    {xTickIndices.map((idx, pos) => {
      const anchor = xTickIndices.length === 1 ? "middle" : pos === 0 ? "start" : pos === xTickIndices.length - 1 ? "end" : "middle"
      return <text key={idx} className="md-chart-tick" x={coords[idx]!.x} y={plotBottom + 18} textAnchor={anchor}>
        {trunc(points[idx]!.label, maxXLabelChars)}
      </text>
    })}
  </svg>
}

export function Chart({ block }: { block: ChartBlock }) {
  const kindWord = block.chart === "bar" ? "Bar chart" : "Line chart"
  const srText = `${kindWord}: ${block.title}. ${block.points.map(p => `${p.label}: ${formatValue(p.value, p.unit)}`).join(", ")}.`
  return <figure className="md-chart">
    <figcaption className="md-chart-title">{block.title}</figcaption>
    {block.chart === "bar" ? <BarSvg block={block} srText={srText} /> : <LineSvg block={block} srText={srText} />}
    <p className="sr-only">{srText}</p>
  </figure>
}

export const Markdown = memo(function Markdown({ text, names = [], place, renderBracket, renderFence, output }: {
  text: string
  names?: string[]
  place?: PlaceFn
  /** Allow static previews only on agent-authored results. */
  output?: boolean
  renderBracket?: (block: BracketBlock, key: string) => ReactNode
  renderFence?: (lang: string, code: string, key: string) => ReactNode
}) {
  const blocks = parseBlocks(text, { brackets: !!renderBracket })
  const out: ReactNode[] = []
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i]!
    const key = `b-${i}`
    if (b.kind === "text") {
      out.push(...renderBlockTokens(newLexer().lex(b.text), names, place, key))
    } else if (b.kind === "code") {
      const format = output && previewFence(b)
      out.push(format
        ? <FenceBoundary key={key} code={b.code}>
            <OutputFence format={format} code={b.code}>
              {format === "Markdown" && <Markdown text={b.code} names={names} place={previewText} />}
            </OutputFence>
          </FenceBoundary>
        : renderFence?.(b.lang, b.code, key) ?? renderCodeBlock(b.lang, b.code, key))
    } else if (b.kind === "table") {
      out.push(<MarkdownTable key={key} block={b} names={names} place={place} />)
    } else if (b.kind === "chart") {
      out.push(<Chart key={key} block={b} />)
    } else if (renderBracket) {
      out.push(renderBracket(b, key))
    } else {
      out.push(<p key={key}>{b.raw}</p>)
    }
  }
  if (place === previewText && !out.length) return <pre className="rich-source" tabIndex={0}><code>{text}</code></pre>
  return <div className="md" data-output={output || undefined}>{out}</div>
})
