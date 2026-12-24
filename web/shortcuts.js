'use strict'
// The page Settings, Shortcuts: the search, the field that takes the pressed keys, and conditions without writing them.
{
  function filter() {
    const field = document.getElementById('keys-search'), list = document.getElementById('keys-list')
    if (!field || !list) return
    const words = field.value.toLowerCase().trim().split(/\s+/)
    for (const row of list.querySelectorAll('.key-row')) row.hidden = !words.every(w => row.dataset.find.includes(w))
    for (const group of list.querySelectorAll('.key-group')) group.hidden = !group.querySelector('.key-row:not([hidden])')
  }
  ichor.onMain((root, later) => {
    if (!root.querySelector('#keys-list')) return
    // The list is drawn again when a shortcut changes, also on another device.
    const changes = new MutationObserver(filter)
    changes.observe(root, { childList: true, subtree: true })
    later.push(() => changes.disconnect())
  })
  document.addEventListener('input', e => { if (e.target.id === 'keys-search') filter() })

  // --- Pressing keys ---

  let last = { at: 0, keys: '' }
  addEventListener('keydown', e => {
    const field = e.target
    if (!field.matches?.('.key-rule [data-catch-keys]') || (e.key === 'Tab' && !e.ctrlKey && !e.metaKey)) return
    e.preventDefault()
    e.stopImmediatePropagation()
    if (e.key === 'Backspace' && !e.ctrlKey && !e.metaKey && !e.altKey) { field.value = ''; last = { at: 0, keys: '' }; return clash(field) }
    const keys = ichor.keys.written(e)
    if (!keys || e.repeat) return
    const plain = k => !/(^|\+)(mod|ctrl|alt|meta)\+/.test(k) && k.length === 1
    // Two plain keys one after the other belong together, such as "g h".
    const both = plain(keys) && plain(last.keys) && field.value === last.keys && Date.now() - last.at < 1200
    field.value = both ? `${last.keys} ${keys}` : keys
    last = { at: Date.now(), keys }
    clash(field)
  }, true)
  document.addEventListener('input', e => { if (e.target.matches?.('.key-rule [data-catch-keys]')) clash(e.target) })

  // Says at once who has these keys already.
  async function clash(field) {
    const form = field.closest('form'), note = form.querySelector('.key-clash'), keys = field.value.trim()
    if (!keys) { note.textContent = ''; return }
    const command = new URLSearchParams(form.getAttribute('data-on:submit__prevent').match(/\?([^']+)/)[1]).get('command')
    const answer = await fetch('/settings/keys/clash?command=' + encodeURIComponent(command), { method: 'POST', body: new URLSearchParams({ key: keys, when: form.elements.when.value }) })
    if (!answer.ok || field.value.trim() !== keys) return
    const others = await answer.json()
    note.textContent = others ? `Also for ${others}. The one that was changed last wins.` : ''
  }

  // --- Conditions ---

  // "a && !b" as rows, or nothing when it has parentheses or both words.
  function rows(text) {
    if (!text.trim()) return { word: '&&', list: [] }
    const both = text.includes('&&'), either = text.includes('||')
    if (/[()]/.test(text) || (both && either)) return null
    const word = either ? '||' : '&&'
    const list = text.split(word).map(t => t.trim().match(/^(!?)\s*(\w+)$/))
    return list.every(Boolean) ? { word, list: list.map(m => ({ not: !!m[1], name: m[2] })) } : null
  }
  function choice(control, label, options, value, change) {
    const el = document.createElement('select')
    el.dataset.c = control
    el.setAttribute('aria-label', label)
    for (const [v, t] of options) el.add(new Option(t, v, false, v === value))
    el.addEventListener('change', () => change(el.value))
    return el
  }
  function build(box) {
    const text = box.closest('form').elements.when, now = rows(text.value), facts = JSON.parse(box.dataset.facts)
    // The lists stay while somebody goes through them with the arrow keys. Only another number of rows draws them again.
    const write = again => {
      text.value = now.list.map(r => (r.not ? '!' : '') + r.name).join(` ${now.word} `)
      if (again) build(box)
      clash(box.closest('form').elements.key)
    }
    box.replaceChildren()
    if (!now) { box.append('This condition has groups. Change it as text.'); return }
    if (now.list.length > 1) box.append(choice('keys.join', 'All or one', [['&&', 'All of these'], ['||', 'One of these']], now.word, v => { now.word = v; write() }))
    now.list.forEach((r, i) => {
      const line = document.createElement('div')
      line.className = 'when-line'
      const away = document.createElement('button')
      away.type = 'button'
      away.className = 'btn ghost'
      away.dataset.c = 'keys.drop'
      away.textContent = 'Remove'
      away.addEventListener('click', () => { now.list.splice(i, 1); write(true) })
      line.append(
        choice('keys.not', 'When or not', [['', 'When'], ['!', 'Not when']], r.not ? '!' : '', v => { r.not = !!v; write() }),
        choice('keys.fact', 'Condition', facts.map(f => [f.name, f.words]), r.name, v => { r.name = v; write() }), away)
      box.append(line)
    })
    const more = document.createElement('button')
    more.type = 'button'
    more.className = 'btn'
    more.dataset.c = 'keys.more'
    more.textContent = 'Add a condition'
    more.addEventListener('click', () => { now.list.push({ not: false, name: facts.find(f => !now.list.some(r => r.name === f.name)).name }); write(true) })
    box.append(more)
  }
  document.addEventListener('toggle', e => { if (e.target.matches?.('.key-when') && e.target.open) build(e.target.querySelector('.when-builder')) }, true)
  // While somebody writes, not when they leave the field: then the button that they press would move away.
  document.addEventListener('input', e => { if (e.target.matches?.('.key-when [name=when]')) build(e.target.closest('.key-when').querySelector('.when-builder')) })
}
