// Reads themes of Noe, T3 Code and VS Code, and finds and unpacks the ones of Open VSX. `look.js` loads it when somebody
// imports or searches. Everything here is only text and numbers: nothing of a package runs.

// JSON as VS Code writes it, with comments and commas at the end.
function loose(text) {
  let out = '', i = 0
  while (i < text.length) {
    const c = text[i]
    if (c === '"') {
      const from = i++
      while (i < text.length && text[i] !== '"') i += text[i] === '\\' ? 2 : 1
      out += text.slice(from, ++i)
    } else if (c === '/' && text[i + 1] === '/') { while (i < text.length && text[i] !== '\n') i++ }
    else if (c === '/' && text[i + 1] === '*') { const end = text.indexOf('*/', i + 2); i = end < 0 ? text.length : end + 2 }
    else if (c === ',' && /^(?:\s|\/\/.*\n|\/\*[^]*?\*\/)*[}\]]/.test(text.slice(i + 1, i + 2000))) i++
    else { out += c; i++ }
  }
  try { return JSON.parse(out.replace(/^\uFEFF/, '')) } catch { throw Error('This is not a theme: the text is not valid JSON.') }
}

// Any color of CSS, over another one, as [r, g, b].
const paper = document.createElement('canvas').getContext('2d', { willReadFrequently: true })
function rgb(text, under) {
  if (typeof text !== 'string' || !CSS.supports('color', text.trim())) return null
  paper.clearRect(0, 0, 1, 1)
  if (under) { paper.fillStyle = hex(under); paper.fillRect(0, 0, 1, 1) }
  paper.fillStyle = text.trim()
  paper.fillRect(0, 0, 1, 1)
  const [r, g, b, a] = paper.getImageData(0, 0, 1, 1).data
  return a ? [r, g, b] : null
}
const hex = c => '#' + c.map(v => v.toString(16).padStart(2, '0')).join('')
const light = c => c.map(v => v / 255).map(v => v <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4).reduce((sum, v, i) => sum + v * [.2126, .7152, .0722][i], 0)
const contrast = (a, b) => (Math.max(light(a), light(b)) + .05) / (Math.min(light(a), light(b)) + .05)

const side = () => ({ page: '', accent: '', colors: [] })
const theme = name => ({ noe_theme: 1, name: String(name || 'Theme').trim().slice(0, 48), light: side(), dark: side(), css: '', source: '', version: '', link: '' })

/** One theme from the text of a file. The name of the file helps when the theme has none. */
export function themesFrom(text, file = '') {
  const value = loose(text)
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('This is not a theme.')
  if (value.noe_theme) return { ...theme(value.name), light: { ...side(), ...value.light }, dark: { ...side(), ...value.dark }, css: String(value.css ?? ''), source: String(value.source ?? ''), version: String(value.version ?? ''), link: String(value.link ?? '') }
  if (value.version === 1 || (value.appearance && (value.canvas || value.colors))) return fromT3(value)
  if (value.tokenColors || Object.keys(value.colors ?? {}).some(k => k.includes('.'))) return fromCode(value, value.displayName || value.name || file.replace(/(-color-theme)?\.jsonc?$/i, ''))
  throw Error('This file has no colors that Noe knows.')
}

