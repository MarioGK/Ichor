// A key in pasted text is taken out before it is in the message. Each one waits above the text: keep it in the vault,
// paste it as it is, or leave it out. `/secret` asks for a value by hand. `brain/found_keys.blood` knows what a key is.
(() => {
  const form = () => document.getElementById('composer')
  const field = () => form()?.elements.text
  // Only words that can be a key are worth a question to the brain.
  const LIKELY = /-----BEGIN |[A-Za-z0-9_-]{16,}/
  let keys = [], number = 0
  const post = (url, fields) => fetch(url, { method: 'POST', body: new URLSearchParams(fields) }).then(r => r.ok ? r.json() : { error: 'Ichor did not take this.' }, () => ({ error: 'Ichor does not answer.' }))

  function insert(text) {
    const area = field()
    area.setRangeText(text, area.selectionStart, area.selectionEnd, 'end')
    if (area.localName === 'textarea') area.dispatchEvent(new Event('input', { bubbles: true }))
  }
  function swap(from, to) {
    const area = field(), at = area.value.indexOf(from)
    if (at < 0) return
    area.setRangeText(to, at, at + from.length, 'end')
    if (area.localName === 'textarea') area.dispatchEvent(new Event('input', { bubbles: true }))
  }

  let plainUntil = 0
  addEventListener('keydown', e => {
    plainUntil = (e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'v' ? performance.now() + 500 : 0
  }, true)
  addEventListener('paste', async e => {
    const area = field()
    if (!area || !area.contains(e.target) && e.target !== area) return
    const plain = performance.now() < plainUntil
    plainUntil = 0
    const text = e.clipboardData?.getData('text/plain') ?? ''
    // Copied from a message of Ichor, or the address of a thread. The composer knows these.
    if (e.clipboardData.types?.includes('application/x-ichor') || (text.startsWith(location.origin + '/t/th_') && !/\s/.test(text.trim()))) return
    if (!LIKELY.test(text) || text.length > 100000 || e.clipboardData.files.length) return
    if (plain) { e.preventDefault(); e.stopImmediatePropagation(); insert(text); return }
    const lines = text.split(/(\r?\n)/), publicLines = new Set()
    for (const [i, line] of lines.entries()) {
      if (/^\s*(?:export\s+)?(?:VITE_|NEXT_PUBLIC_|PUBLIC_|REACT_APP_|EXPO_PUBLIC_)[A-Za-z0-9_]+\s*=/.test(line)) publicLines.add(i)
    }
    e.preventDefault()
    e.stopImmediatePropagation()
    const said = await post('/keys/look', { text: lines.map((line, i) => publicLines.has(i) ? ' ' : line).join('') })
    if (field() !== area || !area.isConnected) return
    if (said.error) return insert(text)
    if (publicLines.size) {
      const result = said.text.split(/(\r?\n)/)
      if (result.length === lines.length) {
        for (const i of publicLines) result[i] = lines[i]
        said.text = result.join('')
      } else return insert(text)
    }
    for (const k of said.found) {
      const line = lines.find(l => l.includes(k.value))
      const label = line?.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z_0-9]{0,127})\s*=/)?.[1]
      if (label && !said.found.some(o => o.name === label)) {
        said.text = said.text.replaceAll(`[${k.name}]`, `[${label}]`)
        k.name = label
      }
    }
    // What the vault knows already has its name now, and nothing has to be decided.
    insert(said.text)
    for (const k of said.found) if (!keys.some(o => o.value === k.value)) keys.push({ id: ++number, name: k.name, first: k.name, value: k.value })
    draw()
  }, true)

  const button = (control, text, run, look = '') => {
    const b = document.createElement('button')
    b.type = 'button'
    b.className = 'btn ' + look
    b.dataset.c = control
    b.textContent = text
    b.onclick = run
    return b
  }
  function draw(problem) {
    const box = form()?.querySelector('#composer-notes')
    if (!box) return
    box.querySelector('.pasted-keys')?.remove()
    if (!keys.length) return
    const all = document.createElement('div')
    all.className = 'cnote pasted-keys'
    all.role = 'group'
    all.ariaLabel = 'Keys in your text'
    const head = document.createElement('div')
    head.className = 'line'
    const words = document.createElement('span')
    words.className = 'grow'
    words.textContent = keys.length === 1 ? 'There is a key in your text. The model would read it.' : `There are ${keys.length} keys in your text. The model would read them.`
    head.append(words)
    if (keys.length > 1) head.append(button('pasted.secure-all', 'Secure all', async () => { for (const k of [...keys]) if (!await secure(k)) break }, 'main'))
    all.append(head)
    for (const k of keys) {
      const row = document.createElement('div')
      row.className = 'line'
      const name = document.createElement('input')
      name.value = k.name
      name.dataset.c = 'pasted.name'
      name.ariaLabel = 'Name of the key'
      name.className = 'mono grow'
      name.spellcheck = false
      name.oninput = () => { swap(`[${k.name}]`, `[${name.value.trim()}]`); k.name = name.value.trim() }
      name.onkeydown = e => { if (e.key === 'Enter') { e.preventDefault(); secure(k) } }
      const value = document.createElement('code')
      value.hidden = true
      value.style.overflowWrap = 'anywhere'
      const view = button('pasted.view', 'Show', () => {
        value.hidden = !value.hidden
        value.textContent = value.hidden ? '' : k.value
        view.textContent = value.hidden ? 'Show' : 'Hide'
        view.setAttribute('aria-expanded', String(!value.hidden))
      }, 'ghost')
      row.append(name, view,
        button('pasted.secure', 'Secure key', () => secure(k), keys.length === 1 ? 'main' : ''),
        button('pasted.plain', 'Paste as is', () => { if (confirm('Put the full key in the draft? Sending it will put it in the conversation.')) { swap(`[${k.name}]`, k.value); allow(k.value); forget(k) } }, 'ghost'),
        button('pasted.remove', 'Remove', () => { swap(`[${k.name}]`, ''); forget(k) }, 'ghost'))
      all.append(row, value)
    }
    const wrong = document.createElement('div')
    wrong.className = 'wrong'
    wrong.role = 'alert'
    wrong.textContent = problem ?? ''
    all.append(wrong)
    box.append(all)
  }
  const forget = k => { keys = keys.filter(o => o !== k); draw() }
  async function secure(k) {
    if (keys.some(o => o !== k && o.name === k.name)) { draw(`Two keys have the name ${k.name}. Give one of them another name.`); return false }
    const said = await post('/keys/save', { name: k.name, value: k.value, thread: form().dataset.thread, bot: form().elements.bot?.value ?? '' })
    if (said.error) { draw(said.error); return false }
    forget(k)
    return true
  }
  // The brain looks for keys once more when the message comes. These are meant.
  function allow(value) {
    let meant = form().elements['as-is']
    if (!meant) {
      meant = document.createElement('input')
      meant.type = 'hidden'
      meant.name = 'as-is'
      form().append(meant)
    }
    meant.value += (meant.value ? '\n' : '') + value
  }
  addEventListener('submit', e => {
    if (e.target !== form() || !keys.length) return
    e.preventDefault()
    e.stopImmediatePropagation()
    draw('Decide about each key first.')
    form().querySelector('[data-c="pasted.name"]')?.focus()
  }, true)
  document.addEventListener('sent', () => { form()?.elements['as-is']?.remove() }, true)
  addEventListener('ichor-page', () => { keys = [] })

  // --- /secret ---

  ichor.slash.secret = () => {
    const box = document.getElementById('add-key')
    box.querySelector('form').reset()
    box.querySelector('.wrong').textContent = ''
    box.showPopover()
    box.querySelector('input').focus()
  }
  ichor.addKey = async button => {
    const box = button.closest('form'), name = box.elements.name.value.trim(), value = box.elements.value.value
    const said = await post('/keys/save', { name, value, thread: form()?.dataset.thread ?? '', bot: form()?.elements.bot?.value ?? '' })
    if (said.error) { box.querySelector('.wrong').textContent = said.error; return }
    box.reset()
    box.closest('[popover]').hidePopover()
    insert(`[${name}] `)
    field().focus()
  }
})()
