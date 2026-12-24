// Adding a project from a folder, and an image from this computer as its icon.
(() => {
  const ichor = window.ichor
  ichor.moreSource = button => {
    const sources = button.form.querySelectorAll('.repository-source')
    if (sources.length >= 128) return ichor.say('A project takes up to 128 repositories.')
    const next = sources[0].cloneNode(true)
    for (const input of next.querySelectorAll('input')) input.value = ''
    sources[sources.length - 1].after(next)
    next.querySelector('input').focus()
  }
  // A folder in the list goes into the field, and the form asks for it.
  ichor.browse = (host, path) => {
    const form = document.getElementById('form-browse')
    form.elements.host.value = host
    form.elements.path.value = path
    form.requestSubmit()
  }
  ichor.pickIcon = (form = document.getElementById('icon-form')) => {
    const file = form.querySelector('input[type=file]')
    file.onchange = async () => {
      const f = file.files[0]
      file.value = ''
      if (!f) return
      if (f.size > 262144) return ichor.say('Choose an image of up to 256 kB.')
      const text = await new Promise(done => { const r = new FileReader(); r.onload = () => done(r.result); r.readAsDataURL(f) })
      form.elements.picture.value = text.slice(text.indexOf(',') + 1)
      form.elements.name.value = f.name
      form.dispatchEvent(new Event('ichor-upload'))
    }
    file.click()
  }
})()

// The repositories of a new thread: find, all, none, and how many there are.
;(() => {
  const ichor = window.ichor
  const rows = el => [...el.closest('.dialog').querySelectorAll('.repo-checks label')]
  ichor.countRepos = el => {
    const all = rows(el), on = all.filter(r => r.querySelector('input').checked).length
    const words = document.querySelector('[data-c="composer.repositories"] span')
    if (words) words.textContent = on === all.length ? `All ${on} repositories` : on ? `${on} of ${all.length} repositories` : 'No other repository'
  }
  ichor.findRepos = el => { for (const r of rows(el)) r.hidden = !r.textContent.toLowerCase().includes(el.value.trim().toLowerCase()) }
  ichor.markRepos = (el, on) => { for (const r of rows(el)) if (!r.hidden) r.querySelector('input').checked = on; ichor.countRepos(el) }
})()
