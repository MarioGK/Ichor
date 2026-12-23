// The keys of the composer, and dragging in the queue. Everything listens on the document, because these parts are
// drawn again while the page is open.
{
  const way = value => {
    const field = document.querySelector('#composer [name=way]')
    if (field) field.value = value
  }

  // Earlier messages for the arrow keys, newest first. `at` is the one that the composer shows.
  let recalled = null
  async function step(area, by) {
    if (!recalled) {
      const thread = location.pathname.match(/^\/t\/[\w-]+/)?.[0]
      if (!thread) return
      const answer = await fetch(thread + '/recall', { method: 'POST', body: new URLSearchParams() }).catch(() => null)
      if (!answer?.ok || area.value) return
      const page = new DOMParser().parseFromString(await answer.text(), 'text/html')
      recalled = { list: [...page.querySelectorAll('#recall li')].map(e => e.textContent), at: -1 }
    }
    const at = Math.min(recalled.at + by, recalled.list.length - 1)
    if (at < -1) return
    recalled.at = at
    area.value = recalled.list[at] ?? ''
    area.setSelectionRange(area.value.length, area.value.length)
    area.dispatchEvent(new Event('input', { bubbles: true }))
  }

  document.addEventListener('keydown', e => {
    const area = e.target
    if (!area.matches?.('#composer textarea') || e.isComposing) return
    // With Ctrl, Enter does the other one of waiting and steering.
    if (e.key === 'Enter') way(e.ctrlKey || e.metaKey ? 'other' : '')
    if ((e.key !== 'ArrowUp' && e.key !== 'ArrowDown') || e.shiftKey || e.altKey || e.ctrlKey || e.metaKey) return
    // A recalled message that was changed is a new one, and the arrows move in it as usual.
    if (recalled && area.value !== (recalled.list[recalled.at] ?? '')) recalled = null
    if (!recalled && (area.value || e.key === 'ArrowDown')) return
    if (area.selectionStart !== area.value.length) return
    e.preventDefault()
    step(area, e.key === 'ArrowUp' ? 1 : -1)
  }, true)

  document.addEventListener('click', e => { if (e.target.closest?.('[data-c="composer.send"]')) way('') }, true)
  // The menu of a waiting message has done its work after one choice.
  document.addEventListener('click', e => e.target.closest?.('#queue .menu .item')?.closest('.menu').hidePopover())
  document.addEventListener('sent', () => {
    way('')
    recalled = null
    document.querySelector('.draft-files')?.remove()
  }, true)

  document.addEventListener('pointerdown', e => {
    const grip = e.target.closest?.('.grip')
    if (!grip || e.button) return
    e.preventDefault()
    const row = grip.closest('.queued'), list = row.parentElement
    const rows = () => [...list.querySelectorAll('.queued')]
    const before = row.nextElementSibling, start = rows().indexOf(row)
    row.classList.add('dragged')
    const move = m => {
      const over = rows().find(r => {
        const box = r.getBoundingClientRect()
        return r !== row && m.clientY > box.top && m.clientY < box.bottom
      })
      if (!over) return
      if (rows().indexOf(over) > rows().indexOf(row)) over.after(row)
      else over.before(row)
    }
    const end = async stop => {
      removeEventListener('pointermove', move)
      removeEventListener('pointerup', end)
      removeEventListener('pointercancel', end)
      row.classList.remove('dragged')
      const to = rows().indexOf(row)
      if (to === start || to < 0) return
      const back = () => list.insertBefore(row, before?.isConnected ? before : null)
      if (stop.type === 'pointercancel') return back()
      const answer = await fetch(row.dataset.move + to, { method: 'POST', body: new URLSearchParams() }).catch(() => null)
      if (!answer?.ok) back()
    }
    addEventListener('pointermove', move)
    addEventListener('pointerup', end)
    addEventListener('pointercancel', end)
  })
}
