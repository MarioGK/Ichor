// What the look needs in the page besides colors: times in the zone of the browser, the width of the
// right panel.
{
const root = document.documentElement
const byId = id => document.getElementById(id)

// --- Times ---

// The brain writes the moment, and only the browser knows the zone. `data-form="short"` is for rows.
// Without a choice, English has 24 hours like the rest of Ichor, and 12 in the regions that use them. See `Voice.clock_time`.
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
addEventListener('ichor-look', () => all())

// --- The right panel ---

const app = () => document.querySelector('.app')
let before = app()?.classList.contains('wide')

// Panels change at once. Who chose a time sees them slide, unless the device or the person wants less motion.
function slide() {
  // There the panel lies above the page. Asked first, because the next line works out the styles.
  if (matchMedia('(max-width: 1100px)').matches) return
  const time = parseFloat(getComputedStyle(root).getPropertyValue('--panel-ms')) || 0
  if (!time || root.dataset.motion === 'less' || matchMedia('(prefers-reduced-motion: reduce)').matches) return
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
addEventListener('ichor-page', panelNow)
if (before) slide.last = byId('panel').offsetWidth || 400
}
