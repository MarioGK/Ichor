// The page of a link. The code stands behind `#`, which no browser sends anywhere. It leaves the address at once, so the
// history and a shared screen do not keep it.
(() => {
  const by = id => document.getElementById(id)
  const form = by('pair'), code = form.elements.code, name = form.elements.name, next = form.querySelector('[data-c="pair.next"]')
  const about = by('pair-about').textContent, title = by('pair-title').textContent
  let ready = false, given = decodeURIComponent((/^#c=([^&]{4,60})$/.exec(location.hash) ?? [])[1] ?? '')
  if (location.hash) history.replaceState(null, '', location.pathname + location.search)

  function wrong(text) {
    by('pair-wrong').textContent = text
    by('pair-wrong').hidden = !text
  }
  function begin(text = '') {
    ready = false
    code.hidden = false
    name.hidden = true
    name.required = false
    by('pair-facts').hidden = true
    by('pair-other').hidden = true
    by('pair-title').textContent = title
    by('pair-about').textContent = about
    by('pair-about').hidden = false
    next.querySelector('span').textContent = 'Continue'
    wrong(text)
  }
  async function ask(what) {
    next.disabled = true
    try {
      const answer = await fetch('/pair/' + what, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: code.value, name: name.value }) })
      if (!answer.ok && answer.status !== 401 && answer.status !== 429) throw Error()
      return await answer.json()
    } catch { return { error: 'Ichor does not answer. Try again in a moment.', again: true } }
    finally { next.disabled = false }
  }
  async function look() {
    const said = await ask('look')
    if (said.error) { begin(said.error); code.focus(); return }
    if (said.now) { ready = true; return use() }
    ready = true
    wrong('')
    code.hidden = true
    by('pair-title').textContent = said.title
    by('pair-about').hidden = true
    by('pair-facts').hidden = false
    by('pair-facts').replaceChildren(...said.facts.map(text => Object.assign(document.createElement('li'), { textContent: text })))
    by('pair-other').hidden = false
    name.hidden = !said.ask_name
    name.required = said.ask_name
    next.querySelector('span').textContent = said.ask_name ? 'Join' : 'Sign this browser in'
    ;(said.ask_name ? name : next).focus()
  }
  async function use() {
    const said = await ask('use')
    if (said.error) { said.again ? wrong(said.error) : begin(said.error); return }
    // The page that somebody wanted to see, when it is one of Ichor.
    const to = new URL(new URLSearchParams(location.search).get('to') || said.to, location.origin)
    location.replace(to.origin === location.origin ? to : said.to)
  }
  form.addEventListener('submit', e => { e.preventDefault(); ready ? use() : look() })
  by('pair-other').addEventListener('click', () => { code.value = ''; begin(); code.focus() })
  if (given) { code.value = given; look() } else code.focus()
})()
