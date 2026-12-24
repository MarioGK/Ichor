'use strict'
// The palette: `brain/palette.blood` finds, and this keeps the field, the marked result and the lists inside of it.
{
  const box = document.getElementById('palette')
  if (box) {
    const field = box.querySelector('input'), back = document.getElementById('palette-in')
    const usual = field.placeholder, HINTS = { files: 'Name of a file', 'link-pull': 'Address or number of the pull request', 'new-in': 'Project', workspaces: 'Workspace', views: 'View' }
    let menu = '', asking = null, before = null, marked = null
    const matches = () => box.querySelector('#matches')
    const open = () => box.matches(':popover-open')
    const results = () => [...matches().querySelectorAll('.item')]

    function search() {
      const term = field.value
      const request = fetch('/palette', { method: 'POST', body: new URLSearchParams({ term, menu, at: location.pathname }) })
        .then(r => { if (!r.ok) throw Error(); return r.text() })
        .then(html => {
          if (asking !== request) return
          matches().outerHTML = html
          // The names of the files are on their way.
          if (matches().querySelector('[data-again="1"]')) { setTimeout(() => { if (asking === request && open()) search() }, 250); return }
          tidy()
        }).catch(() => { if (asking === request) matches().textContent = 'Search failed. Try again.' })
      asking = request
    }
    // Leaves out what the open page cannot do, and headings with nothing below them.
    function tidy() {
      const list = matches()
      // The list of shortcuts has all of them, also those of other pages.
      const all = !menu && field.value.trim().startsWith('?')
      for (const el of list.querySelectorAll('[data-command]')) {
        if (noe.can(el.dataset.command)) continue
        if (all) el.setAttribute('aria-disabled', 'true')
        else el.remove()
      }
      // In a browser tab some keys never arrive, so another one of the command is shown when it has one.
      for (const el of list.querySelectorAll('[data-command] kbd')) {
        const keys = noe.keys.best(el.parentElement.dataset.command)
        if (keys && keys !== el.dataset.keys) { el.dataset.keys = keys; el.textContent = noe.keys.label(keys) }
      }
      for (const el of list.querySelectorAll('.matches-title')) if (!el.nextElementSibling || el.nextElementSibling.matches('.matches-title')) el.remove()
      results().forEach((el, i) => { el.id = 'match-' + i })
      mark(results()[0])
    }
    function mark(el) {
      marked?.removeAttribute('aria-selected')
      marked = el ?? null
      if (!el) return field.removeAttribute('aria-activedescendant')
      el.setAttribute('aria-selected', 'true')
      field.setAttribute('aria-activedescendant', el.id)
      el.scrollIntoView({ block: 'nearest' })
    }
    function enter(name, term = '') {
      menu = name
      field.value = term
      field.placeholder = HINTS[name] ?? usual
      back.hidden = !name
      back.querySelector('span').textContent = name ? 'Back' : ''
      search()
    }

    // Opens the palette, with a sign or with one of its lists, or closes it.
    noe.palette = (term = '', list = '') => {
      if (open() && !term && !list) return box.hidePopover()
      if (!open()) box.showPopover()
      enter(list, term)
      field.focus()
    }
    noe.commands.palette = term => noe.palette(term)

    async function take(el, tab) {
      if (!el || el.getAttribute('aria-disabled') === 'true') return
      const url = el.getAttribute('href')
      if (field.value.trim() && url) fetch('/palette/pick', { method: 'POST', body: new URLSearchParams({ term: field.value, url }), keepalive: true })
      if (tab && url) { window.open(url, '_blank', 'noopener'); return }
      const { command, act } = el.dataset
      // Its list stays inside of the palette.
      if (!command && !act) { box.hidePopover(); return noe.visit(url) }
      const inside = command && document.getElementById('commands').dataset.list.includes(`"id":"${command}"`) && noe.leads(command)
      if (inside) return enter(inside)
      box.hidePopover()
      if (command) noe.run(command)
      else noe.act(act)
    }
    noe.leads = id => JSON.parse(document.getElementById('commands').dataset.list).commands.find(c => c.id === id)?.act.match(/^menu:(.+?)( or |$)/)?.[1]

    field.addEventListener('input', search)
    back.addEventListener('click', () => { enter(''); field.focus() })
    box.addEventListener('click', e => {
      const scope = e.target.closest('[data-scope]')
      if (scope) { enter('', scope.dataset.scope); field.focus(); return }
      const el = e.target.closest('#matches .item')
      if (!el || e.button) return
      const link = !!el.getAttribute('href')
      if (link && (e.ctrlKey || e.metaKey || e.shiftKey)) return
      e.preventDefault()
      take(el)
    })
    box.addEventListener('pointermove', e => {
      const el = e.target.closest('#matches .item')
      if (el && el !== marked) mark(el)
    }, { passive: true })
    box.addEventListener('beforetoggle', e => {
      if (e.newState !== 'open') return
      before = document.activeElement
      menu = ''
      field.value = ''
      field.placeholder = usual
      back.hidden = true
    })
    // The page can be another one since the last time, so it asks again whenever it opens.
    box.addEventListener('toggle', e => {
      if (e.newState === 'open') { field.focus(); if (!asking || !menu) search(); return }
      asking = null
      // Back to the message that somebody writes, or to where they were.
      const now = document.activeElement
      if (now && now !== document.body && !box.contains(now) && now !== before) return
      if (document.querySelector(':popover-open')) return
      const composer = document.querySelector('#main #composer [name=text]')
      ;(composer?.checkVisibility() && matchMedia('(pointer: fine)').matches ? composer : before?.isConnected ? before : null)?.focus({ preventScroll: true })
    })
    box.addEventListener('keydown', async e => {
      if (e.isComposing) return
      const number = (e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && /^[1-9]$/.test(e.key) ? +e.key : 0
      const keys = ['ArrowDown', 'ArrowUp', 'PageDown', 'PageUp', 'Enter']
      // The browser would only empty the field.
      if (e.key === 'Escape') { e.preventDefault(); return box.hidePopover() }
      if (e.key === 'Backspace' && !field.value && menu) { e.preventDefault(); return enter('') }
      if (!number && !keys.includes(e.key)) return
      if (e.key === 'Enter' && e.target !== field) return
      e.preventDefault()
      const waiting = asking
      await waiting
      if (asking !== waiting || !open()) return
      const all = results(), at = all.indexOf(marked)
      if (number) return take(all[number - 1])
      if (e.key === 'Enter') return take(marked ?? all[0], e.ctrlKey || e.metaKey)
      const by = { ArrowDown: 1, ArrowUp: -1, PageDown: 8, PageUp: -8 }[e.key]
      mark(all[Math.abs(by) === 1 ? (at + by + all.length) % all.length : Math.max(0, Math.min(all.length - 1, at + by))])
    })
  }
}
