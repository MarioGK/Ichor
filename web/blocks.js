'use strict'
// What people do with the blocks of a written text: code, tables, diagrams, formulas, and any part of it that they select.
// The brain draws them. This only changes how they look here, and turns them into something to copy.
{
  const chat = ichor.chat

  // --- Code ---

  // The setting has the default, and the button turns one block around.
  chat.wrap = button => {
    const block = button.closest('.code'), on = getComputedStyle(block.querySelector('pre:not([hidden])')).whiteSpace.includes('wrap')
    block.dataset.lines = on ? 'long' : 'wrap'
    button.setAttribute('aria-pressed', !on)
  }
  chat.source = button => {
    const drawn = button.closest('.code').classList.toggle('as-source')
    button.firstElementChild.textContent = drawn ? 'Drawn' : 'Source'
  }
  const sourceOf = el => el.closest('.code').querySelector(':scope > .code-source code').textContent
  const send = (url, fields) => fetch(url, { method: 'POST', body: new URLSearchParams(fields) })
  chat.redraw = async (button, url) => {
    const block = button.closest('.code')
    const answer = await send(url, { text: sourceOf(button) })
    if (!answer.ok) return chat.toast('That did not work. Try again.')
    const page = new DOMParser().parseFromString(await answer.json(), 'text/html')
    block.replaceWith(page.body.firstElementChild)
    chat.toast('Tried again')
  }

  // A block becomes a file in the folder of the thread, open in the editor. The text is only in the editor until somebody
  // saves it, also when a file with this name is there already.
  const ENDING = { typescript: 'ts', javascript: 'js', python: 'py', rust: 'rs', bash: 'sh', shell: 'sh', zsh: 'sh', markdown: 'md', text: 'txt', yaml: 'yml', golang: 'go', ruby: 'rb', kotlin: 'kt', csharp: 'cs', html: 'html' }
  chat.edit = async button => {
    const thread = location.pathname.match(/^\/t\/([\w-]+)$/)?.[1], label = button.closest('.code-head').querySelector('span').textContent.trim(), text = sourceOf(button)
    if (!thread) return
    const named = /\.[A-Za-z0-9]{1,8}$/.test(label) && !/^\/|\.\./.test(label), name = named ? label : `snippet.${ENDING[label.toLowerCase()] ?? (/^[a-z0-9]{1,8}$/i.test(label) ? label.toLowerCase() : 'txt')}`
    // When it is there already, this says so and changes nothing.
    await send(`/shelf/t/${thread}/file?path=`, { name }).then(answer => answer.text()).catch(() => null)
    await ichor.visit(`/t/${thread}?panel=files&mode=edit&path=${encodeURIComponent(name)}`)
    for (let i = 0; i < 100; i++) {
      const area = document.querySelector('#panel .cm-content[data-c="files.text"]')
      if (area) {
        area.value = text
        area.dispatchEvent(new Event('input', { bubbles: true }))
        area.focus()
        return
      }
      await new Promise(done => setTimeout(done, 100))
    }
  }

  // --- A diagram that fills the window ---

  function floor() {
    let box = document.getElementById('large-view')
    if (box) return box
    box = document.createElement('div')
    box.id = 'large-view'
    box.className = 'large-view'
    box.popover = 'auto'
    box.setAttribute('role', 'dialog')
    box.setAttribute('aria-label', 'Diagram')
    box.innerHTML = `<div class="large-head"><button type="button" class="btn" data-c="large.out" aria-label="Smaller">−</button>
      <span class="num" role="status"></span><button type="button" class="btn" data-c="large.in" aria-label="Larger">+</button>
      <button type="button" class="btn" data-c="large.fit">Fit</button><span class="grow"></span>
      <button type="button" class="btn" data-c="large.close">Close</button></div><div class="large-floor" tabindex="0" aria-label="Move with the mouse or the arrow keys"></div>`
    document.querySelector('.app').append(box)
    const stage = box.querySelector('.large-floor')
    let at = { x: 0, y: 0, by: 1 }, hold = null
    const place = () => {
      const svg = stage.firstElementChild
      if (svg) svg.style.transform = `translate(${at.x}px, ${at.y}px) scale(${at.by})`
      box.querySelector('.num').textContent = `${Math.round(at.by * 100)}%`
    }
    // Keeps the point under the pointer where it is.
    const zoom = (factor, x = stage.clientWidth / 2, y = stage.clientHeight / 2) => {
      const by = Math.min(8, Math.max(.1, at.by * factor))
      at = { x: x - (x - at.x) * by / at.by, y: y - (y - at.y) * by / at.by, by }
      place()
    }
    box.fit = () => {
      const view = stage.firstElementChild.viewBox.baseVal
      const by = Math.min(stage.clientWidth / view.width, stage.clientHeight / view.height) * .95
      at = { x: (stage.clientWidth - view.width * by) / 2, y: (stage.clientHeight - view.height * by) / 2, by }
      place()
    }
    box.querySelector('[data-c="large.in"]').onclick = () => zoom(1.25)
    box.querySelector('[data-c="large.out"]').onclick = () => zoom(.8)
    box.querySelector('[data-c="large.fit"]').onclick = box.fit
    box.querySelector('[data-c="large.close"]').onclick = () => box.hidePopover()
    stage.addEventListener('wheel', e => { e.preventDefault(); const r = stage.getBoundingClientRect(); zoom(e.deltaY < 0 ? 1.1 : .9, e.clientX - r.left, e.clientY - r.top) }, { passive: false })
    stage.onpointerdown = e => { hold = { x: e.clientX - at.x, y: e.clientY - at.y }; stage.setPointerCapture(e.pointerId) }
    stage.onpointermove = e => { if (hold) { at.x = e.clientX - hold.x; at.y = e.clientY - hold.y; place() } }
    stage.onpointerup = stage.onpointercancel = () => { hold = null }
    stage.onkeydown = e => {
      const step = { ArrowLeft: [40, 0], ArrowRight: [-40, 0], ArrowUp: [0, 40], ArrowDown: [0, -40] }[e.key]
      if (step) { at.x += step[0]; at.y += step[1]; place() } else if (e.key === '+') zoom(1.25)
      else if (e.key === '-') zoom(.8)
      else return
      e.preventDefault()
    }
    return box
  }
  chat.large = button => {
    const box = floor(), svg = button.closest('.code').querySelector('.diagram svg').cloneNode(true)
    const view = svg.viewBox.baseVal
    svg.setAttribute('width', view.width)
    svg.setAttribute('height', view.height)
    box.querySelector('.large-floor').replaceChildren(svg)
    box.showPopover()
    box.fit()
    box.querySelector('.large-floor').focus()
  }

  // --- From the page back to Markdown ---

  const flat = text => text.replace(/\s+/g, ' ')
  const fence = text => { let f = '```'; while (text.includes(f)) f += '`'; return f }
  function inline(node) {
    if (node.nodeType === 3) return flat(node.data)
    if (node.nodeType !== 1 || node.matches('button, svg, .back')) return ''
    if (node.matches('.math, .tex-only')) return (node.dataset.tex ?? node.textContent).trim()
    const all = () => [...node.childNodes].map(inline).join('')
    const mark = sign => { const t = all(), s = t.trim(); return s ? t.replace(s, () => sign + s + sign) : t }
    switch (node.localName) {
      case 'br': return '\n'
      case 'strong': case 'b': return mark('**')
      case 'em': case 'i': return mark('*')
      case 'del': case 's': return mark('~~')
      case 'code': { const t = node.textContent, f = t.includes('`') ? '``' : '`'; return f + t + f }
      case 'a': { const t = all(); return node.closest('.fnref') ? `[^${t}]` : t.trim() ? `[${t}](${node.getAttribute('href')})` : '' }
      case 'img': return `![${node.alt}](${node.getAttribute('src')})`
      case 'input': return node.checked ? '[x]' : '[ ]'
      case 'kbd': case 'sub': case 'sup': case 'mark': case 'u': case 'ins': return `<${node.localName}>${all()}</${node.localName}>`
      default: return all()
    }
  }
  const BLOCKS = 'p, div, ul, ol, li, pre, blockquote, table, h1, h2, h3, h4, h5, h6, hr, details, section, article'
  function blocks(parent) {
    const out = []
    let line = ''
    const end = () => { if (line.trim()) out.push(line.trim()); line = '' }
    for (const node of parent.childNodes) {
      const block = node.nodeType === 1 && node.matches(BLOCKS)
      if (!block) { line += inline(node); continue }
      end()
      const text = block1(node)
      if (text) out.push(text)
    }
    end()
    return out
  }
  function block1(node) {
    if (node.matches('.msg-acts, .code-head, .alert-title, [hidden]:not(.code-source), .turn-cost')) return ''
    if (node.matches('.math')) return node.dataset.tex.trim()
    if (node.matches('.code')) {
      const code = node.querySelector(':scope > .code-source code')?.textContent ?? node.textContent
      const name = node.querySelector('.code-head > span')?.textContent ?? ''
      const f = fence(code)
      return `${f}${name === 'text' ? '' : name === 'diagram' ? 'mermaid' : name === 'Markdown' ? 'markdown' : name}\n${code.replace(/\n$/, '')}\n${f}`
    }
    if (node.matches('.alert')) return `[!${node.classList[1].toUpperCase()}]\n${blocks(node).join('\n\n')}`.replace(/^/gm, '> ')
    switch (node.localName) {
      case 'p': return inline(node).trim()
      case 'h1': case 'h2': case 'h3': case 'h4': case 'h5': case 'h6': return `${'#'.repeat(Number(node.localName[1]))} ${inline(node).trim()}`
      case 'hr': return '---'
      case 'pre': return `\`\`\`\n${node.textContent}\n\`\`\``
      case 'blockquote': return blocks(node).join('\n\n').replace(/^/gm, '> ')
      case 'table': return tableMarkdown(rows(node))
      case 'ul': case 'ol': {
        const first = Number(node.getAttribute('start') ?? 1)
        return [...node.children].filter(e => e.localName === 'li').map((li, i) => {
          const sign = node.localName === 'ol' ? `${first + i}. ` : '- '
          return sign + blocks(li).join('\n').replace(/\n(?=.)/g, '\n' + ' '.repeat(sign.length))
        }).join('\n')
      }
      default: return blocks(node).join('\n\n')
    }
  }
  chat.markdown = parent => blocks(parent).join('\n\n')

  // The page without what only the page needs. A formula stays what somebody wrote.
  function clean(parent) {
    const copy = parent.cloneNode(true)
    for (const el of copy.querySelectorAll('button, svg, .code-head, .msg-acts, .back, .alert-title, pre[hidden]')) el.remove()
    for (const el of copy.querySelectorAll('.math')) el.replaceWith(el.dataset.tex)
    for (const el of copy.querySelectorAll('*')) for (const a of [...el.attributes]) if (!['href', 'src', 'alt', 'colspan', 'rowspan', 'start', 'checked', 'type'].includes(a.name)) el.removeAttribute(a.name)
    const box = document.createElement('div')
    box.append(copy)
    return box.innerHTML
  }

  // A part of an answer goes to the clipboard as Markdown, and as HTML for a document.
  document.addEventListener('copy', e => {
    const chosen = getSelection()
    if (!chosen.rangeCount || chosen.isCollapsed || e.target.closest?.('input, textarea')) return
    const range = chosen.getRangeAt(0)
    const near = range.commonAncestorContainer.nodeType === 1 ? range.commonAncestorContainer : range.commonAncestorContainer.parentElement
    // Code is copied as it is.
    if (near.closest('pre, code') || !(near.closest('.md') || near.querySelector?.('.md'))) return
    const part = range.cloneContents()
    // `composer.js` copies a message with chips and files, so that they go along.
    if (part.querySelector('.chp, [data-file]')) return
    const text = chat.markdown(part)
    if (!text) return
    // A piece of a list or a table has lost what was around it.
    e.clipboardData.setData('text/plain', text)
    e.clipboardData.setData('text/html', clean(part))
    e.preventDefault()
  })

  // --- Tables ---

  const rows = table => [...table.rows].map(row => [...row.cells].map(cell => inline(cell).trim()))
  function tableMarkdown(all) {
    if (!all.length) return ''
    const line = cells => `| ${cells.map(c => c.replace(/\n/g, '<br>').replace(/\|/g, '\\|')).join(' | ')} |`
    return [line(all[0]), line(all[0].map(() => '---')), ...all.slice(1).map(line)].join('\n')
  }
  const words = table => [...table.rows].map(row => [...row.cells].map(cell => { const c = cell.cloneNode(true); for (const m of c.querySelectorAll('.math')) m.replaceWith(m.dataset.tex); return flat(c.textContent).trim() }))
  // A spreadsheet runs what begins like a formula. A quote in front makes it text.
  const csv = all => all.map(row => row.map(c => { const t = /^[=+\-@\t]/.test(c) && isNaN(Number(c)) ? `'${c}` : c; return /[",\n]/.test(t) ? `"${t.replaceAll('"', '""')}"` : t }).join(',')).join('\r\n')
  // Chat apps have no tables. Columns of the same width in a block of code read like one.
  function lined(all) {
    const wide = all[0].map((_, i) => Math.max(...all.map(r => [...(r[i] ?? '')].length)))
    const line = r => r.map((c, i) => c + ' '.repeat(wide[i] - [...c].length)).join('  ').trimEnd()
    return ['```', line(all[0]), wide.map(n => '─'.repeat(n)).join('  '), ...all.slice(1).map(line), '```'].join('\n')
  }
  function picture(all) {
    const css = getComputedStyle(document.body), color = name => { const e = document.createElement('i'); e.style.color = `var(${name})`; document.body.append(e); const c = getComputedStyle(e).color; e.remove(); return c }
    const canvas = document.createElement('canvas'), pen = canvas.getContext('2d'), font = `14px ${css.fontFamily}`
    pen.font = font
    const wide = all[0].map((_, i) => Math.min(420, Math.max(...all.map(r => pen.measureText(r[i] ?? '').width))) + 24), high = 34
    const w = wide.reduce((a, b) => a + b, 0) + 2, h = all.length * high + 2, scale = 2
    canvas.width = w * scale
    canvas.height = h * scale
    pen.scale(scale, scale)
    pen.font = font
    pen.textBaseline = 'middle'
    pen.fillStyle = color('--bg')
    pen.fillRect(0, 0, w, h)
    pen.fillStyle = color('--card')
    pen.fillRect(0, 0, w, high)
    all.forEach((row, y) => {
      let x = 1
      pen.fillStyle = color(y ? '--text' : '--muted')
      row.forEach((c, i) => { pen.fillText(c, x + 12, y * high + high / 2 + 1, wide[i] - 24); x += wide[i] })
      pen.fillStyle = color('--line')
      pen.fillRect(0, (y + 1) * high, w, 1)
    })
    return new Promise(done => canvas.toBlob(done, 'image/png'))
  }
  let table = null
  document.addEventListener('click', e => {
    const button = e.target.closest?.('[data-c="table.copy"]')
    if (button) table = button.closest('.md-table').querySelector('table')
  }, true)
  chat.table = async (kind) => {
    document.getElementById('table-menu').hidePopover()
    const text = (type, words) => ({ [type]: new Blob([words], { type }) })
    const html = clean(table)
    const item = {
      markdown: () => text('text/plain', tableMarkdown(rows(table))),
      csv: () => text('text/plain', csv(words(table))),
      html: () => ({ ...text('text/plain', html), ...text('text/html', html) }),
      chat: () => text('text/plain', lined(words(table))),
      png: () => ({ 'image/png': picture(words(table)) }),
    }[kind]()
    try { await navigator.clipboard.write([new ClipboardItem(item)]); chat.toast('Table copied') } catch (error) { console.warn(error); chat.toast('That did not work. Try again.') }
  }

  // Shows on which sides a wide table goes on.
  function edges(box) {
    const left = box.scrollLeft > 2, right = box.scrollLeft + box.clientWidth < box.scrollWidth - 2
    box.dataset.more = left && right ? 'both' : left ? 'left' : right ? 'right' : ''
  }
  document.addEventListener('scroll', e => { if (e.target.classList?.contains('md-scroll')) edges(e.target) }, true)
  const sizes = new ResizeObserver(list => { for (const x of list) edges(x.target.closest('.md-scroll')) })
  const seen = new WeakSet()
  function tables() { for (const box of document.querySelectorAll('.md-scroll')) if (!seen.has(box)) { seen.add(box); sizes.observe(box); sizes.observe(box.firstElementChild); edges(box) } }
  new MutationObserver(tables).observe(document.body, { childList: true, subtree: true })
  tables()
}
