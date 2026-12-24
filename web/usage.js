// The page Usage. Its keys are in the list of commands, only Escape goes back from here.
document.addEventListener('toggle', e => {
  if (e.target.id !== 'price-form' || e.newState !== 'closed') return
  e.target.querySelector('form')?.reset()
  const error = e.target.querySelector('.wrong')
  if (error) error.textContent = ''
}, true)
document.addEventListener('keydown', e => {
  if (e.key !== 'Escape' || e.defaultPrevented || !document.getElementById('usage') || document.querySelector(':popover-open')) return
  if (!e.target.matches?.('input, textarea, select, [contenteditable]')) history.back()
})

// The details of a thread are different for each person, so they come when somebody opens them.
{
  const draw = async () => {
    const box = document.getElementById('thread-usage-parts')
    if (!box || ichor.connection.lost) return
    const answer = await fetch(`/t/${box.dataset.of}/usage`, { method: 'POST' }).catch(() => null)
    if (answer?.ok) {
      const html = await answer.text()
      if (box.isConnected) box.outerHTML = html
    }
  }
  ichor.usageParts = async parts => {
    await fetch('/settings/usage/parts?parts=' + encodeURIComponent(parts), { method: 'POST' })
    await draw()
  }
  document.addEventListener('toggle', e => { if (e.target.id === 'thread-usage' && e.newState === 'open') draw() }, true)
}
