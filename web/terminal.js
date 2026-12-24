// The terminals of a thread, in the right panel or in the drawer below the chat. The brain draws the tabs and an empty
// screen for each terminal. What the server shows arrives beside the screen, in `#feed-<id>`, and goes into it here line by
// line: so a selection stays, and so does the place where somebody reads.
(() => {
  const mac = /Mac|iP(hone|ad|od)/.test(navigator.platform)
  const MOST = 5000
  const LOOK_MS = 25000
  const terms = new WeakMap() // the screen -> what is known about its terminal
  const boxes = () => document.querySelectorAll('.terms-box')
  const all = () => [...document.querySelectorAll('.terms-box .screen')].map(s => terms.get(s)).filter(Boolean)
  let current = null, held = false

  function toast(text) {
    const box = document.createElement('div')
    box.className = 'toast'
    box.textContent = text
    document.querySelector('#toasts')?.append(box)
  }
  const post = (url, fields) => fetch(url, { method: 'POST', body: new URLSearchParams(fields) })
  async function ask(url, fields) {
    const answer = await post(url, fields)
    if (!answer.ok) throw Error('Ichor did not take that. Reload the page.')
    const text = await answer.text()
    return text.startsWith('{') ? JSON.parse(text) : {}
  }

  // --- One terminal ---

  function attach(screen) {
    const el = screen.closest('.console'), box = screen.closest('.terms-box')
    const t = {
      id: el.dataset.shell, screen, box, above: screen.firstElementChild, now: screen.lastElementChild, rows: [], end: -1,
      whole: false, stay: true, news: false, mouse: false, full: false, hands: [], busy: false, sized: '', find: null,
    }
    terms.set(screen, t)
    t.url = `${box.dataset.terms}/${t.id}`
    screen.addEventListener('scroll', () => {
      t.stay = screen.scrollHeight - screen.scrollTop - screen.clientHeight < 24
      if (t.stay) { t.news = false; latest(t) }
      if (screen.scrollTop < 200 && !t.whole && !t.full && t.end > 0) look(t, { all: 1 })
    }, { passive: true })
    screen.addEventListener('wheel', e => wheel(t, e), { passive: false })
    t.watch = new ResizeObserver(() => { clearTimeout(t.later); t.later = setTimeout(size, 60, t) })
    t.watch.observe(screen)
    t.feed = new MutationObserver(() => take(t))
    t.feed.observe(document.getElementById('feed-' + t.id), { childList: true })
    begin(t)
    return t
  }
  // A first frame can arrive before the page's live connection opens.
  async function begin(t) {
    for (let i = 0; i < 8 && t.end < 0 && shown(t); i++) {
      await look(t, { first: 1 })
      await new Promise(done => setTimeout(done, 500 + i * 300))
    }
  }
  const consoleOf = t => t.screen.closest('.console')
  const mine = t => !t.box.hasAttribute('data-reads') && consoleOf(t)?.dataset.owner === t.box.dataset.me
  const shown = t => t.screen.isConnected && t.screen.clientWidth > 0

  // The width of a letter, for a line that is long enough to be exact.
  function cell(t) {
    const probe = document.createElement('span')
    probe.textContent = 'x'.repeat(100)
    probe.style.cssText = 'position:absolute;visibility:hidden;white-space:pre'
    t.now.append(probe)
    const r = probe.getBoundingClientRect(), line = parseFloat(getComputedStyle(t.screen).lineHeight)
    probe.remove()
    return { width: r.width / 100 || 8, height: line || 18 }
  }
  function measure(t) {
    const c = cell(t), s = getComputedStyle(t.screen)
    // Temporary tools shorten the viewport, but must not reflow the pty and
    // replace a selection when find closes or new output arrives.
    let height = t.screen.clientHeight
    for (const bar of consoleOf(t).querySelectorAll(':scope > :is(.term-find,.term-latest)')) {
      const style = getComputedStyle(bar)
      height += bar.offsetHeight + parseFloat(style.marginTop) + parseFloat(style.marginBottom)
    }
    return {
      cols: Math.max(2, Math.floor((t.screen.clientWidth - parseFloat(s.paddingLeft) - parseFloat(s.paddingRight)) / c.width)),
      rows: Math.max(2, Math.floor((height - parseFloat(s.paddingTop) - parseFloat(s.paddingBottom)) / c.height)),
    }
  }
  function size(t) {
    if (t.closing) return
    if (shown(t) && !t.looked) return begin(t)
    alignCursor(t)
    if (!shown(t) || !mine(t) || consoleOf(t).classList.contains('ended')) return
    const m = measure(t), key = `${m.cols}x${m.rows}`
    if (key === t.sized) return
    t.sized = key
    ask(t.url + '/resize', m).catch(() => lost(t))
    if (t.stay) t.screen.scrollTop = t.screen.scrollHeight
  }

  async function look(t, more = {}) {
    if (!shown(t)) return
    if (more.all && t.asking) return t.asking
    const fields = { ids: t.id, ...measure(t), ...more }
    if (more.first) t.sized = `${fields.cols}x${fields.rows}`
    t.looked = Date.now()
    const done = ask(t.box.dataset.terms + '/look', fields).then(r => {
      if (r.error) return lost(t, r.error)
      consoleOf(t)?.querySelector('.term-lost')?.remove()
    }, () => lost(t))
    if (more.all) t.asking = new Promise(ready => { t.ready = ready; setTimeout(ready, 5000) }).then(() => { t.asking = null })
    await done
    return more.all ? t.asking : undefined
  }
  const whole = t => t.whole || t.full ? Promise.resolve() : look(t, { all: 1 })

  function lost(t, why = 'The connection is lost.') {
    const el = consoleOf(t)
    if (!el || el.querySelector('.term-lost')) return
    const bar = document.createElement('div'), text = document.createElement('span'), again = document.createElement('button')
    bar.className = 'term-lost line'
    text.className = 'grow'
    text.textContent = why
    again.type = 'button'
    again.className = 'btn'
    again.dataset.c = 'terminal.again'
    again.textContent = 'Connect again'
    again.onclick = () => { bar.remove(); look(t, { first: 1 }) }
    bar.append(text, again)
    t.screen.before(bar)
  }

  // --- What the server shows ---

  function take(t) {
    const feed = document.getElementById('feed-' + t.id)
    if (!feed?.childElementCount) return
    const s = t.screen, under = s.scrollHeight - s.scrollTop
    for (const step of [...feed.children]) {
      step.remove()
      if (t.ended && !step.dataset.ended) continue
      t.ended = !!step.dataset.ended
      const [lines, now] = step.children, from = Number(step.dataset.from), end = Number(step.dataset.end)
      t.mouse = !!step.dataset.mouse
      t.full = !!step.dataset.full
      t.brackets = !!step.dataset.paste
      s.classList.toggle('full', t.full)
      s.classList.toggle('mouse', t.mouse)
      if (!t.full) {
        if (step.dataset.reset) {
          t.moved = true
          t.above.replaceChildren(...lines.children)
          t.whole = from === 0 || t.above.childElementCount >= MOST
          t.lost = false
          t.ready?.()
        } else if (t.end !== from) {
          // Something did not arrive, for example while the connection was gone.
          if (!t.lost) { t.lost = true; look(t, { first: 1 }) }
        } else if (lines.childElementCount) {
          t.above.append(...lines.children)
          if (!t.stay) t.news = true
          const extra = t.above.childElementCount - MOST, height = s.scrollHeight
          for (let i = 0; i < extra; i++) t.above.firstElementChild.remove()
          if (extra > 0 && !t.stay) s.scrollTop -= height - s.scrollHeight
        }
        t.end = end
      } else if (t.end < 0) t.end = 0
      paint(t, now)
    }
    links(t)
    if (t.stay) s.scrollTop = s.scrollHeight
    // Lines that came in above must not move what somebody reads.
    else if (t.moved) s.scrollTop = s.scrollHeight - under
    t.moved = false
    latest(t)
    if (t.find) search(t, false)
  }

  // Only lines that are different are changed, so that a selection in the others stays.
  function paint(t, now) {
    const next = [...now.children]
    const cursor = next.at(-1)?.matches('.vt-cursor') ? next.pop() : null
    t.cursor?.remove()
    const have = [...t.now.children]
    if (!t.rows.length) { t.now.replaceChildren(); have.length = 0 }
    next.forEach((line, i) => {
      const html = line.outerHTML
      if (t.rows[i] === html && have[i]) return
      t.rows[i] = html
      if (have[i]) have[i].replaceWith(line)
      else t.now.append(line)
    })
    for (const line of have.slice(next.length)) line.remove()
    t.rows.length = next.length
    t.cursor = cursor
    if (cursor) {
      t.now.append(cursor)
      alignCursor(t)
    }
  }

  // On systems without a fixed-width font even `monospace` can be proportional.
  // For ordinary text use the same character boundaries that a click sees.
  function alignCursor(t) {
    const cursor = t.cursor
    if (!cursor || !shown(t)) return
    const line = t.now.children[Number(cursor.style.getPropertyValue('--row'))]
    const col = Number(cursor.style.getPropertyValue('--col'))
    if (!line || !col || col > line.textContent.length || /[^ -~\u00a0]/.test(line.textContent)) return
    const before = rangeIn(line, 0, col).getBoundingClientRect()
    cursor.style.left = `${before.width / (cursor.currentCSSZoom || 1)}px`
  }

  function latest(t) {
    const el = consoleOf(t)
    let b = el?.querySelector('.term-latest')
    if (!t.news) return b?.remove()
    if (!el || b) return
    b = document.createElement('button')
    b.type = 'button'
    b.className = 'btn term-latest'
    b.dataset.c = 'terminal.latest'
    b.textContent = 'Jump to latest'
    b.onclick = () => { bottom(t); t.screen.focus() }
    el.append(b)
  }
  function bottom(t) { t.stay = true; t.news = false; t.screen.scrollTop = t.screen.scrollHeight; latest(t) }

  // The sixteen colors of a terminal, as `agent/shell_hold.blood` sets them. The style sheet has them for dark and light.
  const COLORS = ['6e7888', 'ff7b72', '3fd68f', 'e3b341', '6cb0ff', 'd2a8ff', '4fd6e6', 'd6dce6', '8b96a8', 'ffa198', '7ee2b0', 'f2cc60', '9ecbff', 'e2c5ff', '8be9f5', 'ffffff']
  const names = new Map(COLORS.map((c, i) => [`rgb(${[0, 2, 4].map(at => parseInt(c.slice(at, at + 2), 16)).join(', ')})`, `var(--term-${i})`]))
  function tint(line) {
    if (line.tinted) return
    line.tinted = true
    for (const span of line.querySelectorAll('[style]')) {
      const { color, backgroundColor } = span.style
      if (names.has(color)) span.style.color = names.get(color)
      if (names.has(backgroundColor)) span.style.backgroundColor = names.get(backgroundColor)
    }
  }

  // --- Links ---

  const LINK = /\bhttps?:\/\/[^\s"'<>`]+[^\s"'<>`.,;:!?)\]}]|(?:~\/|\.{0,2}\/)?(?:[\w@+.-]+\/)*[\w@+-][\w@+.-]*\.[A-Za-z]\w{0,9}(?::\d+){1,2}|(?:\.{1,2}\/|\/)?(?:[\w@+.-]+\/)+[\w@+-][\w@+.-]*\.[A-Za-z]\w{0,9}/g

  // A long address can go over several lines of the screen, so lines that belong together are read as one.
  function links(t) {
    let group = []
    const end = () => { if (group.length) mark(group); group = [] }
    for (const line of [...t.above.children, ...t.now.children]) {
      if (!line.matches('.vt-line')) continue
      tint(line)
      group.push(line)
      if (!line.matches('.vt-wrap')) end()
    }
    end()
  }
  function mark(group) {
    if (group.every(line => line.linked)) return
    for (const line of group) line.linked = true
    const text = group.map(l => l.textContent).join('')
    if (!/[/:]/.test(text)) return
    for (const m of [...text.matchAll(LINK)].reverse()) {
      let at = 0
      for (const line of group) {
        const size = line.textContent.length
        wrap(line, Math.max(0, m.index - at), Math.min(size, m.index + m[0].length - at), m[0])
        at += size
      }
    }
  }
  function wrap(line, from, to, target) {
    if (from >= to) return
    const walk = document.createTreeWalker(line, NodeFilter.SHOW_TEXT), parts = []
    let at = 0
    while (walk.nextNode()) {
      const node = walk.currentNode, a = Math.max(from - at, 0), b = Math.min(to - at, node.length)
      if (a < b) parts.push([node, a, b])
      at += node.length
    }
    for (const [node, a, b] of parts) {
      if (node.parentElement.closest('.term-link')) continue
      const part = a ? node.splitText(a) : node
      if (b - a < part.length) part.splitText(b - a)
      const link = document.createElement('span')
      link.className = 'term-link'
      link.dataset.to = target
      link.title = /^https?:/.test(target) ? `Open in the browser of the thread. With ${mac ? 'Cmd' : 'Ctrl'} in a new tab` : 'Open the file'
      part.replaceWith(link)
      link.append(part)
    }
  }
  // A port also stands in the details of a thread, outside of the terminals.
  const threadOf = box => (box ? box.dataset.terms : location.pathname).split('/')[2]
  async function follow(t, to, outside) {
    if (/^https?:/.test(to)) {
      if (outside) return window.open(to, '_blank', 'noopener')
      const thread = threadOf(t.box)
      const answer = await post(`/browser/${thread}/open`, { url: to })
      if (answer.ok) ichor.visit(`/t/${thread}?panel=browser`)
      return
    }
    const el = consoleOf(t), [, path, line] = to.match(/^(.*?)(?::(\d+))?(?::\d+)?$/)
    const root = el.dataset.root, folder = el.dataset.folder || root
    const steps = []
    for (const p of (path.startsWith('/') ? path : folder + '/' + path).split('/')) {
      if (p === '..') steps.pop()
      else if (p && p !== '.') steps.push(p)
    }
    const full = '/' + steps.join('/')
    if (!root || !full.startsWith(root + '/')) return toast('This file is not in the folder of the thread.')
    ichor.visit(`/t/${threadOf(t.box)}?panel=files&mode=read&path=${encodeURIComponent(full.slice(root.length + 1))}${line ? '&line=' + line : ''}`)
  }

  // --- Keys, mouse and paste ---

  // One request after the other, and what waits goes along in the next one.
  async function hand(t, what) {
    if (!mine(t) || consoleOf(t)?.querySelector('.console-head .badge:not(.console-who)')) return
    const last = t.hands.at(-1)
    if (what.Text && last?.Text) last.Text.text += what.Text.text
    else t.hands.push(what)
    if (t.busy) return
    t.busy = true
    try {
      while (t.hands.length) {
        const r = await ask(t.url + '/hands', { hands: JSON.stringify(t.hands.splice(0, 200)) })
        if (r.error) lost(t, r.error)
      }
    } catch { t.hands = []; lost(t) } finally { t.busy = false }
  }
  function key(t, name, e = {}) {
    const ctrl = !!e.ctrlKey || held
    if (name.length === 1 && !ctrl && !(e.altKey && !mac)) hand(t, { Text: { text: name } })
    else hand(t, { Key: { key: name.length === 1 ? name.toLowerCase() : name, ctrl, alt: !!e.altKey, shift: !!e.shiftKey } })
    hold(false)
    if (!t.stay) bottom(t)
  }
  function hold(on) {
    held = on
    for (const input of document.querySelectorAll('.terms-keys input')) {
      if (on) input.setAttribute('aria-description', 'Ctrl is held for the next key')
      else input.removeAttribute('aria-description')
    }
    for (const b of document.querySelectorAll('[data-key="Control"]')) {
      b.setAttribute('aria-pressed', on)
      b.closest('.terms-keys').toggleAttribute('data-ctrl', on)
    }
  }
  const KEYS = /^(Enter|Tab|Backspace|Escape|Arrow(Up|Down|Left|Right)|Home|End|Insert|Delete|Page(Up|Down)|F\d+)$/

  document.addEventListener('keydown', e => {
    const screen = e.target.closest?.('.terms-box .screen'), t = screen && terms.get(screen)
    if (!t || e.isComposing) return
    const main = mac ? e.metaKey : e.ctrlKey && e.shiftKey, letter = e.key.toLowerCase()
    const stop = () => { e.preventDefault(); e.stopPropagation() }
    if (e.shiftKey && !e.ctrlKey && !e.metaKey && (e.key === 'PageUp' || e.key === 'PageDown')) {
      stop()
      screen.scrollBy({ top: (e.key === 'PageUp' ? -1 : 1) * screen.clientHeight * .9, behavior: 'instant' })
      t.stay = screen.scrollHeight - screen.scrollTop - screen.clientHeight < 24
      return
    }
    if ((mac ? e.metaKey : e.ctrlKey) && e.shiftKey && (e.key === 'Home' || e.key === 'End')) {
      stop()
      if (e.key === 'End') return bottom(t)
      return whole(t).then(() => { t.stay = false; screen.scrollTop = 0 })
    }
    const act = { c: 'copy', a: 'all' }[letter]
    if (main && act && (!mac || !e.shiftKey)) { stop(); return run(act, t) }
    if ((e.ctrlKey || e.metaKey) && letter === 'v') return // The browser sends the text as `paste`.
    // Like in every terminal on a desk: with a selection Ctrl+C copies it, and without one it stops the program.
    if (e.ctrlKey && !e.altKey && letter === 'c' && chosen(t)) { stop(); run('copy', t); return getSelection().removeAllRanges() }
    if (e.metaKey) return
    if (KEYS.test(e.key)) { stop(); return key(t, e.key, e) }
    if (e.key.length !== 1 && [...e.key].length !== 1) return
    stop()
    const typed = e.getModifierState('AltGraph')
    key(t, e.key, typed ? {} : e)
  })
  document.addEventListener('paste', e => {
    const active = document.activeElement
    const box = active?.matches('.terms-keys input') && active.closest('.terms-box')
    const t = box ? front(box) : terms.get(active)
    if (!t) return
    e.preventDefault()
    paste(t, e.clipboardData.getData('text'))
  })
  function paste(t, text) {
    if (!text) return
    const lines = text.trimEnd().split('\n').length
    // Without brackets the shell runs each line at once.
    if (!t.brackets && lines > 1 && !confirm(`Paste ${lines} lines? The program runs each one at once.`)) return
    hand(t, { Paste: { text } })
  }

  function place(t, e) {
    const c = cell(t), r = t.now.getBoundingClientRect()
    const row = Math.max(0, Math.floor((e.clientY - r.top) / c.height))
    let col = Math.max(0, Math.floor((e.clientX - r.left) / c.width))
    // In a text with wide letters, or a font without a fixed width, only the browser knows which letter this is.
    const spot = document.caretPositionFromPoint?.(e.clientX, e.clientY), line = spot?.offsetNode.parentElement?.closest('.vt-line')
    if (line && line === t.now.children[row]) {
      const before = document.createRange()
      before.setStart(line, 0)
      before.setEnd(spot.offsetNode, spot.offset)
      const size = [...before.toString()].length
      if (size < [...line.textContent].length) col = size
    }
    return { row, col, inside: e.clientY >= r.top }
  }
  const mods = e => ({ ctrl: e.ctrlKey, alt: e.altKey, shift: e.shiftKey })
  let down = null
  document.addEventListener('pointerdown', e => {
    const t = terms.get(e.target.closest?.('.terms-box .screen'))
    down = null
    if (!t) return
    current = t
    down = { t, x: e.clientX, y: e.clientY, button: e.button }
    if (!t.mouse || e.shiftKey || !mine(t)) return
    const { row, col, inside } = place(t, e)
    if (!inside) return
    down.sent = true
    e.preventDefault()
    t.screen.focus()
    hand(t, { Mouse: { what: 'down', button: e.button, row, col, ...mods(e) } })
  })
  document.addEventListener('pointermove', e => {
    if (!down?.sent) return
    const { row, col } = place(down.t, e)
    if (down.row === row && down.col === col) return
    Object.assign(down, { row, col })
    hand(down.t, { Mouse: { what: 'move', button: down.button, row, col, ...mods(e) } })
  })
  document.addEventListener('pointerup', e => {
    const was = down
    down = null
    if (!was) return
    const { t } = was, { row, col, inside } = place(t, e)
    if (was.sent) return hand(t, { Mouse: { what: 'up', button: was.button, row, col, ...mods(e) } })
    if (was.button || Math.hypot(e.clientX - was.x, e.clientY - was.y) > 4 || e.detail > 1) return
    const link = document.elementFromPoint(e.clientX, e.clientY)?.closest('.term-link')
    if (link) return follow(t, link.dataset.to, mac ? e.metaKey : e.ctrlKey)
    // Only in the line where the cursor is, and only while the shell waits for a command.
    if (inside && !t.full && !consoleOf(t).dataset.busy && !chosen(t)) hand(t, { Goto: { row, col } })
  })
  function wheel(t, e) {
    if (e.shiftKey || !(t.mouse || t.full) || !mine(t)) return
    e.preventDefault()
    t.turned = (t.turned || 0) + e.deltaY * (e.deltaMode === 1 ? 18 : 1)
    while (Math.abs(t.turned) >= 40) {
      const { row, col } = place(t, e)
      hand(t, { Mouse: { what: 'wheel', button: t.turned < 0 ? 0 : 1, row, col, ...mods(e) } })
      t.turned -= Math.sign(t.turned) * 40
    }
  }

  // --- Selection ---

  function chosen(t) {
    const s = getSelection()
    return s.rangeCount && !s.isCollapsed && t.screen.contains(s.anchorNode) && t.screen.contains(s.focusNode) ? s.getRangeAt(0) : null
  }
  const linesOf = t => [...(t.full ? [] : t.above.children), ...t.now.children].filter(l => l.matches('.vt-line'))
  // The text of a selection or of everything, with the numbers of its lines. A line that was only too long for the screen
  // is one line again.
  function words(t, range) {
    let text = '', first = 0, last = 0, open = false
    linesOf(t).forEach((line, i) => {
      if (range && !range.intersectsNode(line)) return
      const part = document.createRange()
      part.selectNodeContents(line)
      if (range && line.contains(range.startContainer)) part.setStart(range.startContainer, range.startOffset)
      if (range && line.contains(range.endContainer)) part.setEnd(range.endContainer, range.endOffset)
      first ||= i + 1
      last = i + 1
      const wrapped = line.matches('.vt-wrap')
      text += (open || !text ? '' : '\n') + (wrapped ? part.toString() : part.toString().trimEnd())
      open = wrapped
    })
    const before = t.full ? 0 : t.end - t.above.childElementCount
    return { text: text.replace(/^\n+|\n+$/g, ''), first: before + first, last: before + last }
  }
  document.addEventListener('copy', e => {
    const t = terms.get(getSelection().anchorNode?.parentElement?.closest('.terms-box .screen')), range = t && chosen(t)
    if (!range) return
    e.preventDefault()
    e.clipboardData.setData('text/plain', words(t, range).text)
  })

  const label = t => consoleOf(t)?.querySelector('.console-name')?.textContent || 'Terminal'
  async function run(what, t) {
    const range = chosen(t)
    if (what === 'copy') {
      if (!range) await whole(t)
      await navigator.clipboard.writeText(words(t, range).text)
      toast(range ? 'Copied.' : 'Copied the whole output.')
    } else if (what === 'paste') {
      try { paste(t, await navigator.clipboard.readText()) } catch { toast(`The browser does not allow this here. Use ${mac ? 'Cmd+V' : 'Ctrl+V'}.`) }
    } else if (what === 'all') {
      await whole(t)
      getSelection().selectAllChildren(t.screen)
      return
    } else if (what === 'chat') {
      if (!document.querySelector('#main #composer [name=text]')) return toast('There is no message to add it to.')
      const w = range && words(t, range)
      if (!w?.text) return toast(`Select something in ${label(t)} first.`)
      const lines = w.first === w.last ? 'line ' + w.first : `lines ${w.first}-${w.last}`
      if (w.text.length > 64000) toast('Only the last 64,000 characters go into the message.')
      ichor.chip({ kind: 'terminal', label: `${label(t)} ${lines}`, value: `${label(t)}, ${lines}\n\n${w.text.slice(-64000)}` })
      return
    } else if (what === 'find') return finder(t)
    else if (what === 'clear') await ask(t.url + '/clear', {}).catch(() => lost(t))
    else if (what === 'right' || what === 'down') return fresh(t.box, { beside: t.id, way: what })
    t.screen.focus()
  }

  // --- Find ---

  function finder(t) {
    const el = consoleOf(t)
    if (t.find) return t.find.querySelector('input').select()
    const bar = document.createElement('div')
    bar.className = 'term-find'
    bar.innerHTML = '<input type="search" data-c="terminal.find" aria-label="Find in the terminal" placeholder="Find" autocomplete="off"><span class="num muted small" role="status"></span>'
    for (const [c, name, text] of [['terminal.find-back', 'Previous match', '↑'], ['terminal.find-next', 'Next match', '↓'], ['terminal.find-close', 'Close', '×']]) {
      const b = document.createElement('button')
      b.type = 'button'
      b.className = 'btn ghost icon'
      b.dataset.c = c
      b.title = name
      b.setAttribute('aria-label', name)
      b.textContent = text
      b.onclick = () => c.endsWith('close') ? endFind(t) : (t.hit += c.endsWith('back') ? -1 : 1, search(t, true))
      bar.append(b)
    }
    const field = bar.querySelector('input')
    t.find = bar
    t.hit = 0
    field.oninput = async () => { await whole(t); t.hit = -1; search(t, true) }
    field.onkeydown = e => {
      if (e.key === 'Enter') { e.preventDefault(); t.hit += e.shiftKey ? -1 : 1; search(t, true) }
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); endFind(t) }
    }
    el.append(bar)
    field.focus()
  }
  function endFind(t) {
    t.find?.remove()
    t.find = null
    CSS.highlights?.delete('term-hits')
    CSS.highlights?.delete('term-hit')
    t.screen.focus()
  }
  function search(t, jump) {
    const term = t.find.querySelector('input').value.toLowerCase(), hits = []
    if (term) for (const line of linesOf(t)) {
      const text = line.textContent.toLowerCase()
      for (let at = text.indexOf(term); at >= 0; at = text.indexOf(term, at + term.length)) hits.push(rangeIn(line, at, at + term.length))
    }
    // The newest match comes first.
    if (t.hit === -1 && jump) t.hit = hits.length - 1
    t.hit = hits.length ? (t.hit + hits.length) % hits.length : 0
    t.find.querySelector('[role=status]').textContent = !term ? '' : hits.length ? `${t.hit + 1} of ${hits.length}` : 'No matches'
    if (window.Highlight) {
      CSS.highlights.set('term-hits', new Highlight(...hits))
      CSS.highlights.set('term-hit', new Highlight(...hits.slice(t.hit, t.hit + 1)))
    }
    if (!jump || !hits.length) return
    const r = hits[t.hit].getBoundingClientRect(), s = t.screen.getBoundingClientRect()
    if (r.top < s.top + 40 || r.bottom > s.bottom) t.screen.scrollTop += r.top - s.top - s.height / 2
  }
  function rangeIn(line, from, to) {
    const walk = document.createTreeWalker(line, NodeFilter.SHOW_TEXT), range = document.createRange()
    let at = 0, begun = false
    while (walk.nextNode()) {
      const n = walk.currentNode
      if (!begun && from < at + n.length) { range.setStart(n, from - at); begun = true }
      if (begun && to <= at + n.length) { range.setEnd(n, to - at); break }
      at += n.length
    }
    return range
  }

  // --- Tabs ---

  const tabsOf = box => [...box.querySelectorAll('.terms-tab')]
  const memory = box => 'ichor-term:' + threadOf(box)
  function choose(box, tab, focus) {
    sessionStorage.setItem(memory(box), tab)
    sync(box)
    if (focus) inTab(box, tab)[0]?.screen.focus()
  }
  const inTab = (box, tab) => [...box.querySelectorAll(`.terms-page[data-tab="${CSS.escape(tab)}"] .screen`)].map(s => terms.get(s)).filter(Boolean)
  const openTab = box => box.querySelector('.terms-tab[aria-selected=true]')?.dataset.tab
  function step(box, by) {
    const tabs = tabsOf(box), at = tabs.findIndex(b => b.dataset.tab === openTab(box))
    if (tabs.length) choose(box, tabs[(at + by + tabs.length) % tabs.length].dataset.tab, true)
  }

  // The brain draws the tabs for everybody, and each window has another one open.
  function sync(box) {
    const tabs = tabsOf(box)
    let want = sessionStorage.getItem(memory(box))
    if (box.want && tabs.some(b => b.dataset.tab === box.want)) { want = box.want; sessionStorage.setItem(memory(box), want) }
    if (!tabs.some(b => b.dataset.tab === want)) want = tabs.at(-1)?.dataset.tab
    for (const b of tabs) {
      const on = b.dataset.tab === want
      const changed = b.getAttribute('aria-selected') !== String(on)
      if (changed) b.setAttribute('aria-selected', on)
      if (b.tabIndex !== (on ? 0 : -1)) b.tabIndex = on ? 0 : -1
      b.parentElement.classList.toggle('on', on)
      b.parentElement.classList.toggle('foreign', inTab(box, b.dataset.tab).some(t => !mine(t) && !consoleOf(t).dataset.action))
      if (changed && on) b.parentElement.scrollIntoView({block: 'nearest', inline: 'nearest'})
    }
    for (const page of box.querySelectorAll('.terms-page')) {
      const away = page.dataset.tab !== want
      if (page.hidden !== away) page.hidden = away
      page.classList.toggle('split', page.querySelectorAll('.console').length > 1)
    }
    for (const el of box.querySelectorAll('.console')) el.classList.toggle('watch', box.hasAttribute('data-reads') || el.dataset.owner !== box.dataset.me)
    for (const s of box.querySelectorAll('.screen')) {
      const t = terms.get(s)
      if (!t) attach(s)
      else if (t.end < 0 && shown(t) && !t.looked) begin(t)
    }
    if (box.want && want === box.want) {
      box.want = null
      const t = box.wantId && [...inTab(box, want)].find(x => x.id === box.wantId)
      ;(t || inTab(box, want)[0])?.screen.focus()
    }
  }
  function mount(box) {
    if (box.mounted) return
    box.mounted = true
    new MutationObserver(list => {
      // The lines of the screens change all the time and mean nothing here.
      if (list.some(m => !m.target.closest?.('.screen, [id^=feed-], .term-find'))) sync(box)
    }).observe(box, { childList: true, subtree: true, attributeFilter: ['hidden', 'aria-selected', 'data-busy'] })
    const keys = { copy: mac ? '⌘C' : 'Ctrl+Shift+C', paste: mac ? '⌘V' : 'Ctrl+V', all: mac ? '⌘A' : 'Ctrl+Shift+A' }
    for (const [what, id] of [['find', 'terminal.find'], ['right', 'terminal.split'], ['down', 'terminal.splitVertical']]) { const k = ichor.keys.of(id).at(mac ? 0 : -1); if (k) keys[what] = ichor.keys.label(k) }
    for (const b of box.querySelectorAll('[data-do]')) b.querySelector('kbd').textContent = keys[b.dataset.do] || ''
    sync(box)
    const asked = new URLSearchParams(location.search).get('panel') === 'terminal' || box.closest('#drawer')
    if (asked && box.dataset.focus !== 'off' && matchMedia('(pointer: fine)').matches) inTab(box, openTab(box) ?? '')[0]?.screen.focus()
  }
  function scan() { for (const box of boxes()) mount(box) }
  addEventListener('ichor-page', () => { drawer(); scan() })
  setInterval(() => {
    if (document.hidden) return
    for (const t of all()) {
      if (!shown(t) || consoleOf(t)?.querySelector('.term-lost')) continue
      // A subscription can miss the first frame, or get a blank first frame
      // and miss the last one when a short action finishes during a redraw.
      if (t.end < 0 || (!t.ended && consoleOf(t).classList.contains('ended'))) look(t, { first: 1 })
      else if (Date.now() - (t.looked || 0) > LOOK_MS) look(t)
    }
  }, 5000)
  document.addEventListener('visibilitychange', () => { if (!document.hidden) for (const t of all()) if (shown(t)) look(t) })

  // A new terminal, in a tab of its own or beside another one.
  async function fresh(box, more = {}) {
    try {
      const near = all().find(shown), r = await ask(box.dataset.terms + '/new', { ...(near ? measure(near) : {}), ...more })
      if (r.error) return toast(r.error)
      box.want = r.tab
      box.wantId = r.id
      sync(box)
      // The live connection of a drawer that has just opened can begin after the new terminal was drawn. Then it is asked for again.
      setTimeout(async () => {
        if (box.want !== r.tab || !box.isConnected || !box.closest('#drawer')) return
        document.getElementById('drawer').remove()
        await drawer(true)
      }, 1500)
    } catch (e) { toast(e.message) }
  }
  function mayClose(list) {
    const busy = list.filter(t => consoleOf(t)?.dataset.busy)
    return !busy.length || list[0].box.dataset.confirm === 'off' || confirm(`${busy.map(label).join(' and ')} still runs. End it?`)
  }
  function closeTab(tab) {
    const list = inTab(tab.closest('.terms-box'), tab.dataset.tab).filter(t => mine(t) || consoleOf(t).dataset.action)
    if (list.length && mayClose(list)) for (const t of list) closeOne(t)
  }
  function close(t) { if (mayClose([t])) closeOne(t) }
  function closeOne(t) {
    // Removing one split resizes the rest while their close requests are in flight.
    if (t.closing) return
    t.closing = true
    clearTimeout(t.later)
    ask(t.url + '/close', {}).catch(e => { t.closing = false; size(t); toast(e.message) })
  }

  document.addEventListener('click', e => {
    const at = e.target.closest?.('[data-c^="terminal."], [data-c="code.run"], [data-run^="/"]')
    if (!at) return
    const box = at.closest('.terms-box'), c = at.dataset.c
    // An action has an address there. The commands of the composer have a word, and are not meant here.
    if (at.dataset.run) { e.preventDefault(); return start(at.dataset.run) }
    if (c === 'code.run') {
      const text = at.closest('.code').querySelector('code').textContent
      const prompt = /^[$%] /m.test(text)
      return inDrawer(b => fresh(b, { run: prompt ? text.split('\n').filter(l => /^[$%] /.test(l)).map(l => l.slice(2)).join('\n') : text }))
    }
    if (!box) return
    const t = current?.box === box && shown(current) ? current : inTab(box, openTab(box) ?? '')[0]
    if (c === 'terminal.tab') choose(box, at.dataset.tab, true)
    else if (c === 'terminal.open') fresh(box)
    else if (c === 'terminal.close-tab') closeTab(at.parentElement.querySelector('.terms-tab'))
    else if (c === 'terminal.close') close(terms.get(at.closest('.console').querySelector('.screen')))
    else if (c === 'terminal.menu') menu(box, at.getBoundingClientRect().right, at.getBoundingClientRect().bottom, true)
    else if (at.dataset.do) {
      document.getElementById('term-menu').hidePopover()
      if (t) run(at.dataset.do, t)
    } else if (c === 'terminal.key' && t) {
      if (at.dataset.key === 'Control') hold(!held)
      else key(t, at.dataset.key)
      box.querySelector('.terms-keys input').focus()
    }
  })
  // The ports below the terminals, and on their own page.
  document.addEventListener('click', async e => {
    const open = e.target.closest?.('[data-port-open]'), copy = e.target.closest?.('[data-port-copy]')
    if (open) {
      const id = threadOf(open.closest('.terms-box')), answer = await post(`/browser/${id}/open`, { url: open.dataset.portOpen })
      if (answer.ok) ichor.visit(`/t/${id}?panel=browser`)
    }
    if (copy) {
      // Whoever opens the address needs it to exist.
      const answer = await post(copy.dataset.portShare, {})
      if (!answer.ok) return toast('Ichor did not take that. Reload the page.')
      await navigator.clipboard.writeText(copy.dataset.portCopy)
      toast('Copied the address.')
    }
  })
  document.addEventListener('auxclick', e => {
    const tab = e.button === 1 && e.target.closest?.('.terms-tab')
    if (!tab) return
    e.preventDefault()
    closeTab(tab)
  })
  document.addEventListener('mousedown', e => { if (e.button === 1 && e.target.closest?.('.terms-tab')) e.preventDefault() })
  document.addEventListener('keydown', e => {
    const tab = e.target.closest?.('.terms-tab')
    if (!tab || !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return
    e.preventDefault()
    const box = tab.closest('.terms-box'), tabs = tabsOf(box), at = tabs.indexOf(tab)
    const to = tabs[e.key === 'Home' ? 0 : e.key === 'End' ? tabs.length - 1 : (at + (e.key === 'ArrowLeft' ? -1 : 1) + tabs.length) % tabs.length]
    choose(box, to.dataset.tab)
    to.focus()
  })
  function menu(box, x, y, left) {
    const m = box.querySelector('#term-menu')
    m.showPopover()
    const r = m.getBoundingClientRect()
    m.style.cssText = `position-area:none;margin:0;inset:auto;left:${Math.max(6, Math.min(left ? x - r.width : x, innerWidth - r.width - 6))}px;top:${Math.max(6, Math.min(y, innerHeight - r.height - 6))}px`
  }
  document.addEventListener('contextmenu', e => {
    const t = terms.get(e.target.closest?.('.terms-box .screen'))
    // On a phone a long touch selects text.
    if (!t || (t.mouse && !e.shiftKey) || !matchMedia('(pointer: fine)').matches) return
    e.preventDefault()
    current = t
    menu(t.box, e.clientX, e.clientY)
  })

  // The field of a phone: each letter goes on at once.
  document.addEventListener('beforeinput', e => {
    const box = e.target.matches?.('.terms-keys input') && e.target.closest('.terms-box')
    if (!box || e.isComposing) return
    const t = inTab(box, openTab(box) ?? '').find(x => x === current) ?? inTab(box, openTab(box) ?? '')[0]
    if (!t) return
    if (e.inputType === 'deleteContentBackward' && !e.target.value) { e.preventDefault(); key(t, 'Backspace') }
  })
  document.addEventListener('input', e => {
    const box = e.target.matches?.('.terms-keys input') && e.target.closest('.terms-box')
    if (!box || e.isComposing) return
    const t = inTab(box, openTab(box) ?? '').find(x => x === current) ?? inTab(box, openTab(box) ?? '')[0], text = e.target.value
    if (!t || !text) return
    if (held && text.length === 1) key(t, text)
    else hand(t, { Text: { text } })
    e.target.value = ''
  })
  document.addEventListener('keydown', e => {
    const box = e.target.matches?.('.terms-keys input') && e.target.closest('.terms-box')
    if (!box || !KEYS.test(e.key) || (e.key === 'Backspace' && e.target.value)) return
    e.preventDefault()
    const t = inTab(box, openTab(box) ?? '').find(x => x === current) ?? inTab(box, openTab(box) ?? '')[0]
    if (t) key(t, e.key, e)
  })

  // --- The drawer below the chat ---

  const thread = () => document.querySelector('#main')?.dataset.view?.match(/^\/t\/([^/&]+)/)?.[1]
  const wanted = () => localStorage.getItem('ichor-drawer') === 'open'
  async function drawer(focus) {
    const id = thread(), main = document.querySelector('#main')
    let el = document.getElementById('drawer')
    // The same terminals are never in two places.
    if (!id || !wanted() || document.querySelector('#panel .terms-box')) {
      if (el) { el.remove(); ichor.connection.refresh() }
      return
    }
    if (el) return
    el = document.createElement('section')
    el.id = 'drawer'
    el.className = 'drawer'
    el.setAttribute('aria-label', 'Terminals')
    el.style.height = (Number(localStorage.getItem('ichor-drawer-height')) || 300) + 'px'
    el.innerHTML = '<div class="drawer-edge" role="separator" aria-orientation="horizontal" aria-label="Height of the terminals" tabindex="0" data-c="terminal.height"></div><button type="button" class="btn ghost icon drawer-close" data-c="terminal.hide" title="Hide" aria-label="Hide the terminals">×</button><div class="drawer-body"></div>'
    main.append(el)
    el.querySelector('.drawer-close').onclick = () => toggle()
    grip(el)
    const answer = await post(`/terminal/${id}/drawer`, {}).catch(() => null)
    if (!answer?.ok || !el.isConnected) return
    const html = await answer.text()
    if (!focus) el.querySelector('.drawer-body').dataset.quiet = ''
    el.querySelector('.drawer-body').innerHTML = html
    ichor.connection.refresh()
    for (const box of el.querySelectorAll('.terms-box')) { if (!focus) box.dataset.focus = 'off'; mount(box) }
    return el.querySelector('.terms-box')
  }
  async function toggle() {
    const composer = document.querySelector('#main #composer [name=text]')
    const here = document.querySelector('#panel .terms-box .screen')
    if (here) return here.contains(document.activeElement) ? composer?.focus() : here.focus()
    if (!thread()) return
    const open = !wanted()
    localStorage.setItem('ichor-drawer', open ? 'open' : 'closed')
    const box = await drawer(true)
    if (!open) composer?.focus()
    else if (box && !box.querySelector('.console')) box.querySelector('[data-c="terminal.open"]')?.focus()
  }
  // Calls `then` with the terminals of the thread, wherever they are.
  async function inDrawer(then) {
    let box = document.querySelector('.terms-box')
    if (!box) {
      localStorage.setItem('ichor-drawer', 'open')
      box = await drawer(true)
    }
    if (box) then(box)
    else toast('This thread is not on a server yet.')
  }
  function grip(el) {
    const edge = el.querySelector('.drawer-edge')
    const set = h => {
      h = Math.round(Math.max(140, Math.min(h, innerHeight * .75)))
      el.style.height = h + 'px'
      localStorage.setItem('ichor-drawer-height', h)
    }
    edge.onpointerdown = e => { edge.setPointerCapture(e.pointerId); edge.onpointermove = m => set(el.getBoundingClientRect().bottom - m.clientY) }
    edge.onpointerup = () => { edge.onpointermove = null }
    edge.onkeydown = e => {
      if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return
      e.preventDefault()
      set(el.offsetHeight + (e.key === 'ArrowUp' ? 24 : -24))
    }
  }
  // --- Actions of a project ---

  async function start(url) {
    for (const open of document.querySelectorAll(':popover-open')) open.hidePopover()
    try {
      const r = await ask(url, {})
      if (r.error) return toast(r.error)
      if (r.page) await ichor.visit(r.page)
      inDrawer(box => { box.want = r.tab; box.wantId = r.id; sync(box) })
    } catch (e) { toast(e.message) }
  }
  const PLAIN = ['Tab', 'Escape', 'Enter']
  addEventListener('keydown', e => {
    const field = e.target.closest?.('[data-shortcut]'), keys = ichor.keys.written(e)
    if (!keys || PLAIN.includes(e.key)) return
    if (!field) return
    e.preventDefault()
    field.value = e.key === 'Backspace' || e.key === 'Delete' ? '' : keys
    field.dispatchEvent(new Event('input', { bubbles: true }))
  }, true)

  // What `brain/commands.blood` calls `run:drawer`, `run:terminal:<what>` and `run:action:<address>`.
  const front = (box = [...boxes()].find(b => b.offsetParent)) => box && (current?.box === box && shown(current) ? current : inTab(box, openTab(box) ?? '')[0])
  ichor.commands.drawer = () => { toggle() }
  ichor.commands.drawer.can = () => !!thread()
  ichor.commands.terminal = what => {
    const t = front(), box = t?.box ?? [...boxes()].find(b => b.offsetParent)
    if (what === 'new') return inDrawer(b => fresh(b))
    if (!t) return false
    if (what === 'next' || what === 'previous') step(box, what === 'next' ? 1 : -1)
    else if (what === 'close') close(t)
    else run(what, t)
  }
  ichor.commands.terminal.can = what => what === 'new' ? !!thread() : !!front()
  ichor.commands.action = url => { start(url) }
  // The keys of an action are a command like any other, `script.<id>.run`. It works where the thread has the action.
  const script = id => document.querySelector(`[data-run$="/run/${CSS.escape(id)}"]`)
  ichor.commands.script = id => { start(script(id).dataset.run) }
  ichor.commands.script.can = id => !!script(id)

  window.ichor.drawer = toggle
  window.ichor.terminals = inDrawer
  drawer()
  scan()
})()
