// Permission in the composer, and questions of a running turn. The brain draws all questions of a request at once. Here
// they come one after the other, and what is chosen or written stays until it is sent.
(() => {
  const forms = () => [...document.querySelectorAll('form.questions')]
  const steps = form => [...form.querySelectorAll('.question')]
  const at = form => Number(form.dataset.at ?? 0)

  function show(form, step, focus) {
    const all = steps(form)
    step = Math.max(0, Math.min(step, all.length - 1))
    form.dataset.at = step
    all.forEach((e, i) => { e.hidden = i !== step })
    const last = step === all.length - 1
    const back = form.querySelector('[data-c="question.back"]'), next = form.querySelector('[data-c="question.next"]')
    if (back) back.hidden = step === 0
    if (next) next.hidden = last
    form.querySelector('[data-c="question.send"]').hidden = !last
    if (focus) all[step].querySelector('input, textarea')?.focus({ preventScroll: true })
  }
  const answered = step => step.querySelector('input:checked, .chip') || step.querySelector('textarea')?.value.trim()
  // A single choice goes on by itself, a moment later so that people see what they chose.
  function goOn(form) {
    if (at(form) < steps(form).length - 1) show(form, at(form) + 1, true)
    else if (steps(form).every(answered)) form.requestSubmit()
    else show(form, steps(form).findIndex(e => !answered(e)), true)
  }
  noe.question = (button, by) => show(button.closest('form'), at(button.closest('form')) + by, true)

  const chosen = input => {
    const form = input.form
    clearTimeout(form.waits)
    if (input.type === 'radio') form.waits = setTimeout(() => { if (form.isConnected) goOn(form) }, 200)
  }
  // The arrow keys also move the choice of a list, so only a click or a number answers.
  document.addEventListener('click', e => {
    const input = e.target
    if (input.matches?.('form.questions input[type=radio]') && e.detail > 0) chosen(input)
  })

  // 1 to 9 choose an option, and with Alt also from the field for an own answer.
  addEventListener('keydown', e => {
    const digit = e.code.match(/^(?:Digit|Numpad)([1-9])$/)?.[1]
    if (digit && !e.ctrlKey && !e.metaKey && !e.shiftKey && !e.isComposing) {
      const writing = e.target.matches?.('noe-editor, textarea, select, [contenteditable], input:not([type=radio], [type=checkbox])')
      const own = e.target.closest?.('form.questions')
      const form = own ?? (e.target.closest?.('#asks') || !writing ? forms()[0] : null)
      if (!form || (writing && !(own && e.altKey)) || document.querySelector(':popover-open')) return
      const input = steps(form)[at(form)].querySelectorAll('.choice input')[digit - 1]
      if (!input) return
      e.preventDefault()
      input.checked = input.type === 'radio' || !input.checked
      input.focus({ preventScroll: true })
      input.dispatchEvent(new Event('change', { bubbles: true }))
      chosen(input)
    }
  })

  // What the provider of the chosen model makes of each mode. One that it lacks becomes asking first.
  function modes(form) {
    const menu = form?.querySelector('[name=mode]')
    if (!menu) return
    // Bots always have full permission, so there is nothing to choose for them.
    menu.closest('.mode-choice').hidden = !!form.elements.bot?.value
    if (form.elements.bot?.value) { menu.setCustomValidity(''); return }
    const provider = form.elements.model?.value.split('/')[0].split('@')[0] || menu.dataset.defaultProvider
    const known = menu.dataset.modes.split(' ').find(e => e.startsWith(provider + ':'))?.split(':')[1].split(',')
    for (const option of menu.options) {
      const real = !known || known.includes(option.value) ? option.value : known.includes('ask') ? 'ask' : ''
      option.disabled = real !== option.value || option.hasAttribute('data-limited')
      const name = option.dataset.name
      const other = real && real !== option.value ? [...menu.options].find(e => e.value === real).dataset.name : ''
      option.textContent = !real ? `${name} (not possible here)` : other ? `${name} (here: ${other})` : name
    }
    // Disabled choices are omitted from form submissions. Never let that silently raise permission.
    if (menu.selectedOptions[0]?.disabled) {
      const ask = [...menu.options].find(o => o.value === 'ask' && !o.disabled)
      if (ask) menu.value = ask.value
    }
    menu.setCustomValidity(menu.selectedOptions[0]?.disabled ? 'Choose a permission supported by this provider.' : '')
  }
  document.addEventListener('change', e => { if (e.target.form?.id === 'composer') modes(e.target.form) })

  // Files of an answer go to the server at once, each question with its own.
  const MOST = 100
  async function attach(box, files) {
    const form = box.closest('form'), send = form.querySelector('[data-c="question.send"]')
    const here = [...form.querySelectorAll('.question-files .chip')].length
    if (here + files.length > MOST) return noeToast(`Attach up to ${MOST} files to these answers.`)
    const chips = files.map(file => {
      const chip = document.createElement('span'), name = document.createElement('span'), away = document.createElement('button')
      chip.className = 'chip line'
      name.className = 'chip-name'
      name.textContent = name.title = file.name
      away.type = 'button'
      away.className = 'btn ghost'
      away.dataset.c = 'question.unattach'
      away.ariaLabel = 'Remove ' + file.name
      away.textContent = '×'
      away.onclick = () => chip.remove()
      chip.append(name, away)
      box.append(chip)
      return chip
    })
    form.busy = (form.busy ?? 0) + 1
    send.disabled = true
    try {
      for (let from = 0; from < files.length; from += 20) {
        const some = files.slice(from, from + 20)
        const answer = await fetch('/attach/' + form.dataset.thread, { method: 'POST', body: new URLSearchParams({ files: JSON.stringify(some.map(f => ({ name: f.name, mime: f.type, size: f.size }))) }) })
        if (!answer.ok) throw Error('Noe did not take the files. Reload the page and try again.')
        const said = await answer.json()
        if (said.error) throw Error(said.error)
        for (const [i, file] of some.entries()) {
          await noePut(`/put/f/${said.ids[i]}?path=`, file, false, () => {})
          const id = document.createElement('input')
          id.type = 'hidden'
          id.name = 'file-' + box.dataset.files
          id.value = said.ids[i]
          chips[from + i].append(id)
        }
      }
    } catch (problem) {
      for (const chip of chips) if (!chip.querySelector('input')) chip.remove()
      noeToast(noeProblem(problem))
    }
    form.busy--
    send.disabled = form.busy > 0
  }
  document.addEventListener('change', e => {
    const box = e.target.type === 'file' && e.target.closest('.question-files')
    if (!box) return
    attach(box, [...e.target.files])
    e.target.value = ''
  })
  addEventListener('paste', e => {
    const box = e.target.closest?.('form.questions .question')?.querySelector('.question-files')
    if (!box || !e.clipboardData.files.length) return
    e.preventDefault()
    e.stopImmediatePropagation()
    attach(box, [...e.clipboardData.files])
  }, true)

  function ready() {
    for (const form of forms()) if (form.dataset.at == null) show(form, 0)
  }
  const watch = new MutationObserver(ready)
  function begin(root, later) {
    modes(root.querySelector('#composer'))
    ready()
    watch.observe(root, { childList: true, subtree: true })
    later?.push(() => watch.disconnect())
  }
  noe.features.main.push(begin)

  // Copies a plan, or keeps it as a file with this name.
  noe.plan = (id, what) => {
    const text = document.querySelector(`#${id} .plan-text`).content.textContent
    document.querySelector('.menu:popover-open')?.hidePopover()
    const tell = words => {
      const note = document.createElement('div')
      note.className = 'toast'
      note.textContent = words
      document.getElementById('toasts').append(note)
    }
    if (what === 'copy') return navigator.clipboard.writeText(text).then(() => tell('The plan is copied.'), () => tell('The browser did not allow copying.'))
    tell(`The plan is downloaded as ${what}.`)
    const link = document.createElement('a')
    link.href = URL.createObjectURL(new Blob([text], { type: 'text/markdown' }))
    link.download = what
    link.click()
    setTimeout(() => URL.revokeObjectURL(link.href), 1000)
  }
  // The first page began before this script was there.
  const first = document.getElementById('main')
  if (first) begin(first)
})()
