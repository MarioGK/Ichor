'use strict'
// One message to several models, and actions on threads that can be undone.
{
  const byId = id => document.getElementById(id)
  function toast(text, action, does, seconds = 7) {
    const box = document.createElement('div'), words = document.createElement('span')
    box.className = 'toast'
    words.textContent = text
    box.append(words)
    if (action) {
      const b = document.createElement('button')
      b.type = 'button'
      b.className = 'btn'
      b.dataset.c = action.name
      b.textContent = action.label
      b.onclick = () => { box.remove(); does() }
      box.classList.add('line')
      box.append(b)
    }
    byId('toasts').append(box)
    setTimeout(() => box.remove(), seconds * 1000)
    return box
  }

  // --- Several models ---

  function count() {
    const place = document.querySelector('#composer .several')
    if (!place) return
    const n = document.querySelectorAll('#several input:checked').length
    if (n) place.dataset.count = n
    else delete place.dataset.count
  }
  document.addEventListener('change', e => { if (e.target.matches?.('#several input')) count() })
  // The threads run in the background. The page stays, and what could not start comes back with its message.
  noe.several = ({ started, failed, why }, el) => {
    const form = el.closest('form'), text = form.elements.text.value, at = location.pathname + location.search, key = form.dataset.draft
    const words = started === 1 ? '1 thread started.' : `${started} threads started.`
    for (const box of form.querySelectorAll('#several input')) box.checked = failed.includes(box.value)
    count()
    if (!failed.length) {
      form.dispatchEvent(new Event('sent'))
      toast(words)
      return
    }
    toast(`${started ? words + ' ' : ''}${failed.length === 1 ? 'One model' : failed.length + ' models'} could not start. ${why}`, null, null, 12)
    // Somebody who went on meanwhile gets the message back with a click.
    if (!form.isConnected) toast('The message was not sent to every model.', { name: 'toast.restore', label: 'Restore prompt' }, () => {
      localStorage.setItem(key, JSON.stringify(text))
      noe.visit(at)
    }, 12)
  }
}
