// Pull requests in the message: a row of a pull request, dragged onto the composer, becomes a chip.
{
  const type = 'application/x-noe-pull'
  const row = e => e.target.closest?.('[data-pull]')
  const box = e => e.target.closest?.('#composer')
  // A row is only draggable by the pointer, so that text in it can still be marked with the keys.
  addEventListener('pointerover', e => { const r = row(e); if (r && !r.draggable) r.draggable = true })
  addEventListener('dragstart', e => {
    const r = row(e)
    if (!r) return
    const link = r.querySelector('a[href]'), words = r.dataset.pull.split('/')
    const url = r.dataset.url || link?.href || ''
    e.dataTransfer.setData(type, JSON.stringify({ kind: 'pull', label: `${words.slice(1, -1).join('/')}#${words.at(-1)}`, value: url }))
    e.dataTransfer.effectAllowed = 'copy'
  })
  const ours = e => e.dataTransfer?.types.includes(type) && box(e)
  addEventListener('dragover', e => { if (ours(e)) { e.preventDefault(); e.dataTransfer.dropEffect = 'copy' } }, true)
  addEventListener('drop', e => {
    if (!ours(e)) return
    e.preventDefault()
    e.stopPropagation()
    noe.chip(JSON.parse(e.dataTransfer.getData(type)))
  }, true)
}

// The palette links a pull request also while the tab is closed: it opens the tab, and then the dialog.
if (window.noe?.commands) {
  const thread = () => location.pathname.startsWith('/t/th_')
  noe.commands.linkPull = async () => {
    await noe.visit(location.pathname + '?panel=prs')
    for (let i = 0; i < 60; i++) {
      const box = document.getElementById('pull-link')
      if (box) return box.showPopover()
      await new Promise(done => setTimeout(done, 50))
    }
  }
  noe.commands.linkPull.can = thread
}
