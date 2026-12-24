'use strict'
// The pages of servers: copying commands, and telling once that a server stood still.
{
  // Keep the single-use code in a fragment, out of request logs. Pasting fills the
  // ordinary linking form; only the Link button asks the other installation to connect.
  noe.copyPairing = el => {
    const [origin, code] = el.closest('#link-code').querySelector('.token').textContent.trim().split(/\s+/)
    return noe.copyText(`${origin}/settings/links#pair=${code}`)
  }
  document.addEventListener('input', event => {
    const field = event.target
    if (!field.matches?.('#links-form [data-c="links.list"]') || !field.value.includes('#pair=')) return
    const lines = field.value.split('\n').map(line => {
      const match = line.trim().match(/^(https?:\/\/[^\s/?#@]+)\/settings\/links#pair=([A-F0-9]{4}(?:-[A-F0-9]{4}){3})$/i)
      return match ? `${match[1]} ${match[2].toUpperCase()}` : line
    })
    if (lines.join('\n') !== field.value) field.value = lines.join('\n')
  })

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
  const dismissed = new Set()
  noe.hideAgentUpdate = el => {
    const note = el.closest('[data-agent-version]')
    const pair = note.dataset.agentVersion
    dismissed.add(pair)
    try { localStorage.setItem(`noe-update:${pair.split(':')[0]}`, pair) } catch {}
    note.hidden = true
  }
  function news() {
    const note = document.querySelector('#server-away [data-agent-version]')
    if (note) {
      const pair = note.dataset.agentVersion
      let hidden = dismissed.has(pair)
      try { hidden ||= localStorage.getItem(`noe-update:${pair.split(':')[0]}`) === pair } catch {}
      note.hidden = hidden
    }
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
