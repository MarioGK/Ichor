// The brain answers a click at once and hears from the forge later. Then it changes `#forge-said`, which names the form.
// All went well: the form is emptied and its dialog closes. Otherwise the reason stands in the form.
let forgeSaid = 0
function hearForge() {
  const box = document.getElementById('forge-said'), n = Number(box?.dataset.n || 0)
  if (!n || n === forgeSaid) return
  forgeSaid = n
  const { form: name, good } = box.dataset, text = box.textContent
  const form = name && document.getElementById('form-' + name), note = form?.querySelector('.wrong')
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

ichor.onMain((root, later) => {
  const box = root.querySelector('#forge-said')
  if (!box) return
  const seen = new MutationObserver(hearForge)
  seen.observe(box.parentElement, { childList: true, subtree: false, attributes: true, attributeFilter: ['data-n'] })
  seen.observe(box, { attributes: true, attributeFilter: ['data-n'] })
  later.push(() => seen.disconnect())
})