// The roles of T3 Code by the names of Noe.
const ROLES = {
  sidebar: 'side-bg', surface: 'card', surfaceRaised: 'raised', accentSurface: 'active', border: 'line', input: 'line-strong', text: 'text', textMuted: 'muted', placeholder: 'faint',
  accentForeground: 'accent-ink', messageActionHover: 'accent-hover', errorForeground: 'bad', warningForeground: 'ask', updateForeground: 'busy', messageSurface: 'mine', messageForeground: 'mine-text',
  codeBackground: 'code-bg', codeForeground: 'code-text', terminalBackground: 'screen-bg', terminalForeground: 'screen-text', terminalCursor: 'screen-cursor',
}
const TOKENS = { keyword: 'code-keyword', string: 'code-string', comment: 'code-comment', number: 'code-number', type: 'code-type', function: 'code-function', property: 'code-property', punctuation: 'code-mark' }
function fromT3(value) {
  if (value.appearance !== 'light' && value.appearance !== 'dark') throw Error('The theme does not say whether it is light or dark.')
  const out = theme(value.name)
  const sides = { [value.appearance]: { canvas: value.canvas, accent: value.accent, ...value.colors }, ...value.variants }
  for (const mode of ['light', 'dark']) {
    const colors = sides[mode], into = out[mode]
    if (!colors) continue
    const page = rgb(colors.canvas) ?? (mode === 'light' ? [252, 252, 252] : [0, 0, 0]), accent = rgb(colors.accent, page)
    into.page = hex(page)
    if (accent) into.accent = hex(accent)
    for (const [role, name] of Object.entries(ROLES)) { const c = rgb(colors[role], page); if (c) into.colors.push({ name, value: hex(c) }) }
    for (const [token, name] of Object.entries(TOKENS)) { const c = rgb(value.syntax?.[mode]?.[token]?.color, page); if (c) into.colors.push({ name, value: hex(c) }) }
  }
  if (typeof value.css === 'string') out.css = value.css.slice(0, 100000)
  return out
}

const SCOPES = {
  'code-keyword': ['keyword.control', 'keyword', 'storage'], 'code-string': ['string'], 'code-comment': ['comment'], 'code-number': ['constant.numeric', 'constant'], 'code-type': ['entity.name.type', 'support.type', 'entity.name.class'],
  'code-function': ['entity.name.function', 'support.function'], 'code-property': ['variable.other.property', 'support.type.property-name', 'variable'], 'code-mark': ['punctuation', 'keyword.operator'],
}
const ANSI = ['Black', 'Red', 'Green', 'Yellow', 'Blue', 'Magenta', 'Cyan', 'White']
function fromCode(value, name) {
  const colors = value.colors ?? {}, page = rgb(colors['editor.background'] ?? colors['editorPane.background'])
  if (!page) throw Error('This theme for VS Code has no "editor.background", so there is no page color.')
  const kind = String(value.type ?? '').toLowerCase()
  const mode = /light/.test(kind) ? 'light' : /dark|hc-black/.test(kind) ? 'dark' : light(page) < .179 ? 'dark' : 'light'
  const out = theme(name.replace(/[-_.]+/g, ' ').trim()), into = out[mode]
  const pick = (...keys) => { for (const key of keys) { const c = rgb(colors[key], page); if (c) return c } return null }
  into.page = hex(page)
  const accent = ['button.background', 'focusBorder', 'textLink.foreground', 'activityBarBadge.background', 'progressBar.background'].map(k => rgb(colors[k], page)).find(c => c && contrast(c, page) >= 1.6)
  if (accent) into.accent = hex(accent)
  const set = (name, c, least = 0, on = page) => { if (c && contrast(c, on) >= least) into.colors.push({ name, value: hex(c) }) }
  set('text', pick('editor.foreground', 'foreground'), 4.5)
  set('muted', pick('descriptionForeground', 'sideBar.foreground'), 4.5)
  set('side-bg', pick('sideBar.background', 'activityBar.background'))
  set('card', pick('editorWidget.background', 'dropdown.background'))
  set('line', pick('panel.border', 'editorGroup.border', 'sideBar.border'))
  set('link', pick('textLink.foreground'), 4.5)
  set('bad', pick('editorError.foreground', 'errorForeground'), 4.5)
  set('ask', pick('editorWarning.foreground'), 4.5)
  const code = pick('textCodeBlock.background') ?? page
  set('code-bg', code)
  set('code-text', pick('editor.foreground', 'foreground'), 4.5, code)
  const screen = pick('terminal.background', 'panel.background') ?? page
  set('screen-bg', screen)
  set('screen-text', pick('terminal.foreground', 'editor.foreground'), 4.5, screen)
  ANSI.forEach((word, i) => { set('a' + i, pick('terminal.ansi' + word), 3, screen); set('a' + (i + 8), pick('terminal.ansiBright' + word), 3, screen) })
  // The longest scope that fits wins, and of two the later rule.
  const rules = (Array.isArray(value.tokenColors) ? value.tokenColors : []).slice(0, 2000).flatMap(rule => {
    const scopes = typeof rule?.scope === 'string' ? rule.scope.split(',') : Array.isArray(rule?.scope) ? rule.scope : []
    return scopes.filter(s => typeof s === 'string').map(s => [s.trim(), rule.settings?.foreground])
  }).filter(r => r[0] && !r[0].includes(' ') && r[1])
  for (const [token, scopes] of Object.entries(SCOPES)) {
    for (const scope of scopes) {
      let best, depth = 0
      for (const [selector, color] of rules) if ((scope === selector || scope.startsWith(selector + '.')) && selector.length >= depth) { best = color; depth = selector.length }
      const c = rgb(best, code)
      if (c) { set(token, c); break }
    }
  }
  return out
}

