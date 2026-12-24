'use strict'
// The pages of servers: copying commands, and telling once that a server stood still.
{
  noe.copyCommand = async el => {
    const text = el.closest('.command').querySelector('code').textContent
    try {
      await navigator.clipboard.writeText(text)
      el.dataset.done = ''
      setTimeout(() => delete el.dataset.done, 1500)
    } catch {
      const range = document.createRange()
      range.selectNodeContents(el.closest('.command').querySelector('code'))
      getSelection().removeAllRanges()
      getSelection().addRange(range)
    }
  }

  // The brain keeps what happened for ten minutes in the menu, so a page that comes back later still hears it.
  const KEY = 'noe-news-seen'
  function news() {
    const text = document.getElementById('fleet-news')?.dataset.news
    if (!text) return
    let seen = []
    try { seen = JSON.parse(localStorage.getItem(KEY)) ?? [] } catch {}
    const fresh = text.split('\n').map(line => line.split('|')).filter(([id]) => !seen.includes(id))
    if (!fresh.length) return
    try { localStorage.setItem(KEY, JSON.stringify([...seen, ...fresh.map(n => n[0])].slice(-30))) } catch {}
    for (const [, title, about] of fresh) document.getElementById('toasts')?.append(noe.el('div', { class: 'toast', 'data-news': '' }, noe.el('b', {}, title), ' ', about))
  }
  addEventListener('noe-drawn', () => setTimeout(news))
  addEventListener('noe-page', news)
  news()

  ;(noe.commands ??= {}).nextHost = () => {
    const list = document.querySelector('#composer select[name=host]')
    if (!list) return
    list.selectedIndex = (list.selectedIndex + 1) % list.length
    list.dispatchEvent(new Event('change', { bubbles: true }))
    list.focus()
  }

  // A link can open a page with the dialog for moving a thread.
  noe.features.main.push(root => {
    if (new URLSearchParams(location.search).has('move')) setTimeout(() => root.querySelector('[data-c="thread.continue"]')?.click(), 300)
  })
}
