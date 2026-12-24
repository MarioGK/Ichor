'use strict'
// Links in the texts of a thread: titles and states of threads and pull requests, the icon of a site, where a link opens, and
// its menu. The brain draws links to files, see `kit/file_links.blood`.
{
  const root = document.documentElement
  const known = new Map(), asked = new Map()
  const threadOf = () => location.pathname.match(/^\/t\/([\w-]+)$/)?.[1]
  const outside = a => /^https?:$/.test(a.protocol) && a.origin !== location.origin
  const FORGE = /^https?:\/\/[^/]+\/.+\/(pulls?|merge_requests|pull-requests|pullrequest|issues?|work_items|browse|edit)\/[\w-]+/

  function sign(name, color) {
    const paths = { thread: 'M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z', pull: 'M6 3v12M18 9a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM6 21a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM18 9a9 9 0 0 1-9 9', issue: 'M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20zM12 8v4M12 16h.01', globe: 'M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20zM2 12h20M12 2a15 15 0 0 1 0 20 15 15 0 0 1 0-20' }
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg'), path = document.createElementNS('http://www.w3.org/2000/svg', 'path')
    svg.setAttribute('viewBox', '0 0 24 24')
    svg.setAttribute('aria-hidden', 'true')
    svg.classList.add(color)
    path.setAttribute('d', paths[name])
    svg.append(path)
    return svg
  }

  function dress(a, about) {
    if (a.dataset.about === about.title + about.state) return
    const own = a.dataset.label ??= a.textContent
    // A label that somebody chose stays, and the title goes behind it.
    const bare = own.trim() === a.getAttribute('href') || own.trim() === a.href || /^#\d+$/.test(own.trim())
    a.dataset.about = about.title + about.state
    a.classList.add('about-link')
    const title = document.createElement('span')
    title.textContent = bare ? about.title : own
    a.replaceChildren(sign(about.kind, { thread: 'h-blue', pull: 'h-green', issue: 'h-orange' }[about.kind]), title)
    if (about.state) {
      const dot = document.createElement('span')
      dot.className = `dot ${about.tone}`
      dot.title = about.state
      dot.setAttribute('role', 'img')
      dot.setAttribute('aria-label', about.state)
      a.append(dot)
    }
    // The others have a card of their own when the pointer rests on them.
    if (about.kind === 'thread') a.title = [about.title, about.state, about.more].filter(Boolean).join('\n')
    if (about.go) { a.href = about.go; a.removeAttribute('target') }
  }

  // The icon of a site comes from the site itself, without telling it which page asks. A site without one gets a globe.
  const none = new Set(JSON.parse(sessionStorage.getItem('noe-no-icon') || '[]'))
  function icon(a) {
    if (a.dataset.icon || a.querySelector('img, svg') || !a.textContent.trim()) return
    a.dataset.icon = '1'
    a.classList.add('web-link')
    const host = a.hostname
    if (a.protocol !== 'https:' || !host.includes('.') || /^[\d.]+$/.test(host) || none.has(host)) return a.prepend(sign('globe', 'h-slate'))
    const img = new Image(14, 14)
    img.alt = ''
    img.className = 'site-icon'
    img.loading = 'lazy'
    img.referrerPolicy = 'no-referrer'
    img.onerror = () => { none.add(host); sessionStorage.setItem('noe-no-icon', JSON.stringify([...none])); img.replaceWith(sign('globe', 'h-slate')) }
    img.src = `https://${host}/favicon.ico`
    a.prepend(img)
  }

  let waiting = new Set(), timer = 0
  async function ask() {
    timer = 0
    const urls = [...waiting].slice(0, 100)
    waiting = new Set()
    if (!urls.length) return
    const body = new URLSearchParams()
    for (const url of urls) body.append('url', url)
    const answer = await fetch('/links', { method: 'POST', body }).catch(() => null)
    if (!answer?.ok) return
    for (const about of await answer.json()) known.set(about.url, about)
    let again = false
    for (const url of urls) {
      const n = (asked.get(url) ?? 0) + 1
      asked.set(url, n)
      // The forge answers a moment later.
      if (!known.has(url) && FORGE.test(url) && n < 6) { waiting.add(url); again = true }
    }
    look()
    if (again && !timer) timer = setTimeout(ask, 2000)
  }

  function look() {
    for (const a of document.querySelectorAll('.md a[href]:not(.file-link)')) {
      if (a.closest('.fnref, .footnotes .back')) continue
      const href = a.getAttribute('href')
      if (href.startsWith('#')) continue
      const thread = a.origin === location.origin && /^\/t\/th_/.test(a.pathname), forge = outside(a) && FORGE.test(a.href)
      const url = thread ? a.pathname + a.search + a.hash : a.href
      if (known.has(url)) dress(a, known.get(url))
      else if ((thread || forge) && (asked.get(url) ?? 0) < 1) { waiting.add(url); if (!timer) timer = setTimeout(ask, 50) }
      if (outside(a) && !known.has(url)) icon(a)
      if (outside(a) && threadOf() && !a.dataset.menu) a.dataset.menu = `/menu/link/${threadOf()}`
    }
  }
  let planned = 0
  const plan = () => { if (!planned) planned = requestAnimationFrame(() => { planned = 0; look() }) }
  new MutationObserver(plan).observe(document.body, { childList: true, subtree: true })
  plan()
  document.addEventListener('noe-menu', e => { const a = e.target.closest?.('a[data-menu^="/menu/link/"]'); if (a) e.detail.fields.set('url', a.href) })
  // States change while a page is open.
  setInterval(() => { if (document.hidden) return; const seen = [...document.querySelectorAll('.md .about-link')]; if (seen.length) { for (const [url] of known) { waiting.add(url) } if (!timer) timer = setTimeout(ask, 50) } }, 30_000)

  // --- Where a link opens ---

  async function inPanel(url) {
    const thread = threadOf()
    if (!thread) return window.open(url, '_blank', 'noopener')
    await noe.visit('?panel=browser')
    await fetch(`/browser/${thread}/open`, { method: 'POST', body: new URLSearchParams({ url }) })
  }
  // The file in a window above the page. It is the same view as in the panel.
  async function inDialog(url) {
    const answer = await fetch(url, { headers: { 'Noe-Part': '1' } })
    if (!answer.ok) return noe.visit(url)
    const page = new DOMParser().parseFromString(await answer.text(), 'text/html'), body = page.querySelector('#panel .panel-body')
    if (!body) return noe.visit(url)
    document.getElementById('file-dialog')?.remove()
    const box = document.createElement('div')
    box.id = 'file-dialog'
    box.className = 'dialog file-dialog'
    box.popover = 'auto'
    box.setAttribute('role', 'dialog')
    box.setAttribute('aria-label', 'File')
    const head = document.createElement('div')
    head.className = 'dialog-head'
    head.innerHTML = '<h2 class="grow">File</h2><button type="button" class="btn ghost" data-c="file-dialog.panel">Open in the panel</button><button type="button" class="btn ghost" data-c="file-dialog.close">Close</button>'
    head.querySelector('[data-c="file-dialog.panel"]').onclick = () => { box.remove(); noe.visit(url) }
    head.querySelector('[data-c="file-dialog.close"]').onclick = () => box.remove()
    box.append(head, body)
    box.addEventListener('toggle', e => { if (e.newState === 'closed') box.remove() })
    document.querySelector('.app').append(box)
    box.showPopover()
  }
  document.addEventListener('click', e => {
    if (e.button || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return
    const a = e.target.closest?.('#scroll a[href]')
    if (!a) return
    // Beside a panel that already shows files, a second view of a file would be one too many.
    if (a.matches('.file-link, .hit-line') && root.dataset.files === 'dialog' && !document.querySelector('#panel #shelf-look, #panel [data-c="files.text"]')) { e.preventDefault(); e.stopPropagation(); inDialog(a.getAttribute('href')) }
    else if (a.matches('.md a') && outside(a) && root.dataset.web === 'panel') { e.preventDefault(); e.stopPropagation(); inPanel(a.href) }
  }, true)

  // --- What the menus do ---

  const say = words => noe.chat.toast(words)
  const shut = () => document.getElementById('context-menu')?.hidePopover()
  noe.links = {
    inPanel: url => { shut(); return inPanel(url) },
    copy: async (text, words) => { shut(); await navigator.clipboard.writeText(text); say(words) },
    copyFile: async url => {
      shut()
      const text = fetch(url).then(async r => { if (!r.ok) throw Error(r.status); const t = await r.text(); if (t.includes('\0')) throw Error('binary'); return new Blob([t], { type: 'text/plain' }) })
      try { await navigator.clipboard.write([new ClipboardItem({ 'text/plain': text })]); say('File copied') } catch (error) { console.warn(error); say('Only files with text can be copied.') }
    },
  }

  // --- Tasks in a rendered document ---

  function ticks() {
    for (const box of document.querySelectorAll('.ticks')) box.querySelectorAll('.md li > input[type=checkbox], .md li > p > input[type=checkbox]').forEach((el, n) => {
      if (el.dataset.n) return
      el.dataset.n = n
      el.dataset.c = 'files.tick'
      el.disabled = false
      el.setAttribute('aria-label', el.parentElement.textContent.trim())
    })
  }
  new MutationObserver(ticks).observe(document.body, { childList: true, subtree: true })
  ticks()
  // The place of the task with this number in the source. Tasks in a block of code are none.
  function flipped(text, n, on) {
    let fence = '', k = -1
    return text.split('\n').map(line => {
      const bare = line.replace(/^[\s>]*/, ''), mark = bare.match(/^(`{3,}|~{3,})/)?.[1]
      if (fence) { if (bare.startsWith(fence)) fence = ''; return line }
      if (mark) { fence = mark; return line }
      const task = line.match(/^(\s*(?:>\s*)*(?:[-*+]|\d+[.)])\s+)\[[ xX]\](?=\s)/)
      return task && ++k === n ? `${task[1]}[${on ? 'x' : ' '}]${line.slice(task[0].length)}` : line
    }).join('\n')
  }
  document.addEventListener('change', async e => {
    const el = e.target, box = el.closest?.('.ticks')
    if (!box || el.dataset.c !== 'files.tick') return
    el.disabled = true
    try {
      const text = await fetch(box.dataset.raw + '&source=1').then(r => { if (!r.ok) throw Error(r.status); return r.text() })
      const answer = await fetch(box.dataset.save, { method: 'POST', body: new URLSearchParams({ text: flipped(text, Number(el.dataset.n), el.checked), was: box.dataset.was }) })
      const said = new DOMParser().parseFromString(await answer.text(), 'text/html')
      const words = said.querySelector('#shelf-saved')?.textContent ?? ''
      const was = said.querySelector('[name=was]')?.value
      if (!answer.ok || !/^Saved/.test(words)) throw Error(words || answer.status)
      if (was) box.dataset.was = was
      say('Saved')
    } catch (error) {
      console.warn(error)
      el.checked = !el.checked
      say(`This was not saved. ${error.message}`)
    } finally { el.disabled = false }
  })

  // A template of Codex begins the next message.
  document.addEventListener('click', e => {
    const use = e.target.closest?.('[data-c="template.use"]'), area = use && document.querySelector('#composer [name=text]')
    if (!area) return
    const idea = use.dataset.idea
    if (!area.value.trimEnd().endsWith(idea)) area.value = area.value.trim() ? `${area.value.trimEnd()} ${idea}` : idea
    area.dispatchEvent(new Event('input', { bubbles: true }))
    area.focus()
  })
}