// --- Open VSX ---

const HOME = 'https://open-vsx.org/api/'
const FREE = new Set(['0BSD', 'Apache-2.0', 'BSD-2-Clause', 'BSD-3-Clause', 'CC0-1.0', 'ISC', 'MIT', 'MPL-2.0', 'Unlicense'])
async function get(url, most) {
  const answer = await fetch(url, { signal: AbortSignal.timeout(20000), credentials: 'omit', referrerPolicy: 'no-referrer' }).catch(() => { throw Error('Open VSX does not answer. Try again later.') })
  if (!answer.ok) throw Error('Open VSX does not answer. Try again later.')
  if (Number(answer.headers.get('content-length')) > most) throw Error('This package is too large.')
  const data = await answer.arrayBuffer()
  if (data.byteLength > most) throw Error('This package is too large.')
  return data
}
const json = async (url, most = 524288) => JSON.parse(new TextDecoder().decode(await get(url, most)))
const web = value => { try { const u = new URL(typeof value === 'string' ? value : value?.url); return u.protocol === 'https:' ? u.href : '' } catch { return '' } }

/** What Open VSX knows about "publisher.name". */
export async function details(id) {
  const cut = id.indexOf('.'), d = await json(HOME + encodeURIComponent(id.slice(0, cut)) + '/' + encodeURIComponent(id.slice(cut + 1)))
  return { id: `${d.namespace}.${d.name}`, name: d.displayName || d.name, owner: d.namespace, about: String(d.description ?? '').slice(0, 160), downloads: Number(d.downloadCount) || 0, version: d.version, license: d.license, link: web(d.repository) || web(d.homepage) || `https://open-vsx.org/extension/${d.namespace}/${d.name}`, file: d.files?.download, sum: d.files?.sha256 }
}
/** Free color themes for these words. */
export async function search(term, order) {
  const found = await json(`${HOME}-/search?${new URLSearchParams({ query: term, category: 'Themes', sortBy: order, sortOrder: 'desc', size: '14' })}`)
  const all = await Promise.allSettled((found.extensions ?? []).map(e => details(`${e.namespace}.${e.name}`)))
  return all.flatMap(r => r.status === 'fulfilled' && FREE.has(r.value.license) ? [r.value] : []).slice(0, 8)
}

