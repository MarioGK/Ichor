// The look of the page. The brain says what holds, as marks on <html> and as styles, see `brain/look.blood`. This applies a
// change at once, in every window of the person, keeps what the brain cannot know (the mode of the device, the covered words) and has the editor of themes.
//
// A control with `data-look="look.wrap"` sends its value by itself.
{
const root = document.documentElement
const byId = id => document.getElementById(id)
const darkly = matchMedia('(prefers-color-scheme: dark)')
const say = text => {
  const note = document.createElement('div')
  note.className = 'toast'
  note.textContent = text
  byId('toasts')?.append(note)
}
// While the page goes away, a request has to outlive it.
let open = 0, leaving = false
const post = async (what, fields = {}) => {
  const body = new URLSearchParams(fields)
  open++
  try { return await fetch('/settings/look/' + what, { method: 'POST', body, keepalive: leaving }) } finally { open-- }
}
async function ask(what, fields) {
  const answer = await post(what, fields)
  if (!answer.ok) throw Error(answer.statusText)
  if (!(answer.headers.get('content-type') ?? '').includes('json')) {
    byId('toasts')?.insertAdjacentHTML('beforeend', await answer.text())
    return null
  }
  return answer.json()
}

// --- What holds ---

const isDark = () => { const mode = root.dataset.mode ?? 'dark'; return mode === 'system' ? darkly.matches : mode === 'dark' }
// Styles and frames can ask for the mode that is really shown, and the frame of the window takes the color of the page.
function shown() {
  root.dataset.shown = isDark() ? 'dark' : 'light'
  if (document.body) document.querySelector('meta[name="theme-color"]')?.setAttribute('content', getComputedStyle(document.body).backgroundColor)
}
darkly.addEventListener('change', shown)

const setText = (el, text) => { if (el && el.textContent !== text) el.textContent = text }
function apply(look) {
  if (!look) return
  for (const name of (root.dataset.marks ?? '').split(' ')) if (name) root.removeAttribute(name)
  for (const mark of look.marks) root.setAttribute(mark.name, mark.value)
  root.dataset.marks = look.marks.map(m => m.name).join(' ')
  setText(byId('look-style'), look.style)
  setText(byId('theme-style'), look.theme)
  shown()
  cover()
  // Every text on the page is in the other language.
  if (look.language !== root.lang) location.reload()
  dispatchEvent(new CustomEvent('noe-look'))
}
const refresh = () => ask('now').then(apply).catch(console.warn)
if (/Mac/.test(navigator.platform)) root.dataset.mac = ''
shown()

// Another window or an agent changed something.
const markOf = () => byId('look-mark')?.dataset.changed
let known = markOf()
new MutationObserver(() => {
  const now = markOf()
  if (now === undefined || now === known) return
  known = now
  // The editor shows a theme that is not saved.
  if (!byId('theme-editor')) refresh()
}).observe(document.body ?? root, { subtree: true, childList: true, attributeFilter: ['data-changed'] })

// --- The controls ---

const rowOf = el => el.closest('.look-row')
const valueOf = el => el.type === 'checkbox' ? (el.checked ? 'on' : 'off') : el.value
function tell(el) {
  const row = rowOf(el)
  if (row) row.dataset.changed = (valueOf(el) === 'off' ? '' : valueOf(el)) === el.dataset.usual ? 'no' : 'yes'
  const out = row?.querySelector('output')
  if (out) out.textContent = el.value + (out.dataset.unit ?? '')
}
async function choose(name, value, usual) {
  const to = document.querySelector(`[data-look="${CSS.escape(name)}"]`)?.dataset.lookTo ?? 'set'
  try { apply(await ask(to, usual ? { name, usual: 'yes' } : { name, value })) }
  catch { say('This could not be saved. Try again in a moment.') }
}
// The name of this browser. It says nothing about the person and only leads to choices of the look.
function nameBrowser() {
  if (/noe_device=/.test(document.cookie)) return
  const name = [...crypto.getRandomValues(new Uint8Array(12))].map(b => b.toString(16).padStart(2, '0')).join('')
  document.cookie = `noe_device=${name}; path=/; max-age=34560000; samesite=lax${location.protocol === 'https:' ? '; secure' : ''}`
}
// A choice that holds only in this browser.
async function here(name, value) {
  nameBrowser()
  await ask('own', { value: 'on' })
  apply(await ask('set', { name, value }))
}
// Arrow keys in a list and steps on a slider do not try everything between: the choice waits a moment for the next one. When
// the page goes away before, it is sent at once.
const waits = new Map()
let arrowAt = 0
addEventListener('keydown', e => { arrowAt = /^(Arrow|Page|Home|End)/.test(e.key) ? performance.now() : 0 }, true)
function soon(el, time) {
  const name = el.dataset.look, value = valueOf(el)
  clearTimeout(waits.get(name)?.timer)
  const go = () => { waits.delete(name); return choose(name, value) }
  waits.set(name, { go, timer: setTimeout(go, time) })
}
addEventListener('pageshow', () => { leaving = false })
addEventListener('pagehide', () => { leaving = true; for (const { go, timer } of [...waits.values()]) { clearTimeout(timer); go() } })
addEventListener('input', e => {
  if (!e.target.matches?.('input:is([type=range], [type=text])[data-look]')) return
  tell(e.target)
  soon(e.target, e.target.type === 'text' ? 350 : 120)
})
addEventListener('change', async e => {
  const el = e.target
  if (el.matches?.('[data-look]')) {
    tell(el)
    soon(el, el.tagName === 'SELECT' && performance.now() - arrowAt < 250 ? 250 : 0)
  } else if (el.matches?.('[data-look-own]')) {
    if (el.checked) nameBrowser()
    apply(await ask('own', { value: valueOf(el) }))
    noe.visit(location.href)
  }
})
addEventListener('click', e => {
  const back = e.target.closest?.('[data-look-usual]')
  if (!back) return
  const el = rowOf(back).querySelector('[data-look]')
  if (el.type === 'checkbox') el.checked = el.dataset.usual === 'on'
  else el.value = el.dataset.usual
  tell(el)
  choose(el.dataset.look, '', true)
  el.focus()
})

// Dark, light, the mode of the device, and dark again.
function nextMode() {
  const order = ['dark', 'light', 'system'], now = root.dataset.mode ?? 'dark'
  const next = order[(order.indexOf(now) + 1) % 3]
  const field = document.querySelector('[data-look="look.mode"]')
  if (field) { field.value = next; tell(field) }
  return choose('look.mode', next)
}
const useTheme = (id, mode = '') => ask(`theme/${id}/use?from=palette&mode=${mode}`).then(look => {
  apply(look)
  // Drawing the page again would shut the palette, so the cards wait for that.
  if (byId('palette')?.matches(':popover-open')) fresh = true
  else if (location.pathname === '/settings/look') noe.visit(location.href)
})
document.addEventListener('click', e => {
  const circle = e.target.closest?.('[data-theme-use]')
  if (circle) useTheme(...circle.dataset.themeUse.split('/'))
})
// What `brain/commands.blood` calls.
Object.assign(noe.commands ??= {}, {
  themes: () => noe.palette('', 'themes'),
  theme: id => useTheme(id),
  appearance: () => nextMode(),
  private: () => choose('look.private', root.dataset.private === 'on' ? 'off' : 'on'),
  // The theme that holds, or a new one when it is one of Noe, which nobody can change.
  themeEditor: async () => editor() ? closeEditor() : edit((await ask('mine'))?.id ?? ''),
})

// --- Covered words ---

// Email addresses, IP addresses, keys, passwords and money. They stay in the page, so copying and sending is as before.
const PRIVATE = new RegExp([
  /[\w.+%-]{1,64}@[\w.-]+\.[a-z]{2,}/,
  /\b(?:\d{1,3}\.){3}\d{1,3}\b/,
  /\b(?:[\da-f]{1,4}:){3,7}[\da-f]{1,4}\b|(?:[\da-f]{1,4}:)+:[\da-f]{0,4}/,
  /\b(?:sk[-_]|gh[pousr]_|github_pat_|glpat-|xox[baprs]-|AIza|AKIA|npm_|hf_)[\w-]{8,}/,
  /\b(?:bearer\s+|[\w-]{0,64}(?:api[_-]?key|token|password|secret)\b["']?\s*[:=]\s*["']?)[\w.+/%=~-]{6,}/,
  /(?:US\$|R\$|[$€£¥])\s?\d[\d.,]*|\b\d[\d.,]*\s?(?:[$€£¥]|USD\b|EUR\b)/,
].map(r => r.source).join('|'), 'gi')
const covers = globalThis.Highlight && new Highlight()
if (covers) { covers.priority = 1000; CSS.highlights.set('private', covers) }
const coveredIn = new Map()
const waiting = new Set()
const blockOf = node => (node.nodeType === 1 ? node : node.parentElement)?.closest('p, li, td, th, h1, h2, h3, h4, pre, .dl, .vt-line, div, a, button, label, summary, span')
function uncover(block) {
  for (const range of coveredIn.get(block) ?? []) covers?.delete(range)
  coveredIn.delete(block)
}
function coverBlock(block) {
  uncover(block)
  if (!block.isConnected || block.closest('script, style')) return
  // One secret can be in several pieces, for example in colored code.
  let text = ''
  const parts = [], walk = document.createTreeWalker(block, NodeFilter.SHOW_TEXT)
  while (walk.nextNode()) { parts.push([walk.currentNode, text.length]); text += walk.currentNode.data }
  if (text.length > 200000) return
  const ranges = []
  for (const found of text.matchAll(PRIVATE)) {
    const to = found.index + found[0].length
    for (const [node, at] of parts) {
      if (at >= to || at + node.length <= found.index) continue
      const range = new StaticRange({ startContainer: node, startOffset: Math.max(0, found.index - at), endContainer: node, endOffset: Math.min(node.length, to - at) })
      covers?.add(range)
      ranges.push(range)
    }
  }
  if (ranges.length) coveredIn.set(block, ranges)
}
const coverField = el => el.toggleAttribute('data-covered', root.dataset.private === 'on' && el.value.search(PRIVATE) >= 0)
function coverIn(node) {
  if (node.nodeType === 3) { const block = blockOf(node); if (block) waiting.add(block) }
  if (node.nodeType !== 1) return
  const walk = document.createTreeWalker(node, NodeFilter.SHOW_TEXT)
  while (walk.nextNode()) { const block = blockOf(walk.currentNode); if (block && walk.currentNode.data.trim()) waiting.add(block) }
  for (const field of [node, ...node.querySelectorAll('input, textarea')]) if (field.matches('input, textarea')) coverField(field)
}
const flush = () => { for (const block of waiting) coverBlock(block); waiting.clear() }
const watch = new MutationObserver(list => {
  for (const change of list) {
    if (change.type === 'characterData') coverIn(change.target)
    for (const node of change.addedNodes) coverIn(node)
    for (const node of change.removedNodes) for (const block of [...coveredIn.keys()]) if (!block.isConnected) uncover(block)
  }
  flush()
})
let covering = false
function cover() {
  const on = root.dataset.private === 'on'
  if (on === covering || !document.body) return
  covering = on
  if (on) {
    coverIn(document.body)
    flush()
    watch.observe(document.body, { subtree: true, childList: true, characterData: true })
  } else {
    watch.disconnect()
    for (const block of [...coveredIn.keys()]) uncover(block)
    for (const field of document.querySelectorAll('[data-covered]')) field.removeAttribute('data-covered')
  }
}
addEventListener('input', e => { if (covering && e.target.matches?.('input, textarea')) coverField(e.target) }, true)
cover()

// --- The editor of themes ---

const editor = () => byId('theme-editor')
let modeBefore, askedAt = 0, shownTurn = 0
function fileOf(form) {
  const side = mode => {
    const out = { page: '', accent: '', colors: [] }
    for (const field of form.querySelectorAll(`[name^="${mode}."]`)) {
      const name = field.name.slice(mode.length + 1), value = field.value.trim()
      if (name === 'page' || name === 'accent') out[name] = value
      else if (value) out.colors.push({ name, value })
    }
    return out
  }
  return { noe_theme: 1, name: form.elements.name.value, light: side('light'), dark: side('dark'), css: form.elements.css.value, source: '', version: '', link: '' }
}
async function preview() {
  const form = editor(), mine = ++shownTurn
  if (!form) return
  const look = await ask('preview', { theme: JSON.stringify(fileOf(form)), id: form.dataset.id, mode: form.dataset.side })
  if (mine !== shownTurn || !editor()) return
  byId('theme-wrong').textContent = look?.error ?? ''
  if (!look || look.error) return
  setText(byId('look-style'), look.style)
  setText(byId('theme-style'), look.theme)
  // A field without an own color shows the one that follows from the two.
  const now = getComputedStyle(root)
  for (const field of form.querySelectorAll('.color-field')) {
    const pick = field.querySelector('[type=color]'), text = field.querySelector('[type=text]')
    if (!field.closest(`[data-mode-side="${form.dataset.side}"]`)) continue
    const name = field.dataset.color === 'page' ? 'bg' : field.dataset.color
    const color = hexOf(`var(--${name})`)
    if (!text.value) { pick.value = color; text.placeholder = color }
  }
}
// Any color as the browser draws it, as #rrggbb.
const canvas = document.createElement('canvas').getContext('2d', { willReadFrequently: true })
function drawn(css) {
  canvas.clearRect(0, 0, 1, 1)
  canvas.fillStyle = css
  canvas.fillRect(0, 0, 1, 1)
  return [...canvas.getImageData(0, 0, 1, 1).data]
}
function hexOf(css) {
  const probe = document.createElement('i')
  probe.style.color = css
  probe.hidden = true
  document.body.append(probe)
  const color = getComputedStyle(probe).color
  probe.remove()
  return '#' + drawn(color).slice(0, 3).map(v => v.toString(16).padStart(2, '0')).join('')
}
function showSide(mode) {
  const form = editor()
  form.dataset.side = mode
  for (const tab of form.querySelectorAll('[data-mode-tab]')) tab.setAttribute('aria-selected', tab.dataset.modeTab === mode)
  for (const side of form.querySelectorAll('[data-mode-side]')) side.hidden = side.dataset.modeSide !== mode
  root.dataset.mode = mode
  shown()
  preview()
}
function closeEditor() {
  inspecting?.abort()
  editor()?.remove()
  if (modeBefore) root.dataset.mode = modeBefore
  else delete root.dataset.mode
  modeBefore = undefined
  refresh()
}
async function edit(id) {
  for (const open of document.querySelectorAll(':popover-open')) open.hidePopover()
  if (editor()) closeEditor()
  const answer = await post('editor', { id })
  if (!answer.ok) return say('This theme is gone.')
  document.querySelector('.app').insertAdjacentHTML('beforeend', await answer.text())
  modeBefore = root.dataset.mode ?? ''
  showSide(isDark() ? 'dark' : 'light')
  editor().elements.name.focus()
}
document.addEventListener('input', e => {
  const form = e.target.closest?.('#theme-editor')
  if (!form) return
  if (e.target.matches('[data-pick]')) form.elements[e.target.dataset.pick].value = e.target.value
  else if (/^#[\da-f]{6}$/i.test(e.target.value)) { const pick = e.target.closest('.color-field')?.querySelector('[data-pick]'); if (pick) pick.value = e.target.value }
  if (e.target.matches('[data-filter]')) {
    const term = e.target.value.trim().toLowerCase()
    for (const group of e.target.closest('details').querySelectorAll('.theme-group')) {
      for (const field of group.querySelectorAll('.color-field')) field.hidden = !(group.firstElementChild.textContent + ' ' + field.textContent + ' ' + field.dataset.color).toLowerCase().includes(term)
      group.hidden = !group.querySelector('.color-field:not([hidden])')
    }
    return
  }
  clearTimeout(askedAt)
  askedAt = setTimeout(() => preview().catch(console.warn), 80)
})
document.addEventListener('click', async e => {
  const form = e.target.closest?.('#theme-editor')
  if (!form) return
  const tab = e.target.closest('[data-mode-tab]')
  if (tab) return showSide(tab.dataset.modeTab)
  switch (e.target.closest('[data-editor]')?.dataset.editor) {
    case 'close': return closeEditor()
    case 'small': return form.classList.toggle('small')
    case 'inspect': return inspect()
    case 'no-picture':
      apply(await ask('picture/' + form.dataset.id, { data: '' }))
      return preview()
  }
})
document.addEventListener('submit', async e => {
  if (e.target.id === 'theme-search') { e.preventDefault(); e.stopPropagation(); return find() }
  if (e.target.id !== 'theme-editor') return
  e.preventDefault()
  e.stopPropagation()
  const form = e.target
  const done = await ask('import', { theme: JSON.stringify(fileOf(form)), how: 'both', id: form.dataset.id }).catch(() => ({ error: 'This could not be saved. Try again in a moment.' }))
  if (done?.error) return void (byId('theme-wrong').textContent = done.error)
  await (await post(`theme/${done.id}/use`)).text()
  closeEditor()
  if (location.pathname === '/settings/look') noe.visit(location.href)
}, true)
// Tab writes spaces in the own rules, and Shift+Tab takes them away. Escape gives Tab back to the page.
document.addEventListener('keydown', e => {
  if (e.key !== 'Tab' || !e.target.matches?.('#theme-editor textarea') || e.ctrlKey || e.altKey) return
  e.preventDefault()
  const area = e.target, text = area.value
  const from = text.lastIndexOf('\n', area.selectionStart - 1) + 1
  if (!e.shiftKey) area.setRangeText('  ', area.selectionStart, area.selectionEnd, 'end')
  else if (text.startsWith('  ', from)) area.setRangeText('', from, from + 2, 'end')
  area.dispatchEvent(new Event('input', { bubbles: true }))
})
// A picture up to 16 MB. The browser makes it as small as a screen needs before it travels.
document.addEventListener('change', async e => {
  if (!e.target.matches?.('[data-picture]') || !e.target.files[0]) return
  const file = e.target.files[0], wrong = byId('theme-wrong')
  if (!/^image\/(jpeg|png|webp)$/.test(file.type)) return void (wrong.textContent = 'Choose a JPEG, PNG or WebP picture.')
  if (file.size > 16 * 1024 * 1024) return void (wrong.textContent = 'The picture is larger than 16 MB.')
  try {
    const image = await createImageBitmap(file), part = Math.min(1, 2560 / Math.max(image.width, image.height))
    const paper = new OffscreenCanvas(Math.max(1, Math.round(image.width * part)), Math.max(1, Math.round(image.height * part)))
    paper.getContext('2d').drawImage(image, 0, 0, paper.width, paper.height)
    const small = await paper.convertToBlob({ type: 'image/webp', quality: .85 })
    const bytes = new Uint8Array(await small.arrayBuffer())
    let text = ''
    for (let i = 0; i < bytes.length; i += 32768) text += String.fromCharCode(...bytes.subarray(i, i + 32768))
    if (await ask('picture/' + editor().dataset.id, { mime: small.type, data: btoa(text) })) { wrong.textContent = ''; preview() }
  } catch { wrong.textContent = 'This picture cannot be read.' }
})

// Points at something on the page and finds the colors that paint it.
let inspecting
function inspect() {
  if (inspecting) return inspecting.abort()
  inspecting = new AbortController()
  const { signal } = inspecting
  const frame = document.createElement('i')
  frame.className = 'inspect-frame'
  document.body.append(frame)
  root.dataset.inspecting = ''
  signal.addEventListener('abort', () => { frame.remove(); delete root.dataset.inspecting; inspecting = null })
  const over = e => e.target.closest?.('#theme-editor') ? null : e.target
  addEventListener('pointermove', e => {
    const box = over(e)?.getBoundingClientRect()
    frame.hidden = !box
    if (box) Object.assign(frame.style, { left: box.left + 'px', top: box.top + 'px', width: box.width + 'px', height: box.height + 'px' })
  }, { signal })
  for (const name of ['pointerdown', 'mousedown', 'pointerup', 'mouseup']) addEventListener(name, e => { if (over(e)) { e.preventDefault(); e.stopPropagation() } }, { signal, capture: true })
  addEventListener('keydown', e => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); inspecting.abort() } }, { signal, capture: true })
  addEventListener('click', e => {
    const at = over(e)
    if (!at) return
    e.preventDefault()
    e.stopPropagation()
    inspecting.abort()
    jump(at)
  }, { signal, capture: true })
}
function jump(el) {
  const form = editor(), style = getComputedStyle(el)
  const wanted = []
  // The background is the one of the first element behind it that has one.
  for (let e = el; e; e = e.parentElement) {
    const back = drawn(getComputedStyle(e).backgroundColor)
    if (back[3]) { wanted.push(back.join()); break }
  }
  if ([...el.childNodes].some(n => n.nodeType === 3 && n.data.trim()) || el.closest('svg')) wanted.push(drawn(style.color).join())
  if (parseFloat(style.borderTopWidth)) wanted.push(drawn(style.borderTopColor).join())
  const side = form.querySelector(`[data-mode-side="${form.dataset.side}"]`)
  side.querySelector('details').open = true
  form.classList.remove('small')
  let first
  for (const field of side.querySelectorAll('.color-field')) {
    const name = field.dataset.color === 'page' ? 'bg' : field.dataset.color
    const probe = drawn(hexOf(`var(--${name})`)).join()
    const on = wanted.includes(probe)
    field.classList.toggle('found', on)
    if (on) { field.hidden = false; field.closest('.theme-group')?.removeAttribute('hidden'); first ??= field }
  }
  if (!first) return void (byId('theme-wrong').textContent = 'This is a mix of colors. Try what is around it.')
  byId('theme-wrong').textContent = ''
  first.scrollIntoView({ block: 'center' })
  first.querySelector('[type=text]').focus({ preventScroll: true })
}

// --- Import and Open VSX ---

const version = new URL(document.currentScript.src).searchParams.get('v')
const reader = () => import('/web/look_import.js?v=' + version)
function result(box, name, state, ...controls) {
  const row = document.createElement('div')
  row.className = 'line theme-result'
  const words = document.createElement('span')
  words.className = 'grow'
  const title = document.createElement('b')
  title.textContent = name
  title.translate = false
  const text = document.createElement('small')
  text.textContent = state
  words.append(title, text)
  row.append(words, ...controls)
  box.append(row)
  return { row, text }
}
function control(name, label, act) {
  const button = document.createElement('button')
  Object.assign(button, { type: 'button', className: 'btn', textContent: label, onclick: act })
  button.dataset.c = name
  return button
}
async function keep(box, theme, how = '') {
  const done = await ask('import', { theme: JSON.stringify(theme), how }).catch(() => ({ error: 'This could not be saved. Try again in a moment.' }))
  if (done.taken) {
    const again = how => async () => { asked.row.remove(); await keep(box, theme, how) }
    const asked = result(box, theme.name, 'There is a theme with this name.', control('theme-import.update', 'Update existing', again('update')), control('theme-import.both', 'Keep both', again('both')))
  } else if (done.error) result(box, theme.name, done.error)
  else {
    result(box, theme.name, 'Imported')
    fresh = true
  }
  return done
}
let fresh = false
// Nothing to import or to look for yet: the buttons wait.
function ready() {
  const add = document.querySelector('[data-c="theme-import.add"]'), go = document.querySelector('[data-c="theme-find.go"]')
  if (add) add.disabled = !byId('theme-files').files.length && !byId('theme-text').value.trim()
  if (go) go.disabled = !byId('theme-term').value.trim()
}
for (const name of ['input', 'change', 'toggle']) document.addEventListener(name, e => { if (e.target.closest?.('#theme-import, #theme-find')) ready() }, true)
// The cards are drawn again when the dialog closes, so that it stays open with what it says.
document.addEventListener('toggle', e => {
  if (e.newState !== 'closed' || !/^(theme-(import|find)|palette)$/.test(e.target.id) || !fresh) return
  fresh = false
  if (location.pathname === '/settings/look') noe.visit(location.href)
}, true)
async function readThemes(files) {
  const box = byId('theme-results'), { themesFrom } = await reader()
  box.replaceChildren()
  const texts = []
  for (const file of files ?? byId('theme-files').files) texts.push([file.name, file.size > 1048576 ? null : await file.text()])
  const pasted = byId('theme-text').value.trim()
  if (pasted && !files) texts.push(['', pasted])
  if (!texts.length) result(box, '', 'Choose a file or paste a theme first.')
  for (const [name, text] of texts) {
    try {
      if (text === null) throw Error('The file is larger than 1 MB.')
      await keep(box, themesFrom(text, name))
    } catch (error) { result(box, name || 'Text', error.message) }
  }
}
for (const name of ['dragover', 'drop']) document.addEventListener(name, e => {
  if (!e.target.closest?.('#theme-import') || !e.dataTransfer?.types.includes('Files')) return
  e.preventDefault()
  e.stopPropagation()
  if (name === 'drop') readThemes([...e.dataTransfer.files])
}, true)
async function find() {
  const box = byId('theme-found'), term = byId('theme-term').value.trim()
  if (!term) return
  box.textContent = 'Searching…'
  try {
    const { search, install } = await reader()
    const list = await search(term, byId('theme-order').value)
    box.replaceChildren()
    if (!list.length) box.textContent = 'Nothing found.'
    for (const one of list) {
      const link = document.createElement('a')
      Object.assign(link, { className: 'btn ghost', href: one.link, target: '_blank', rel: 'noreferrer', textContent: 'Source' })
      link.dataset.c = 'theme-find.source'
      const add = control('theme-find.add', 'Install', async () => {
        add.disabled = true
        shown.text.textContent = 'Installing…'
        try {
          const all = await install(one)
          const into = document.createElement('div')
          into.className = 'stack'
          shown.row.after(into)
          let last
          for (const theme of all) last = await keep(into, theme)
          shown.text.textContent = 'Installed'
        } catch (error) { shown.text.textContent = error.message }
        add.disabled = false
      })
      const look = control('theme-find.preview', 'Preview', async () => {
        look.disabled = true
        try {
          const [theme] = await install(one)
          const seen = await ask('preview', { theme: JSON.stringify(theme), id: '', mode: theme.dark.page ? 'dark' : 'light' })
          if (seen?.error) throw Error(seen.error)
          const before = root.dataset.mode
          root.dataset.mode = theme.dark.page ? 'dark' : 'light'
          setText(byId('look-style'), seen.style)
          setText(byId('theme-style'), seen.theme)
          byId('theme-find').addEventListener('toggle', () => { if (before) root.dataset.mode = before; else delete root.dataset.mode; refresh() }, { once: true })
        } catch (error) { shown.text.textContent = error.message }
        look.disabled = false
      })
      const shown = result(box, one.name, `${one.owner} · ${one.downloads.toLocaleString(root.lang)} · ${one.about}`, look, add, link)
      // The words about it are its author's.
      shown.text.translate = false
    }
  } catch (error) { box.textContent = error.message }
}
async function update(source, version) {
  for (const open of document.querySelectorAll(':popover-open')) open.hidePopover()
  try {
    const { details, install } = await reader()
    const one = await details(source)
    if (one.version === version) return say('This is the newest version.')
    if (!confirm('Install the newer version? It replaces what you changed in this theme.')) return
    for (const theme of await install(one)) await ask('import', { theme: JSON.stringify(theme), how: 'update' })
    noe.visit(location.href)
  } catch (error) { say(error.message) }
}
noe.theme = { edit, read: () => readThemes(), update }
noe.look = { apply, refresh, choose, ask, here, busy: () => waits.size + open > 0 }
}
