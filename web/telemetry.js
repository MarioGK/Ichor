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
    if (url.origin === location.origin && /^[a-z0-9-]+\.js$/.test(file)) scripts.set(url.href, file)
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
  addEventListener('error', e => report(e.error))
  addEventListener('unhandledrejection', e => report(e.reason))
  window.noeReportError = report
  addEventListener('noe-page', () => {
    const main = document.querySelector('#main[data-local-usage]')
    if (main) document.body.dataset.localUsage = main.dataset.localUsage
  })
  document.addEventListener('click', async e => {
    const control = e.target.closest('[data-copy-usage]')
    if (!control) return
    const text = document.getElementById(control.dataset.copyUsage).innerText
    try { await navigator.clipboard.writeText(text); noe.say('Copied.') }
    catch { noe.say('Select the text and copy it from this page.') }
  })
})()
