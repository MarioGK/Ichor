// The model that answers can change while a thread is open: another provider takes over, or a model or another device chose
// it. The head of the thread says which one it is. The menu of the composer follows, or the next message would go back.
new MutationObserver(changes => {
  for (const c of changes) {
    const now = c.target.dataset.model
    if (c.target.id !== 'head' || !now || now === c.oldValue) continue
    const menu = document.querySelector('#composer [name=model]')
    if (!menu || menu.value === now || ![...menu.options ?? []].some(o => o.value === now && !o.disabled)) continue
    menu.value = now
    menu.dispatchEvent(new Event('change', { bubbles: true }))
  }
}).observe(document.documentElement, { subtree: true, attributes: true, attributeFilter: ['data-model'], attributeOldValue: true })
