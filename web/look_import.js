// Reads themes of Ichor, T3 Code and VS Code, and finds and unpacks the ones of Open VSX. `look.js` loads it when somebody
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
const theme = name => ({ ichor_theme: 1, name: String(name || 'Theme').trim().slice(0, 48), light: side(), dark: side(), css: '' })

/** One theme from the text of a file. The name of the file helps when the theme has none. */
export function themesFrom(text, file = '') {
  const value = loose(text)
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('This is not a theme.')
  if (value.ichor_theme) return { ...theme(value.name), light: { ...side(), ...value.light }, dark: { ...side(), ...value.dark }, css: String(value.css ?? '') }
  if (value.version === 1 || (value.appearance && (value.canvas || value.colors))) return fromT3(value)
  if (value.tokenColors || Object.keys(value.colors ?? {}).some(k => k.includes('.'))) return fromCode(value, value.displayName || value.name || file.replace(/(-color-theme)?\.jsonc?$/i, ''))
  throw Error('This file has no colors that Ichor knows.')
}

// The roles of T3 Code by the names of Ichor.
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
