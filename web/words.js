// Texts that a script writes into the page, in the language of the person. The brain has already translated everything
// that it sends, see `brain/words.blood`; this does the same, with the same table, for what comes from scripts.
{
const root = document.documentElement
const OWN = 'script, style, pre, code, textarea, svg, kbd, noe-editor, .md, [translate=no], [data-ignore], iframe, [data-c="project.open"], [data-c="files.open"], [data-c="workspace.open"], [data-c="palette.thread"], [data-c="palette.room"], [data-c="palette.project"], [data-c="palette.bot"], [data-c="palette.mission"], [data-c="browser.app"]'
const NUMBER = /\d(?:[\d]|[.,](?=\d))*/g
let table = null
const asked = root.lang
const plural = { ru: n => n % 10 === 1 && n % 100 !== 11 ? 0 : n % 10 >= 2 && n % 10 <= 4 && (n % 100 < 12 || n % 100 > 14) ? 1 : 2, pl: n => n === 1 ? 0 : n % 10 >= 2 && n % 10 <= 4 && (n % 100 < 12 || n % 100 > 14) ? 1 : 2 }
function find(text) {
  const clean = text.trim()
  if (!table || clean.length < 2) return
  const keys = clean.match(/^(.*) (\([^()]*[+⌘][^()]*\))$/s)
  if (keys) { const to = find(keys[1]); return to && `${to} ${keys[2]}` }
  if (Object.hasOwn(table, clean)) return table[clean]
  const numbers = clean.match(NUMBER)
  if (!numbers) return
  const key = clean.replace(NUMBER, '#')
  if (!Object.hasOwn(table, key)) return
  let next = 0, last = 0
  return table[key].replace(/#([1-9])?|\{([^}]*)\}/g, (_, at, forms) => {
    if (forms !== undefined) {
      const all = forms.split('|'), form = plural[asked]?.(last) ?? (last === 1 ? 0 : 2)
      return all.length === 2 ? all[form ? 1 : 0] : all[form] ?? all.at(-1)
    }
    const number = numbers[at ? at - 1 : next++] ?? ''
    last = Number(number.replaceAll(',', ''))
    return number
  })
}
function text(node) {
  const to = !node.parentElement?.closest(OWN) && find(node.data)
  if (to && to !== node.data.trim()) node.data = node.data.replace(node.data.trim(), () => to)
}
function labels(el) {
  if (el.closest('[translate=no], .md')) return
  for (const name of ['title', 'aria-label', 'placeholder']) { const to = el.hasAttribute(name) && find(el.getAttribute(name)); if (to) el.setAttribute(name, to) }
}
function all(node) {
  if (node.nodeType === 3) return text(node)
  if (node.nodeType !== 1) return
  labels(node)
  const walk = document.createTreeWalker(node, NodeFilter.SHOW_TEXT)
  while (walk.nextNode()) text(walk.currentNode)
  for (const el of node.querySelectorAll('[title], [aria-label], [placeholder]')) labels(el)
}
/** A text of Noe in the language of the person, for a script that needs it as a string. */
noe.t = words => find(words) ?? words
if (asked !== 'en') {
  const ask = window.confirm.bind(window)
  window.confirm = words => ask(noe.t(words))
  fetch(`/settings/look/words?of=${asked}&v=${document.body.dataset.files}`).then(r => r.ok ? r.json() : null).then(words => {
    table = words
    if (!words) return
    all(document.body)
    new MutationObserver(list => {
      for (const change of list) {
        if (change.type === 'characterData') text(change.target)
        else for (const node of change.addedNodes) all(node)
      }
    }).observe(document.body, { subtree: true, childList: true, characterData: true })
  }).catch(console.warn)
}
}
