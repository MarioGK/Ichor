// Offers the bots that can be called after an @ in the composer. The files after an @ are in noe.js. It listens on the
// document, so it also works for a composer that is drawn later.
(() => {
  const area = el => el?.closest?.('#composer')?.querySelector('textarea')
  // The word after the @ in front of the cursor, or nothing.
  const word = text => text.value.slice(0, text.selectionStart).match(/(?:^|[\s(])@([^\s@]*)$/)?.[1]
  function offer(text) {
    const typed = word(text)?.toLowerCase()
    for (const b of document.querySelectorAll('#mention-bots [data-bot]')) {
      b.hidden = typed == null || !b.dataset.bot.toLowerCase().startsWith(typed)
    }
  }
  document.addEventListener('input', e => { if (e.target === area(e.target)) offer(e.target) })
  document.addEventListener('click', e => {
    const bot = e.target.closest?.('[data-bot]')
    const text = area(bot)
    if (!text) return
    const typed = word(text)
    if (typed == null) return
    text.setRangeText(bot.dataset.bot + ' ', text.selectionStart - typed.length, text.selectionStart, 'end')
    text.focus()
    text.dispatchEvent(new Event('input', { bubbles: true }))
  })
  // The composer empties itself when its message was taken.
  document.addEventListener('sent', e => { const text = area(e.target); if (text) setTimeout(() => offer(text)) }, true)
})()