// The files of a zip that are wanted. It has a list of its files at the end.
async function unzip(data) {
  const view = new DataView(data), bytes = new Uint8Array(data)
  let end = data.byteLength - 22
  while (end >= 0 && view.getUint32(end, true) !== 0x06054b50) end--
  if (end < 0) throw Error('The package cannot be read.')
  const files = new Map()
  let at = view.getUint32(end + 16, true)
  for (let n = Math.min(view.getUint16(end + 10, true), 5000); n > 0 && view.getUint32(at, true) === 0x02014b50; n--) {
    const name = view.getUint16(at + 28, true), more = view.getUint16(at + 30, true) + view.getUint16(at + 32, true)
    files.set(new TextDecoder().decode(bytes.subarray(at + 46, at + 46 + name)), { how: view.getUint16(at + 10, true), size: view.getUint32(at + 20, true), full: view.getUint32(at + 24, true), from: view.getUint32(at + 42, true) })
    at += 46 + name + more
  }
  return async path => {
    const f = files.get(path)
    if (!f) return null
    if (f.full > 1048576) throw Error('A file of the package is too large.')
    const from = f.from + 30 + view.getUint16(f.from + 26, true) + view.getUint16(f.from + 28, true), piece = bytes.slice(from, from + f.size)
    if (f.how === 0) return new TextDecoder().decode(piece)
    if (f.how !== 8) throw Error('The package cannot be read.')
    // It may say a wrong size, so what comes out is counted.
    const stream = new Blob([piece]).stream().pipeThrough(new DecompressionStream('deflate-raw')).getReader(), parts = []
    let have = 0
    for (;;) {
      const { done, value } = await stream.read()
      if (done) break
      have += value.length
      if (have > 1048576) { await stream.cancel(); throw Error('A file of the package is too large.') }
      parts.push(value)
    }
    return new Blob(parts).text()
  }
}
const inside = (path, base = 'extension/') => new URL(path.replaceAll('\\', '/'), 'https://x/' + base).pathname.slice(1).replaceAll('%20', ' ')

/** The themes of a package, at most twelve. Light and dark ones with the same name become one theme. */
export async function install(one) {
  if (!web(one.file).startsWith('https://open-vsx.org/')) throw Error('This package has no file.')
  const data = await get(one.file, 20 * 1048576)
  if (web(one.sum).startsWith('https://open-vsx.org/')) {
    const want = new TextDecoder().decode(await get(one.sum, 4096)).trim().split(/\s/)[0]
    const have = [...new Uint8Array(await crypto.subtle.digest('SHA-256', data))].map(b => b.toString(16).padStart(2, '0')).join('')
    if (want !== have) throw Error('The package is damaged. Nothing was installed.')
  }
  const read = await unzip(data)
  const about = loose(await read('extension/package.json') ?? '{}')
  const out = []
  for (const entry of (about.contributes?.themes ?? []).slice(0, 12)) {
    if (typeof entry?.path !== 'string') continue
    let path = inside(entry.path), value = loose(await read(path) ?? '{}')
    // A theme can stand on another file of the package.
    for (let deep = 0, next = value.include; typeof next === 'string' && deep < 8; deep++) {
      path = inside(next, path)
      const under = loose(await read(path) ?? '{}')
      value = { ...value, colors: { ...under.colors, ...value.colors }, tokenColors: [...(Array.isArray(under.tokenColors) ? under.tokenColors : []), ...(Array.isArray(value.tokenColors) ? value.tokenColors : [])] }
      next = under.include
    }
    let label = String(entry.label ?? value.name ?? one.name)
    if (/^%.*%$/.test(label)) label = one.name
    value.type = entry.uiTheme === 'vs' || entry.uiTheme === 'hc-light' ? 'light' : 'dark'
    try { out.push(Object.assign(fromCode(value, label), { source: one.id, version: one.version, link: one.link })) } catch { /* One without colors does not stop the others. */ }
  }
  if (!out.length) throw Error('This package has no theme that Noe can read.')
  const base = name => name.replace(/\b(light|dark)\b/gi, '').replace(/\s+/g, ' ').trim()
  for (const dark of out.filter(t => t.dark.page)) {
    const pair = out.filter(t => t.light.page && !t.dark.page && base(t.name) && base(t.name) === base(dark.name))
    if (pair.length !== 1 || out.filter(t => t.dark.page && base(t.name) === base(dark.name)).length !== 1) continue
    dark.light = pair[0].light
    dark.name = base(dark.name)
    out.splice(out.indexOf(pair[0]), 1)
  }
  return out
}
