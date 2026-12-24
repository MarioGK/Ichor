// Pull requests: what a page of them needs beyond Datastar.

// --- What came of something ---

// The brain answers a click at once and hears from the forge later. Then it changes `#forge-said`, which names the form.
// All went well: the form is emptied and its dialog closes. Otherwise the reason stands in the form.
let pullSaid = Number(sessionStorage.getItem('noe-forge-said') || 0)
function pullsHear() {
  const box = document.getElementById('forge-said'), n = Number(box?.dataset.n || 0)
  if (!n || n === pullSaid) return
  pullSaid = n
  sessionStorage.setItem('noe-forge-said', n)
  const { form: name, good } = box.dataset, text = box.textContent
  const form = name && document.getElementById('form-' + name), note = form?.querySelector('.wrong')
  dispatchEvent(new CustomEvent('noe-forge-said', { detail: { name, good: !!good, text } }))
  if (form && !good) { if (note) note.textContent = text; form.closest('details')?.setAttribute('open', ''); return }
  if (form) {
    if (note) note.textContent = ''
    form.reset()
    form.closest('[popover]')?.hidePopover()
  }
  if (!text) return
  const toast = document.createElement('div')
  toast.className = good ? 'toast' : 'toast bad'
  toast.textContent = text
  document.getElementById('toasts').append(toast)
}

noe.features.main.push((root, later) => {
  const box = root.querySelector('#forge-said')
  if (!box) return
  const seen = new MutationObserver(pullsHear)
  seen.observe(box.parentElement, { childList: true, subtree: false, attributes: true, attributeFilter: ['data-n'] })
  seen.observe(box, { attributes: true, attributeFilter: ['data-n'] })
  later.push(() => seen.disconnect())
})

// --- The list ---

// While Shift is held, each row shows what can be done with it at once. Pulling over rows marks them, and letting go closes
// them all. Escape lets them be.
noe.features.main.push((root, later) => {
  const list = root.querySelector('.pl-page')
  if (!list) return
  let from = null, marked = new Set()
  const clear = () => { for (const r of marked) r.classList.remove('pl-marked'); marked.clear(); from = null }
  const hold = on => { list.classList.toggle('pl-hold', on); if (!on) clear() }
  const down = e => {
    if (e.key === 'Shift' && !e.target.closest?.('input, textarea, select, [contenteditable]')) hold(true)
    if (e.key === 'Escape' && from) { e.preventDefault(); e.stopPropagation(); clear() }
  }
  const up = e => { if (e.key === 'Shift') hold(false) }
  const row = e => document.elementFromPoint(e.clientX, e.clientY)?.closest('.pl-row')
  const press = e => {
    if (!list.classList.contains('pl-hold') || e.button || e.target.closest('button')) return
    from = row(e)
    if (from) e.preventDefault()
  }
  const move = e => {
    const at = from && row(e)
    if (!at || (at === from && !marked.size)) return
    for (const r of [from, at]) if (r.querySelector('[data-c="pulls.close"]')) { marked.add(r); r.classList.add('pl-marked') }
  }
  const let_go = () => {
    const all = [...marked]
    clear()
    for (const r of all) r.querySelector('[data-c="pulls.close"]')?.click()
    if (all.length) addEventListener('click', stop, { capture: true, once: true })
    setTimeout(() => removeEventListener('click', stop, { capture: true }))
  }
  const stop = e => { if (e.isTrusted) { e.preventDefault(); e.stopPropagation() } }
  const away = () => hold(false)
  addEventListener('keydown', down, true)
  addEventListener('keyup', up)
  addEventListener('blur', away)
  list.addEventListener('pointerdown', press)
  addEventListener('pointermove', move)
  addEventListener('pointerup', let_go)
  later.push(() => {
    removeEventListener('keydown', down, true); removeEventListener('keyup', up); removeEventListener('blur', away)
    removeEventListener('pointermove', move); removeEventListener('pointerup', let_go)
  })
})

// Empty fields say nothing, so they do not get into the address.
document.addEventListener('formdata', e => {
  if (e.target.getAttribute('action') !== '/pulls') return
  for (const [name, value] of [...e.formData]) if (!value) e.formData.delete(name)
})
