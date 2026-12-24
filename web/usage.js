// The page Usage. Its keys are in the list of commands, only Escape goes back from here.
document.addEventListener('keydown', e => {
  if (e.key !== 'Escape' || e.defaultPrevented || !document.getElementById('usage') || document.querySelector(':popover-open')) return
  if (!e.target.matches?.('input, textarea, select, [contenteditable]')) history.back()
})

// The details of a thread are different for each person, so they come when somebody opens them.
{
  const draw = async () => {
    const box = document.getElementById('thread-usage-parts')
    if (!box) return
    const answer = await fetch(`/t/${box.dataset.of}/usage`, { method: 'POST' })
    if (answer.ok) document.getElementById('thread-usage-parts').outerHTML = await answer.text()
  }
  noe.usageParts = async parts => {
    await fetch('/settings/usage/parts?parts=' + encodeURIComponent(parts), { method: 'POST' })
    await draw()
  }
  document.addEventListener('toggle', e => { if (e.target.id === 'thread-usage' && e.newState === 'open') draw() }, true)
}
