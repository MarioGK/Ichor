// Issues: links to them open inside Noe and show a card, templates fill the form, and a filed issue opens.

// --- Links ---

// Only addresses that look like an issue are looked up. The brain knows which trackers belong here.
const ISSUE_LIKE = /\/(-\/)?(issues|work_items)\/(incident\/)?\d+|\/issue\/[A-Za-z][A-Za-z0-9]*-\d+|\/browse\/[A-Za-z][A-Za-z0-9_]*-\d+|\/_workitems\/edit\/\d+/
const issuePages = new Map()

async function issueAsk(what, url) {
  const r = await fetch(`/issues/${what}`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ url }) })
  return r.ok ? r.json() : null
}
const issueLink = e => {
  const a = e.target.closest?.('a[href^="http"]')
  return a && !a.hasAttribute('data-outside') && a.origin !== location.origin && ISSUE_LIKE.test(a.pathname) ? a : null
}
async function issuePage(url) {
  if (!issuePages.has(url)) issuePages.set(url, await issueAsk('find', url).catch(() => null) || '')
  return issuePages.get(url)
}

addEventListener('click', async e => {
  if (e.defaultPrevented || e.button || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return
  const a = issueLink(e)
  if (!a) return
  e.preventDefault()
  e.stopImmediatePropagation()
  issueCardOff()
  // The window has to open in the click itself, or the browser stops it.
  const known = issuePages.get(a.href)
  const page = known === undefined ? await issuePage(a.href) : known
  if (page) noe.visit(page)
  else open(a.href, '_blank', 'noopener')
}, true)

// The card waits a moment, so that a pointer on its way shows nothing.
let issueCardWait, issueCardFor
function issueCardOff() {
  clearTimeout(issueCardWait)
  issueCardFor = null
  document.getElementById('issue-card')?.remove()
}
async function issueCardOn(a) {
  issueCardFor = a
  if (!await issuePage(a.href)) return
  for (let i = 0; i < 40 && issueCardFor === a && a.isConnected; i++) {
    const got = await issueAsk('card', a.href).catch(() => null)
    if (!got?.html || issueCardFor !== a) return
    let card = document.getElementById('issue-card')
    if (!card) {
      card = document.createElement('div')
      card.id = 'issue-card'
      card.setAttribute('role', 'tooltip')
      document.body.append(card)
    }
    card.innerHTML = got.html
    const at = a.getBoundingClientRect(), below = at.bottom + card.offsetHeight + 12 < innerHeight
    card.style.left = `${Math.max(8, Math.min(at.left, innerWidth - card.offsetWidth - 8))}px`
    card.style.top = `${below ? at.bottom + 6 : Math.max(8, at.top - card.offsetHeight - 6)}px`
    if (got.ready) return
    await new Promise(done => setTimeout(done, 400))
  }
}
const issuePoint = e => {
  if (e.pointerType && e.pointerType !== 'mouse') return
  const a = issueLink(e)
  if (a === issueCardFor) return
  issueCardOff()
  if (a) issueCardWait = setTimeout(issueCardOn, 300, a)
}
addEventListener('pointerover', issuePoint, { passive: true })
addEventListener('focusin', issuePoint)
addEventListener('scroll', issueCardOff, { capture: true, passive: true })
addEventListener('noe-page', issueCardOff)

// --- A new issue ---

document.addEventListener('click', e => {
  const b = e.target.closest?.('[data-c="issue-new.template"]')
  if (!b) return
  const form = document.getElementById('form-issue-new')
  for (const name of ['title', 'text', 'labels', 'people']) form.elements[name].value = b.getAttribute(`data-fill-${name}`)
  document.getElementById('issue-start-about').textContent = b.title || b.textContent
  form.elements.title.focus()
})
addEventListener('noe-forge-said', e => {
  if (e.detail.name === 'issue-new' && e.detail.good) document.getElementById('form-issue-new')?.dispatchEvent(new Event('made'))
})

// Empty fields say nothing, so they do not get into the address.
document.addEventListener('formdata', e => {
  if (e.target.getAttribute('action') !== '/issues') return
  for (const name of new Set([...e.formData.keys()])) if (!e.formData.getAll(name).some(Boolean)) e.formData.delete(name)
})

// A menu with one choice is done after it. Labels and people stay open, because several can be chosen.
document.addEventListener('click', e => {
  e.target.closest?.('[data-c="issue.move"], [data-c="issue.give-sign"]')?.closest('[popover]')?.hidePopover()
})
