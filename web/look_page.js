// What the look needs in the page besides colors: times in the zone of the browser, the width of the
// right panel, and lists that somebody arranges.
{
const root = document.documentElement
const byId = id => document.getElementById(id)

// --- Times ---

// The brain writes the moment, and only the browser knows the zone. `data-form="short"` is for rows.
// Without a choice, English has 24 hours like the rest of Noe, and 12 in the regions that use them. See `Voice.clock_time`.
const clock = () => ({ '12': { hour12: true }, '24': { hourCycle: 'h23' } })[root.dataset.clock]
  ?? (root.lang === 'en' && !['US', 'CA', 'AU', 'IN'].includes(root.dataset.region) ? { hourCycle: 'h23' } : {})
const place = () => root.dataset.region ? `${root.lang.split('-')[0]}-${root.dataset.region}` : root.lang
function write(el) {
  const at = new Date(Number(el.dataset.at)), now = new Date(), same = at.toDateString() === now.toDateString()
  const hours = { hour: '2-digit', minute: '2-digit', ...clock() }
  let text
  try {
    if (el.dataset.form === 'short') text = same ? at.toLocaleTimeString(place(), hours) : at.toLocaleDateString(place(), { day: 'numeric', month: 'short' })
    else text = same ? at.toLocaleTimeString(place(), hours) : at.toLocaleString(place(), { day: 'numeric', month: 'short', ...(at.getFullYear() === now.getFullYear() ? {} : { year: 'numeric' }), ...hours })
  } catch { text = at.toLocaleTimeString() }
  if (el.textContent !== text) el.textContent = text
  const whole = at.toISOString()
  if (el.dateTime !== whole) { el.dateTime = whole; el.title = at.toLocaleString(place(), { dateStyle: 'full', timeStyle: 'short', ...clock() }) }
}

// --- Everything that comes into the page ---

function tidy(node) {
  if (node.nodeType !== 1) node = node.parentElement
  if (!node) return
  for (const el of [node, ...node.querySelectorAll('time[data-at]')]) if (el.matches('time[data-at]')) write(el)
}
const all = () => tidy(document.body)
all()
new MutationObserver(list => {
  for (const change of list) {
    if (change.type === 'attributes' || !change.addedNodes.length) { if (change.target.matches?.('time[data-at]')) tidy(change.target); continue }
    for (const node of change.addedNodes) tidy(node)
    if (change.target.matches?.('time[data-at]')) tidy(change.target)
  }
}).observe(document.body, { subtree: true, childList: true, attributeFilter: ['data-at'] })
addEventListener('noe-look', () => all())

// --- The right panel ---

const app = () => document.querySelector('.app')
let before = app()?.classList.contains('wide')

// Panels change at once. Who chose a time sees them slide, unless the device or the person wants less motion.
function slide() {
  const time = parseFloat(getComputedStyle(root).getPropertyValue('--panel-ms')) || 0
  if (!time || root.dataset.motion === 'less' || matchMedia('(prefers-reduced-motion: reduce)').matches || innerWidth <= 1100) return
  const columns = getComputedStyle(app()).gridTemplateColumns.split(' ').map(parseFloat)
  const wide = app().classList.contains('wide'), right = wide ? columns.pop() : slide.last, main = columns.pop() + (wide ? right : 0)
  // The menu is the first column, unless it is hidden.
  const as = panel => [...columns, main - panel, panel].map(v => v + 'px')
  const open = as(right), shut = as(0)
  app().animate([{ gridTemplateColumns: (wide ? shut : open).join(' ') }, { gridTemplateColumns: (wide ? open : shut).join(' ') }], { duration: time, easing: 'ease-out' })
}
slide.last = 400
function panelNow() {
  const wide = app().classList.contains('wide')
  if (wide !== before) slide()
  before = wide
  if (wide) slide.last = byId('panel').offsetWidth || slide.last
}
addEventListener('noe-page', panelNow)
if (before) slide.last = byId('panel').offsetWidth || 400

// --- Lists that somebody arranges ---

const post = (name, value) => noe.look.ask('set', { name, value }).then(noe.look.apply)
function save(box) {
  const name = box.dataset.arrange
  if (box.classList.contains('lines')) {
    const lines = [...box.querySelectorAll('ul')].slice(0, 3).map(ul => [...ul.children].map(li => li.dataset.name).join(','))
    return post(name, lines.join('|'))
  }
  const items = [...box.querySelectorAll('li')]
  const off = items.filter(li => !li.querySelector('input').checked).map(li => li.dataset.name)
  // Nothing hidden is a choice too, where some are hidden usually.
  post(name + '.off', off.join(',') || 'none').then(() => post(name + '.order', items.map(li => li.dataset.name).join(',')))
}
document.addEventListener('change', e => { const box = e.target.closest?.('[data-arrange]'); if (box) save(box) })
document.addEventListener('click', e => {
  const button = e.target.closest?.('[data-arrange] li [data-move]')
  if (!button) return
  const li = button.closest('li')
  // The arrows of other lists are not for this one.
  if (!li?.closest('[data-arrange]')) return
  const up = button.dataset.move === 'up', lists = [...li.closest('[data-arrange]').querySelectorAll('ul')], at = lists.indexOf(li.parentElement)
  const beside = up ? li.previousElementSibling : li.nextElementSibling
  if (beside) beside[up ? 'before' : 'after'](li)
  else if (up && at > 0) lists[at - 1].append(li)
  else if (!up && at < lists.length - 1) lists[at + 1].prepend(li)
  else return
  button.focus()
  save(li.closest('[data-arrange]'))
})
// A mouse takes a piece along at once. A finger rests on it for a moment first, because it can also want to scroll.
let held
document.addEventListener('pointerdown', e => {
  const li = e.target.closest?.('[data-arrange] li')
  if (!li || e.button || e.target.closest('button, input')) return
  held = { li, id: e.pointerId, y: e.clientY, on: false }
  if (e.pointerType === 'mouse') e.preventDefault()
  else held.timer = setTimeout(take, 350)
})
function take() {
  held.on = true
  held.li.dataset.dragged = ''
}
function letGo(e) {
  if (!held || e.pointerId !== held.id) return
  clearTimeout(held.timer)
  delete held.li.dataset.dragged
  if (held.on && e.type === 'pointerup') save(held.li.closest('[data-arrange]'))
  held = null
}
document.addEventListener('pointermove', e => {
  if (!held || e.pointerId !== held.id) return
  if (!held.on) {
    if (Math.abs(e.clientY - held.y) < 5) return
    if (e.pointerType !== 'mouse') return letGo(e)
    take()
  }
  for (const list of held.li.closest('[data-arrange]').querySelectorAll('ul')) {
    const box = list.getBoundingClientRect()
    if (e.clientY < box.top || e.clientY > box.bottom) continue
    const after = [...list.children].filter(li => li !== held.li).find(li => { const r = li.getBoundingClientRect(); return e.clientY < r.top + r.height / 2 })
    if (after ? held.li.nextElementSibling !== after || held.li.parentElement !== list : list.lastElementChild !== held.li) after ? after.before(held.li) : list.append(held.li)
  }
})
for (const name of ['pointerup', 'pointercancel']) document.addEventListener(name, letGo)
document.addEventListener('touchmove', e => { if (held?.on) e.preventDefault() }, { passive: false })
document.addEventListener('contextmenu', e => { if (held && e.target.closest?.('[data-arrange]')) e.preventDefault() })
}
