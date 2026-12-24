// Ask only this installation to count errors. Never forward the message, URL,
// stack, source text or names supplied by a dependency.
(() => {
  if (!document.body?.dataset.localUsage) return
  const reported = new Set()
  const classes = new Set(['Error', 'TypeError', 'ReferenceError', 'SyntaxError', 'RangeError', 'URIError', 'EvalError', 'AggregateError', 'DOMException'])
  const scripts = new Map()
  for (const s of document.scripts) {
    if (!s.src) continue
    const url = new URL(s.src)
    const file = url.pathname.split('/').pop()
    if (url.origin === location.origin && /^[a-z0-9_-]+\.js$/.test(file)) scripts.set(url.href, file)
  }
  function report(error) {
    if (document.body.dataset.localUsage !== 'full' || reported.size >= 50) return
    const kind = classes.has(error?.name) ? error.name : 'Error'
    const frames = []
    for (const line of String(error?.stack || '').split('\n').slice(1, 33)) {
      const found = line.match(/(https?:\/\/[^\s()]+):(\d{1,7}):\d+\)?$/)
      if (found && scripts.has(found[1])) frames.push(`${scripts.get(found[1])}:${found[2]}`)
      if (frames.length === 8) break
    }
    const key = `${kind}:${frames.join(',')}`
    if (reported.has(key)) return
    reported.add(key)
    const launch = document.readyState !== 'complete' ? 'yes' : ''
    fetch('/settings/telemetry/error', {method: 'POST', body: new URLSearchParams({kind, frames: frames.join(','), launch}), keepalive: true}).catch(() => {})
  }
  // This link must work even when the main script has not finished loading.
  function recover() {
    if (document.getElementById('frontend-recovery') || !document.documentElement.hasAttribute('data-own-styles')) return
    const link = document.createElement('a')
    link.id = 'frontend-recovery'
    link.dataset.c = 'frontend.recover'
    link.href = '/settings/look?frontend=bundled'
    link.textContent = 'Use bundled frontend'
    link.addEventListener('click', e => { e.preventDefault(); e.stopPropagation(); location.assign(link.href) })
    document.body.append(link)
  }
  addEventListener('error', e => { recover(); report(e.error) })
  addEventListener('unhandledrejection', e => { recover(); report(e.reason) })
  window.ichorOfferRecovery = recover
  window.ichorReportError = report
  addEventListener('ichor-page', () => {
    const main = document.querySelector('#main[data-local-usage]')
    if (main) document.body.dataset.localUsage = main.dataset.localUsage
  })
  document.addEventListener('click', async e => {
    const control = e.target.closest('[data-copy-usage]')
    if (!control) return
    const text = document.getElementById(control.dataset.copyUsage).innerText
    try { await navigator.clipboard.writeText(text); ichor.say('Copied.') }
    catch { ichor.say('Select the text and copy it from this page.') }
  })
})()
