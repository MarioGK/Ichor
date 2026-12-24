'use strict'
// Commands and shortcuts. The list is `brain/commands.blood`; it comes with the page in `#commands` and changes on every
// device when somebody changes a shortcut. What a command does is explained there.
//
// Another script adds a function with `noe.commands.name = (argument, event) => …` for the act `run:name:argument`.
// It returns false when it can do nothing right now. `name.can = argument => …` says that without doing it.
{
  const byId = id => document.getElementById(id)
  const mac = /mac|iphone|ipad|ipod/i.test(navigator.userAgentData?.platform || navigator.platform || '')
  const app = matchMedia('(display-mode: standalone)').matches || navigator.standalone === true
  const seen = el => !!el && el.checkVisibility({ visibilityProperty: true })
  const EDITABLE = 'input:not([type=checkbox], [type=radio], [type=button]), textarea, select, [contenteditable=""], [contenteditable=true], [contenteditable=plaintext-only]'

  // --- The list ---

  let text = '', acts = new Map(), rules = []
  function read() {
    const now = byId('commands')?.dataset.list ?? ''
    if (now === text) return
    text = now
    const list = now ? JSON.parse(now) : { commands: [], rules: [] }
    acts = new Map(list.commands.map(c => [c.id, c]))
    rules = list.rules.map(r => ({ ...r, steps: parse(r.key), test: condition(r.when) })).filter(r => r.steps && r.test && acts.has(r.command))
  }

  // --- Keys ---

  const PLAIN = { '!': '1', '@': '2', '#': '3', $: '4', '%': '5', '^': '6', '&': '7', '*': '8', '(': '9', ')': '0', '~': '`', _: '-', '+': '=', '{': '[', '}': ']', '|': '\\', ':': ';', '"': "'", '<': ',', '>': '.', '?': '/' }
  const CODES = { BracketLeft: '[', BracketRight: ']', Comma: ',', Period: '.', Slash: '/', Semicolon: ';', Quote: "'", Backquote: '`', Minus: '-', Equal: '=', Backslash: '\\' }
  const HELD = ['Shift', 'Control', 'Alt', 'Meta', 'AltGraph', 'CapsLock', 'Fn']

  // "mod+shift+s" or "g h" as one or two steps, or nothing.
  function parse(keys) {
    const steps = keys.trim().toLowerCase().split(/\s+/).map(step => {
      const out = { ctrl: false, meta: false, alt: false, shift: false, key: '' }
      const parts = step === '+' ? ['+'] : step.endsWith('++') ? [...step.slice(0, -2).split('+'), '+'] : step.split('+')
      for (const p of parts) {
        if (p === 'mod') out[mac ? 'meta' : 'ctrl'] = true
        else if (p === 'ctrl' || p === 'control') out.ctrl = true
        else if (p === 'cmd' || p === 'meta') out.meta = true
        else if (p === 'alt' || p === 'option') out.alt = true
        else if (p === 'shift') out.shift = true
        else if (p && !out.key) out.key = p === 'esc' ? 'escape' : p
        else return null
      }
      // A sign such as "?" needs Shift on some keyboards and not on others.
      out.sign = out.key in PLAIN && !out.shift
      return out.key ? out : null
    })
    return steps.length <= 2 && steps.every(Boolean) ? steps : null
  }

  // The names of the pressed key: its character, and its place on the keyboard when the character is not of this alphabet
  // (Cyrillic), or was changed by Option or Shift.
  function names(e) {
    const key = e.key === ' ' ? 'space' : e.key.toLowerCase(), out = new Set([key])
    const place = /^Key[A-Z]$/.test(e.code) ? e.code[3].toLowerCase() : /^(Digit|Numpad)\d$/.test(e.code) ? e.code.at(-1) : CODES[e.code]
    const latin = /^[a-z]$/.test(key)
    if (e.shiftKey && PLAIN[key]) out.add(PLAIN[key])
    if (place && !latin && (e.altKey || e.shiftKey || !/^[\x21-\x7e]$/.test(key))) out.add(place)
    return out
  }
  function fits(step, e, have = names(e)) {
    if (!have.has(step.key)) return false
    // Signs that are the character itself, such as "?", do not care about Shift.
    if (step.sign && e.key.toLowerCase() === step.key) return e.ctrlKey === step.ctrl && e.metaKey === step.meta && e.altKey === step.alt
    return e.ctrlKey === step.ctrl && e.metaKey === step.meta && e.altKey === step.alt && e.shiftKey === step.shift
  }
  // The pressed keys as they are written in a rule, for the page with shortcuts.
  function written(e) {
    if (HELD.includes(e.key)) return ''
    const have = [...names(e)], key = have.at(-1)
    const held = []
    if (mac ? e.metaKey : e.ctrlKey) held.push('mod')
    if (mac && e.ctrlKey) held.push('ctrl')
    if (!mac && e.metaKey) held.push('meta')
    if (e.altKey) held.push('alt')
    if (e.shiftKey && !(e.key === '?' && !held.length)) held.push('shift')
    return [...held, e.key === '?' && !held.length ? '?' : key].join('+')
  }
  const MAC = { mod: '⌘', cmd: '⌘', meta: '⌘', ctrl: '⌃', control: '⌃', alt: '⌥', option: '⌥', shift: '⇧' }
  const WORDS = { mod: 'Ctrl', ctrl: 'Ctrl', control: 'Ctrl', cmd: 'Cmd', meta: 'Cmd', alt: 'Alt', option: 'Alt', shift: 'Shift', arrowup: '↑', arrowdown: '↓', arrowleft: '←', arrowright: '→', escape: 'Esc', enter: 'Enter', tab: 'Tab', space: 'Space', backspace: 'Backspace', delete: 'Delete' }
  const label = keys => keys.split(' ').map(step => {
    const parts = step.endsWith('++') ? [...step.slice(0, -2).split('+'), '+'] : step === '+' ? ['+'] : step.split('+')
    return parts.map(p => (mac && MAC[p]) || WORDS[p] || p.toUpperCase()).join(mac ? '' : '+')
  }).join(' ')

  // --- Conditions ---

  const focus = css => !!document.activeElement?.closest(css)
  const box = () => document.querySelector('#composer [name=text]')
  const facts = {
    terminalFocus: () => focus('[data-terminal], .terms .screen'),
    terminalOpen: () => seen(document.querySelector('[data-terminal], .terms .console')),
    previewFocus: () => focus('.browser-page, .browser-view, #browser'),
    previewOpen: () => seen(document.querySelector('#panel .browser-page, #panel #browser')),
    rightPanelOpen: () => seen(byId('panel')),
    fileFocus: () => !!noe.fileFocus?.(),
    modelPickerOpen: () => seen(document.querySelector('[data-picker=model]:popover-open')),
    paletteOpen: () => !!byId('palette')?.matches(':popover-open'),
    usagePageOpen: () => location.pathname === '/settings/usage',
    settingsOpen: () => byId('main')?.dataset.area === '/settings',
    threadOpen: () => location.pathname.startsWith('/t/'),
    draftThreadRoute: () => !!byId('composer')?.dataset.draft?.startsWith('draft::'),
    composerFocus: () => !!box() && document.activeElement === box(),
    composerEmpty: () => !!box() && !box().value && !document.querySelector('#images > *'),
    questionOpen: () => seen(document.querySelector('form.questions')),
    turnRunning: () => !!document.querySelector('[data-c="thread.stop"]'),
    editableFocus: () => focus(EDITABLE),
    isMac: () => mac,
    isWeb: () => !app,
    isDesktop: () => app,
    true: () => true,
    false: () => false,
  }
  // A condition such as "!a && (b || c)" as a function, or nothing when it cannot be read.
  function condition(text) {
    const words = text.match(/&&|\|\||[!()]|[A-Za-z][\w.]*|\S/g) ?? []
    let at = 0
    const either = () => { let a = both(); while (a && words[at] === '||') { at++; const l = a, r = both(); a = r && (() => l() || r()) } return a }
    const both = () => { let a = one(); while (a && words[at] === '&&') { at++; const l = a, r = one(); a = r && (() => l() && r()) } return a }
    const one = () => {
      const w = words[at++]
      if (w === '!') { const x = one(); return x && (() => !x()) }
      if (w === '(') { const x = either(); return words[at++] === ')' ? x : null }
      return w && /^[A-Za-z]/.test(w) ? () => !!facts[w]?.() : null
    }
    if (!words.length) return () => true
    const all = either()
    return all && at === words.length ? all : null
  }

  // --- Doing ---

  const find = name => {
    const all = [...document.querySelectorAll(`[data-c="${CSS.escape(name)}"]`)].filter(el => !el.disabled && el.getAttribute('aria-disabled') !== 'true')
    if (name === 'toast.undo') all.reverse()
    return all.find(seen) ?? all[0]
  }
  const functions = {}
  // One act: whether it is possible, or doing it.
  function one(act, event, only) {
    const cut = act.indexOf(':'), kind = act.slice(0, cut), what = act.slice(cut + 1)
    if (kind === 'go') return only || (noe.visit(what), true)
    if (kind === 'post') return only || (send(what), true)
    if (kind === 'menu') return only || (noe.palette?.('', what), true)
    if (kind === 'click') {
      const el = find(what)
      if (!el) return false
      if (!only) el.click()
      return true
    }
    if (kind === 'show') {
      const el = find(what)
      if (!seen(el)) return false
      if (!only) {
        el.focus()
        if (el.localName === 'select') { try { el.showPicker() } catch {} } else if (el.localName === 'button' || el.localName === 'summary') el.click()
        else el.select?.()
      }
      return true
    }
    if (kind === 'panel') {
      if (!document.querySelector('a#panel-toggle')) return false
      // A tab keeps its last view, so its address may also name a commit or file.
      const open = document.querySelector(`#panel [data-c="panel.${CSS.escape(what)}"][aria-current=page]`)
      return only || (noe.visit(seen(open) ? '?panel=off' : '?panel=' + what), true)
    }
    if (kind === 'run') {
      const [name] = what.split(':', 1), rest = what.slice(name.length + 1), f = functions[name]
      if (!f || f.can?.(rest) === false) return false
      return only || f(rest, event) !== false
    }
    return false
  }
  async function send(to) {
    const answer = await fetch(to, { method: 'POST', body: new URLSearchParams() })
    if (!answer.ok) return
    const html = await answer.text()
    if (html) byId('toasts').insertAdjacentHTML('beforeend', html)
  }
  const act = (text, event, only) => text.split(' or ').some(a => one(a, event, only))
  const can = id => { read(); return acts.has(id) && act(acts.get(id).act, null, true) }
  const run = (id, event) => { read(); return acts.has(id) && act(acts.get(id).act, event) }
  // The keys of a command that work somewhere, the last one first, as the brain wrote them.
  const keysOf = id => { read(); return rules.filter(r => r.command === id && r.when !== 'false').map(r => r.key) }

  // The browser takes these for itself, unless Noe is installed as an app.
  const TAKEN = ['mod+n', 'mod+t', 'mod+w', 'mod+shift+n', 'mod+shift+t', 'mod+shift+w', 'ctrl+tab', 'ctrl+shift+tab']
  const best = id => { const all = keysOf(id); return (app ? null : all.find(k => !TAKEN.includes(k))) ?? all[0] }

  let chord = null, waiting = 0
  function hint(step) {
    clearTimeout(waiting)
    byId('chord')?.remove()
    chord = step
    if (!step) return
    const el = document.createElement('div')
    el.id = 'chord'
    el.setAttribute('role', 'status')
    const kbd = document.createElement('kbd')
    kbd.textContent = label(step)
    el.append(kbd, ' then…')
    document.body.append(el)
    waiting = setTimeout(hint, 1200, null)
  }

  addEventListener('keydown', e => {
    if (e.defaultPrevented || e.isComposing || e.keyCode === 229 || HELD.includes(e.key) || e.getModifierState?.('AltGraph')) return
    if (e.target.closest?.('[data-catch-keys]')) return
    // A part that is open right now, such as the list of recent threads, takes its keys first.
    if (noe.early.some(f => f(e))) { e.preventDefault(); e.stopImmediatePropagation(); return }
    read()
    const have = names(e), typing = facts.editableFocus() || facts.terminalFocus() || facts.previewFocus()
    const open = document.querySelector(':popover-open, dialog[open]'), palette = facts.paletteOpen()
    const second = chord
    hint(null)
    for (let i = rules.length - 1; i >= 0; i--) {
      const r = rules[i], step = r.steps[0]
      // While a dialog or menu is open its own keys count, and only the palette is still there.
      if (open && !(palette ? r.command === 'commandPalette.toggle' : r.command.startsWith('commandPalette') || r.command.startsWith('modelPicker.'))) continue
      const plain = !step.ctrl && !step.meta && !step.alt && !/^(f\d+|escape)$/.test(step.key)
      if (plain && typing) continue
      if (r.steps.length === 2 ? r.steps[0].key !== second || !fits(r.steps[1], e, have) : !fits(step, e, have)) continue
      if (!r.test() || !can(r.command)) continue
      if (e.repeat && !/next|previous|zoom|Effort|focus/i.test(r.command)) { e.preventDefault(); return }
      if (!run(r.command, e)) continue
      e.preventDefault()
      e.stopImmediatePropagation()
      return
    }
    // The first key of two. It still does its normal work, because nobody types into a field here.
    if (!typing && !open && !e.repeat && !second) {
      const first = rules.find(r => r.steps.length === 2 && fits(r.steps[0], e, have) && r.test())
      if (first) hint(first.steps[0].key)
    }
  }, true)

  // --- Hints on buttons ---

  // Each control says its keys. This happens once after the brain has drawn something, never while somebody uses it.
  let hinted = ''
  function hints() {
    read()
    const all = new Map()
    for (const [id, c] of acts) {
      const keys = [...new Set([best(id), ...keysOf(id)])].filter(Boolean)
      if (!keys.length) continue
      for (const a of c.act.split(' or ')) {
        const name = /^(click|show):/.test(a) ? a.slice(a.indexOf(':') + 1) : a.startsWith('panel:') ? a.replace(':', '.') : { 'run:palette': 'palette.open', 'run:new': 'side.new' }[a]
        if (name && !all.has(name)) all.set(name, keys)
      }
    }
    for (const el of document.querySelectorAll('[data-c]')) {
      const keys = all.get(el.dataset.c)
      if (el.dataset.keys && (!keys || hinted !== text)) {
        el.title = el.title.replace(/ \([^()]*\)$/, '')
        el.removeAttribute('aria-keyshortcuts')
        delete el.dataset.keys
      }
      if (!keys || el.dataset.keys) continue
      el.dataset.keys = keys[0]
      el.setAttribute('aria-keyshortcuts', keys.map(k => k.replace('mod', mac ? 'Meta' : 'Control')).join(' '))
      el.title = `${el.title || el.getAttribute('aria-label') || el.textContent.trim()} (${label(keys[0])})`
    }
    hinted = text
  }
  let planned = 0
  const plan = () => { if (!planned) planned = setTimeout(() => { planned = 0; hints() }, 150) }
  new MutationObserver(plan).observe(document.documentElement, { childList: true, subtree: true, attributeFilter: ['data-list'] })
  plan()
  // The keys that the brain wrote have the names of a PC.
  if (mac) {
    const paint = () => { for (const k of document.querySelectorAll('kbd[data-keys]:not([data-mac])')) { k.dataset.mac = ''; k.textContent = label(k.dataset.keys) } }
    new MutationObserver(paint).observe(document.documentElement, { childList: true, subtree: true })
    paint()
  }

  noe.commands = functions
  // A part of the main page that a script adds: now, and on each page that comes. `noe.js` has started the first page already.
  noe.onMain = f => {
    noe.features.main.push(f)
    if (byId('main')) f(byId('main'), ending.main)
  }
  noe.early = []
  noe.run = run
  noe.can = can
  noe.act = act
  noe.keys = { of: keysOf, best, label, written, parse, condition, facts, mac, app, first: id => { read(); return rules.filter(r => r.command === id && r.steps.length === 1 && r.test()).map(r => r.steps[0]) }, fits }

  // --- What the list calls `run:` ---

  functions.back = () => history.back()
  functions.forward = () => history.forward()
  functions.new = () => {
    const project = byId('main')?.dataset.project
    noe.visit(project ? '/p/' + project : '/')
  }
  // The pull request of the open thread, as `#12` and its address.
  const pull = () => byId('thread-state')?.dataset.pull?.split(' ') ?? ['']
  functions.copyLink = async () => {
    const [number, url] = pull()
    await navigator.clipboard.writeText(number && url ? url : location.origin + location.pathname)
    noe.say(number && url ? `Link of ${number} copied.` : 'Link copied.')
  }
  functions.copyPull = async () => {
    await navigator.clipboard.writeText(pull()[0])
    noe.say(`${pull()[0]} copied.`)
  }
  functions.copyPull.can = () => !!pull()[0]
  functions.popout = () => {
    const id = location.pathname.match(/^\/t\/([\w-]+)/)?.[1]
    if (!id) return false
    window.open(location.pathname, 'noe-' + id, 'popup,width=760,height=900')
  }
  functions.popout.can = () => location.pathname.startsWith('/t/')
  // `sidebar` is in `side.js`, with the width of the menu.
  noe.say = words => {
    const note = document.createElement('div')
    note.className = 'toast'
    note.textContent = words
    byId('toasts')?.append(note)
  }

  // The threads and projects of the menu, in its order.
  const places = start => [...new Map([...document.querySelectorAll(`#side a[href^="${start}"]`)].filter(a => a.getAttribute('href').length > start.length).map(a => [a.getAttribute('href'), a])).keys()]
  function step(start, by) {
    const all = places(start), at = all.findIndex(to => location.pathname === to)
    if (!all.length) return false
    noe.visit(all[at < 0 ? (by > 0 ? 0 : all.length - 1) : (at + by + all.length) % all.length])
  }
  function jump(start, n) {
    const to = places(start)[n - 1]
    if (!to) return false
    noe.visit(to)
  }
  functions.thread = by => step('/t/', +by)
  functions.project = by => step('/p/', +by)
  functions.projectJump = n => jump('/p/', +n)
}
