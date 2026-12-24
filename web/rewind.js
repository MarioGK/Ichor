// The keys of the composer, and dragging in the queue. Everything listens on the document, because these parts are
// drawn again while the page is open.
{
  // Earlier messages for the arrow keys, newest first. `at` is the one that the composer shows. Older ones come on the way.
  let recalled = null, asking = false
  async function older(list) {
    const thread = location.pathname.match(/^\/t\/[\w-]+/)?.[0]
    if (!thread || asking) return null
    asking = true
    const answer = await fetch(thread + "/recall", { method: 'POST', body: new URLSearchParams({ from: list.length }) }).catch(() => null)
    const page = answer?.ok ? new DOMParser().parseFromString(await answer.text(), 'text/html').querySelector('#recall') : null
    asking = false
    return page && { list: [...list, ...[...page.children].map(e => e.textContent)], more: page.hasAttribute('data-more') }
  }
  async function step(area, by) {
    if (!recalled) {
      const first = await older([])
      if (!first || area.value) return
      recalled = { ...first, at: -1 }
    }
    if (by > 0 && recalled.more && recalled.at + 1 >= recalled.list.length) {
      const mine = recalled, next = await older(mine.list)
      if (!next || recalled !== mine) return
      Object.assign(recalled, next)
    }
    const at = Math.min(recalled.at + by, recalled.list.length - 1)
    if (at < -1) return
    recalled.at = at
    area.value = recalled.list[at] ?? ''
    area.setSelectionRange(area.value.length, area.value.length)
    if (area.localName === 'textarea') area.dispatchEvent(new Event('input', { bubbles: true }))
  }

  document.addEventListener('keydown', e => {
    const area = e.target
    if (!area.matches?.('#composer [name=text]') || e.isComposing) return
    if ((e.key !== 'ArrowUp' && e.key !== 'ArrowDown') || e.shiftKey || e.altKey || e.ctrlKey || e.metaKey) return
    // A recalled message that was changed is a new one, and the arrows move in it as usual.
    if (recalled && area.value !== (recalled.list[recalled.at] ?? '')) recalled = null
    if (!recalled && (area.value || e.key === 'ArrowDown')) return
    if (area.selectionStart !== area.value.length) return
    e.preventDefault()
    step(area, e.key === 'ArrowUp' ? 1 : -1)
  }, true)

  // The menu of a waiting message has done its work after one choice.
  document.addEventListener('click', e => e.target.closest?.('#queue .menu .item')?.closest('.menu').hidePopover())
  document.addEventListener('sent', () => {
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
