/** The text of agents and people: paragraphs, lists, bold, code, links, tables, charts and optional chat blocks.
 *  It becomes elements, never HTML. */
import { memo, type ReactNode } from "react"
import { formatValue, parseBlocks, type Align, type BracketBlock, type ChartBlock, type TableBlock } from "../blocks.ts"

const INLINE = /(?<!`)(`+)(?!`)([^\n]+?)(?<!`)\1(?!`)|\*\*([^\n]+?)\*\*|\[([^\]\n]{1,300})\]\((https?:\/\/[^\s)]+)\)|(https?:\/\/[^\s<>"'`]*[^\s<>"'`.,;:!?)\]*])|(?<![\w*])\*([^\s*](?:[^*\n]*[^\s*])?)\*(?![\w*])/g
const link = (href: string, text: ReactNode, key: number) => <a key={key} href={href} target="_blank" rel="noopener noreferrer">{text}</a>
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

function plainText(text: string, names: string[], key: string): ReactNode {
  if (!names.length || !text.includes("@")) return text
  const parts = text.split(new RegExp(`(@(?:${names.map(escape).join("|")}))(?![\\p{L}\\p{N}])`, "giu"))
  return parts.map((p, i) => i % 2 ? <b key={`${key}-${i}`} className="mention">{p}</b> : p)
}

function inline(text: string, names: string[], depth = 0): ReactNode[] {
  const out: ReactNode[] = []
  let last = 0, k = 0
  for (const m of text.matchAll(INLINE)) {
    out.push(plainText(text.slice(last, m.index), names, `${k}`))
    const [all, _ticks, code, bold, label, href, url, soft] = m
    k++
    const codeText = code !== undefined && code.length >= 2 && code.startsWith(" ") && code.endsWith(" ") && /[^ ]/.test(code)
      ? code.slice(1, -1)
      : code
    out.push(codeText !== undefined ? <code key={k}>{codeText}</code>
      : bold !== undefined ? <strong key={k}>{depth < 2 ? inline(bold, names, depth + 1) : bold}</strong>
      : href !== undefined ? link(href, label, k)
      : url !== undefined ? link(url, url.replace(/^https?:\/\//, ""), k)
      : <em key={k}>{soft}</em>)
    last = m.index + all.length
  }
  out.push(plainText(text.slice(last), names, "end"))
  return out
}

const ITEM = /^\s*(?:[-*•]|(\d{1,3})[.)])\s+(.*)$/

function renderTextSegment(text: string, names: string[], keyPrefix: string): ReactNode[] {
  const out: ReactNode[] = []
  const lines = text.split("\n")
  for (let i = 0; i < lines.length;) {
    const l = lines[i]!
    if (!l.trim()) { i++; continue }
    if (ITEM.test(l)) {
      const items: string[] = [], first = ITEM.exec(l)![1], ordered = first !== undefined
      for (; i < lines.length; i++) {
        const m = ITEM.exec(lines[i]!)
        if (m && (m[1] !== undefined) === ordered) items.push(m[2]!)
        else if (!m && /^\s{2,}\S/.test(lines[i]!)) items[items.length - 1] += `\n${lines[i]!.trim()}`
        else break
      }
      const list = items.map((x, n) => <li key={n}>{inline(x, names)}</li>)
      out.push(ordered ? <ol key={`${keyPrefix}-${out.length}`} start={Number(first)}>{list}</ol> : <ul key={`${keyPrefix}-${out.length}`}>{list}</ul>)
    } else if (/^#{1,6}\s/.test(l)) {
      out.push(<p key={`${keyPrefix}-${out.length}`}><strong>{inline(l.replace(/^#+\s+/, ""), names)}</strong></p>)
      i++
    } else {
      const para: string[] = []
      for (; i < lines.length && lines[i]!.trim() && !ITEM.test(lines[i]!) && !/^#{1,6}\s/.test(lines[i]!); i++) para.push(lines[i]!)
      out.push(<p key={`${keyPrefix}-${out.length}`}>{inline(para.join("\n"), names)}</p>)
    }
  }
  return out
}

const alignAttr = (a: Align | undefined) => a && a !== "left" ? a : undefined

export function MarkdownTable({ block, names = [] }: { block: TableBlock; names?: string[] }) {
  return <div className="md-table-wrap" tabIndex={0} role="region" aria-label="Table">
    <table className="md-table">
      <thead>
        <tr>
          {block.headers.map((h, i) => <th key={i} scope="col" data-align={alignAttr(block.align[i])}>{inline(h, names)}</th>)}
        </tr>
      </thead>
      <tbody>
        {block.rows.map((row, ri) => <tr key={ri}>
          {row.map((cell, ci) => <td key={ci} data-align={alignAttr(block.align[ci])}>{inline(cell, names)}</td>)}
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

export const Markdown = memo(function Markdown({ text, names = [], renderBracket }: {
  text: string
  names?: string[]
  renderBracket?: (block: BracketBlock, key: string) => ReactNode
}) {
  const blocks = parseBlocks(text, { brackets: !!renderBracket })
  const out: ReactNode[] = []
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i]!
    const key = `b-${i}`
    if (b.kind === "text") {
      out.push(...renderTextSegment(b.text, names, key))
    } else if (b.kind === "code") {
      out.push(<pre key={key} tabIndex={0}><code>{b.code}</code></pre>)
    } else if (b.kind === "table") {
      out.push(<MarkdownTable key={key} block={b} names={names} />)
    } else if (b.kind === "chart") {
      out.push(<Chart key={key} block={b} />)
    } else if (renderBracket) {
      out.push(renderBracket(b, key))
    } else {
      out.push(<p key={key}>{b.raw}</p>)
    }
  }
  return <div className="md">{out}</div>
})
