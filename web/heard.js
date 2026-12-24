'use strict'
// What a screen reader hears beside the open thread, which is in `reading.js`: the menu, the panel and other threads.
{
  const byId = id => document.getElementById(id)
  if (byId('side')) {
    // Two regions take turns, so that the same words twice are also heard twice.
    const box = document.createElement('div')
    box.id = 'spoken'
    box.className = 'only-heard'
    for (let i = 0; i < 2; i++) {
      const one = document.createElement('div')
      one.setAttribute('aria-live', 'polite')
      one.setAttribute('aria-atomic', 'true')
      box.append(one)
    }
    document.body.append(box)
    let turn = 0
    const waiting = []
    ichor.announce = words => {
      waiting.push(words)
      // What happens at the same moment is one sentence. A region that is filled too fast is not read.
      if (waiting.length === 1) setTimeout(() => {
        const [a, b] = turn++ % 2 ? [...box.children].reverse() : box.children
        b.textContent = ''
        a.textContent = waiting.splice(0).join('. ')
      }, 100)
    }

    // --- Dialogs ---

    // A dialog with a field begins there. Otherwise the words go into the message behind it, which had the focus before.
    document.addEventListener('toggle', e => {
      const box = e.target
      if (e.newState !== 'open' || !box.matches?.('.dialog[popover]') || box.contains(document.activeElement) || !matchMedia('(pointer: fine)').matches) return
      ;[...box.querySelectorAll('input:not([type=hidden], [type=checkbox], [type=radio], :disabled), textarea:not(:disabled), select:not(:disabled)')].find(f => f.checkVisibility())?.focus()
    }, true)

    // --- The menu and the panel ---

    const app = document.querySelector('.app')
    const menuShown = () => matchMedia('(max-width: 860px)').matches ? app.classList.contains('side-open') : !document.documentElement.hasAttribute('data-side-hidden')
    let menu = menuShown(), panel = !byId('panel').hidden
    const menuChanged = new MutationObserver(() => {
      if (menuShown() === menu) return
      menu = !menu
      ichor.announce(menu ? 'Menu shown' : 'Menu hidden')
    })
    menuChanged.observe(app, { attributeFilter: ['class'] })
    menuChanged.observe(document.documentElement, { attributeFilter: ['data-side-hidden'] })
    addEventListener('ichor-page', () => {
      const now = !byId('panel').hidden
      if (now !== panel) ichor.announce(now ? 'Panel shown' : 'Panel hidden')
      panel = now
    })

    // --- Other chats ---

    // The words of the menu, see `front.blood`: the chats of workspaces and those of rooms.
    const WORDS = { 'Asks you something': 'Needs you', 'Needs you': 'Needs you', Failed: 'Failed', 'New answer': 'Finished' }
    let known = null
    function others() {
      const now = new Map()
      for (const a of document.querySelectorAll('#side a[href^="/t/"]')) {
        const dot = a.querySelector('.dot')?.getAttribute('aria-label') ?? ''
        const state = !WORDS[dot] && a.classList.contains('unread') ? 'New answer' : dot
        now.set(a.getAttribute('href'), { state, title: a.querySelector('.name')?.textContent ?? '' })
      }
      for (const [url, t] of now) {
        // A thread that comes into the menu with news is news too, but not what is there when the page opens.
        if (known && url !== location.pathname && known.get(url)?.state !== t.state && WORDS[t.state]) ichor.announce(`${WORDS[t.state]}: ${t.title}`)
      }
      known = new Map([...(known ?? []), ...now])
    }
    others()
    new MutationObserver(others).observe(byId('side').parentElement, { childList: true, subtree: true })
  }
}
