// Only the current page owns samples. Remove the timer and outstanding fetch on navigation.
ichor.onMain((root, ending) => {
  const view = root.querySelector('#ops-monitor')
  if (!view) return
  const $ = s => view.querySelector(s)
  const status = $('[role=status]'), result = $('#ops-result'), tree = $('#ops-tree')
  const [period, process] = view.querySelectorAll('select')
  const abort = new AbortController(), history = []
  let timer, busy = false, last = 0
  const post = async (action, fields = {}) => {
    const response = await fetch(`/settings/diagnostics/${view.dataset.host}/${action}`, {
      method: 'POST', body: new URLSearchParams(fields), signal: abort.signal
    })
    if (!response.ok) throw Error()
    return response.json()
  }
  const node = (tag, text = '') => {
    const el = document.createElement(tag)
    el.textContent = text
    return el
  }
  const bytes = n => n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KiB` : `${(n / 1048576).toFixed(1)} MiB`
  const key = p => `${p.pid}:${p.started}`
  const sum = (rows, k) => rows.reduce((acc, p) => acc + p[k], 0)
  function graph() {
    const points = history.filter(d => d.at >= last - Number(period.value) * 1000).map(d => {
      const rows = d.processes.filter(p => !process.value || key(p) === process.value)
      return {at: d.at, cpu: sum(rows, 'cpu'), memory: sum(rows, 'memory'), time: sum(rows, 'delta'), io: sum(rows, 'io')}
    })
    const chart = $('#ops-chart')
    chart.replaceChildren()
    if (!points.length) return
    const peak = k => Math.max(...points.map(p => p[k]))
    const avg = sum(points, 'cpu') / points.length
    chart.append(node('p', `${points.length} samples · Average ${avg.toFixed(1)}% CPU · Peak ${peak('cpu').toFixed(1)}% CPU · ${sum(points, 'time')} ms CPU time · Peak memory ${bytes(peak('memory'))}`))
    for (const [k, title] of [['cpu', 'CPU'], ['memory', 'Memory'], ['io', 'Disk traffic']]) {
      const line = node('div', title), bars = node('div'), scale = Math.max(peak(k), 1)
      bars.className = 'ops-bars'
      for (const p of points) {
        const bar = node('i')
        bar.style.height = `${Math.max(2, p[k] * 100 / scale)}%`
        bar.title = `${new Date(p.at).toLocaleTimeString()} · ${k === 'cpu' ? p.cpu.toFixed(1) + '%' : bytes(p[k])}`
        bars.append(bar)
      }
      line.append(bars)
      chart.append(line)
    }
  }
  function rowFor(p) {
    const row = node('article')
    row.dataset.process = key(p)
    row.append(node('b'), node('div'), node('small'))
    if (!p.protected && view.dataset.manage === 'yes') {
      const actions = node('div')
      actions.className = 'ops-actions'
      for (const signal of ['INT', 'KILL']) {
        const button = node('button', signal === 'INT' ? 'Interrupt' : 'Kill')
        button.className = 'btn'
        button.dataset.c = `diagnostics.${signal.toLowerCase()}`
        button.onclick = async () => {
          if (signal === 'KILL' && !confirm(`Force stop ${p.name} (${p.pid})? Unsaved changes may be lost.`)) return
          try { result.textContent = await post('signal', {pid: p.pid, started: p.started, signal}) }
          catch { result.textContent = 'Could not send the signal.' }
        }
        actions.append(button)
      }
      row.append(actions)
    }
    tree.append(row)
    return row
  }
  function draw(d) {
    status.textContent = `${d.status} · ${new Date(d.at).toLocaleTimeString()} · Monitor ${d.duration_us} µs`
    $('#ops-power').textContent = [`Power: ${d.power || 'unknown'}`, d.governor, `Low power: ${d.low_power}`, `Idle: ${d.idle}`, `Locked: ${d.locked}`, `Sleep: ${d.suspend}`, `Temperature: ${d.heat || 'unknown'}`, `CPU limit: ${d.limit || 'unknown'}`].filter(Boolean).join(' · ')
    if (d.signal) result.textContent = d.signal
    const previous = new Map(history.at(-1)?.processes.map(p => [key(p), p]))
    const options = new Set(Array.from(process.options, o => o.value))
    const rows = new Map(Array.from(tree.children, row => [row.dataset.process, row]))
    const groups = new Map(), depths = new Map()
    for (const p of d.processes) {
      const id = key(p), old = previous.get(id) || p
      p.delta = Math.max(0, p.cpu_ms - old.cpu_ms)
      p.cpu = 100 * p.delta / Math.max(1, d.at - last)
      p.io = Math.max(0, p.read_bytes + p.written_bytes - old.read_bytes - old.written_bytes)
      if (!options.has(id)) process.add(new Option(`${p.name} (${p.pid})`, id))
      if (!groups.has(p.group)) groups.set(p.group, [])
      groups.get(p.group).push(p)
      const row = rows.get(id) || rowFor(p)
      rows.delete(id)
      const depth = (depths.get(p.parent) ?? -1) + 1
      depths.set(p.pid, depth)
      row.style.marginInlineStart = `${Math.min(4, depth)}em`
      row.children[0].textContent = `${p.name} · PID ${p.pid} · ${p.group}`
      row.children[1].textContent = `${p.command}${p.parent ? ' · parent ' + p.parent : ''} · ${p.age}s · ${p.cpu.toFixed(1)}% CPU · ${bytes(p.memory)}`
      row.children[2].textContent = `CPU ${p.cpu_ms} ms · Read ${bytes(p.read_bytes)} · Wrote ${bytes(p.written_bytes)} · Logical reads ${p.reads} (${bytes(p.logical_read)}) · writes ${p.writes} (${bytes(p.logical_write)})`
    }
    for (const row of rows.values()) row.remove()
    if ($('#ops-combined')) $('#ops-combined').textContent = `Combined: ${d.processes.length} processes · ${sum(d.processes, 'cpu').toFixed(1)}% CPU · ${bytes(sum(d.processes, 'memory'))}`
    $('#ops-totals').replaceChildren(...Array.from(groups, ([group, ps]) => node('p', `${group} (${ps.length}) · ${sum(ps, 'cpu').toFixed(1)}% CPU · ${bytes(sum(ps, 'memory'))} · Read ${bytes(sum(ps, 'read_bytes'))} · Wrote ${bytes(sum(ps, 'written_bytes'))}`)))
    last = d.at
    history.push(d)
    while (history.length > 450 || history[0].at < last - 900000) history.shift()
    const live = new Set(history.flatMap(s => s.processes.map(key)))
    for (const option of [...process.options]) if (option.value && !live.has(option.value)) option.remove()
    graph()
  }
  async function refresh() {
    if (busy || abort.signal.aborted) return
    clearTimeout(timer)
    busy = true
    try {
      if (document.hidden) return
      const sample = await post('sample')
      if (!sample.at) status.textContent = sample.status
      else if (last !== sample.at) draw(sample)
      else if (Date.now() - last > 12000) status.textContent = 'No recent sample. Refresh to retry.'
    } catch { status.textContent = 'Cannot read counters. Refresh to retry.' }
    finally {
      busy = false
      if (!abort.signal.aborted) timer = setTimeout(refresh, last ? 2000 : 800)
    }
  }
  period.onchange = process.onchange = graph
  ichor.refreshMonitor = refresh
  ichor.exportMonitor = () => {
    const link = node('a')
    link.download = 'ichor-resources.json'
    link.href = URL.createObjectURL(new Blob([JSON.stringify(history)], {type: 'application/json'}))
    link.click()
    setTimeout(() => URL.revokeObjectURL(link.href), 60000)
    ichor.say(`Exported ${history.length} samples.`)
  }
  ending.push(() => { abort.abort(); clearTimeout(timer); delete ichor.refreshMonitor; delete ichor.exportMonitor })
  refresh()
})

ichor.onMain((root, ending) => {
  const view = root.querySelector('#ops-logs')
  if (!view) return
  const status = view.querySelector('[role=status]'), list = view.querySelector('section')
  let spans = []
  function group(rows, key) {
    const groups = new Map()
    for (const row of rows) {
      const k = key(row)
      if (!groups.has(k)) groups.set(k, {last: row, count: 0, total: 0, max: 0, input: 0, output: 0})
      const g = groups.get(k)
      g.count++
      g.last = row
      g.total += row.ms
      g.input += row.input
      g.output += row.output
      g.max = Math.max(g.max, row.ms)
    }
    return [...groups.values()].sort((a, b) => b.count - a.count)
  }
  function add(tag, text, parent = list) {
    const el = document.createElement(tag)
    el.textContent = text
    parent.append(el)
    return el
  }
  function occurrence(s, count = 1) {
    const row = add('article', '')
    add('b', `${s.operation} · ${s.level}`, row)
    add('div', `${new Date(s.at).toLocaleString()} · ${s.ms} ms · ${count}×${s.host ? ' · ' + s.host : ''}`, row)
    if (s.cause) add('p', s.cause, row)
    const copy = add('button', `Copy trace ${s.trace.slice(0, 8)}`, row)
    copy.className = 'btn ghost'
    copy.dataset.c = 'logs.copy'
    copy.title = s.trace
    copy.onclick = async () => {
      try { await navigator.clipboard.writeText(s.trace); ichor.say('Trace ID copied.') }
      catch { copy.textContent = s.trace }
    }
  }
  ichor.readLogs = async () => {
    status.textContent = 'Reading the log…'
    try {
      const host = view.dataset.host
      const response = await fetch('/api/diagnostics/logs?all=true' + (host ? '&host=' + encodeURIComponent(host) : ''), {cache: 'no-store'})
      if (!response.ok) throw Error()
      spans = await response.json()
      const failures = spans.filter(s => s.level !== 'info')
      list.replaceChildren()
      status.textContent = `${spans.length} operations · ${failures.length} warnings and errors`
      add('h3', 'Latest warnings and errors')
      if (!failures.length) add('p', 'No failures recorded.')
      for (const s of failures.slice(-20).reverse()) occurrence(s)
      if (failures.length) {
        add('h3', 'Most common failures')
        for (const g of group(failures, s => `${s.operation}:${s.cause}`).slice(0, 10)) occurrence(g.last, g.count)
      }
      add('h3', 'Busiest operations')
      for (const g of group(spans, s => s.operation).slice(0, 10)) {
        const row = add('article', '')
        add('b', `${g.last.operation} · ${g.count}×`, row)
        add('div', `Average ${(g.total / g.count).toFixed(1)} ms · Maximum ${g.max} ms`, row)
        add('div', `Logical input ${g.input} B · Output ${g.output} B`, row)
      }
      const io = add('details', '')
      add('summary', 'Logical I/O by operation', io).dataset.c = 'logs.io'
      for (const g of group(spans, s => `${s.host}:${s.operation}`)) {
        const s = g.last
        const component = (s.host ? s.host + ' · ' : '') + (s.operation.startsWith('POST /') ? s.operation.split('/')[1] : s.operation.split('.')[0])
        add('p', `${component} · ${s.operation} · ${g.count}× · ${g.total} ms · Read ${g.input} B · Wrote ${g.output} B`, io)
      }
      const slow = [...spans].sort((a, b) => b.ms - a.ms)
      add('h3', `Slowest operations · ${slow.filter(s => s.ms >= 1000).length} at least one second`)
      for (const s of slow.slice(0, 10)) occurrence(s)
    } catch { status.textContent = 'Could not read the log. Refresh to retry.' }
  }
  ichor.exportLogs = () => {
    const link = document.createElement('a')
    link.download = 'ichor-diagnostics.json'
    link.href = URL.createObjectURL(new Blob([JSON.stringify(spans)], {type: 'application/json'}))
    link.click()
    setTimeout(() => URL.revokeObjectURL(link.href), 60000)
    ichor.say(`Exported ${spans.length} operations.`)
  }
  ichor.logFiles = async () => {
    const files = view.querySelector('#ops-files')
    try {
      const response = await fetch('/api/diagnostics/files', {cache: 'no-store'})
      if (!response.ok) throw Error()
      const entries = await response.json()
      files.replaceChildren()
      add('h3', `Log files (${entries.length})`, files)
      for (const file of entries.reverse()) {
        const button = add('button', `${file.name} · ${file.bytes} bytes`, files)
        button.className = 'btn ghost'
        button.dataset.c = 'logs.download'
        button.onclick = async () => {
          try {
            const reply = await fetch(`/api/diagnostics/files/${encodeURIComponent(file.name)}`, {cache: 'no-store'})
            if (!reply.ok) throw Error()
            const link = document.createElement('a')
            link.href = URL.createObjectURL(await reply.blob())
            link.download = file.name
            link.click()
            setTimeout(() => URL.revokeObjectURL(link.href), 60000)
            status.textContent = `Downloaded ${file.name}`
          } catch { status.textContent = 'This log is unavailable. Refresh the list.' }
        }
      }
    } catch { status.textContent = 'Could not open log files.' }
  }
  ending.push(() => { delete ichor.readLogs; delete ichor.exportLogs; delete ichor.logFiles })
  ichor.readLogs()
})

document.addEventListener('submit', event => {
  const signal = event.target.dataset.otlp
  if (!signal) return
  event.preventDefault()
  ichor.otlp(signal, 'save')
})
ichor.otlp = async (signal, action) => {
  const form = document.querySelector(`form[data-otlp="${signal}"]`)
  const endpoint = form.elements.namedItem(signal).value.trim()
  if (action === 'save' && endpoint && !confirm(`Send ${signal} from this agent to ${endpoint} every minute?`)) return
  const status = form.querySelector('[role=status]')
  const sequence = form.dataset.attempt = String(performance.now())
  status.textContent = action === 'save' ? 'Saving…' : action === 'restart' ? 'Restarting…' : 'Testing…'
  try {
    for (let attempt = 0; attempt < 25 && form.isConnected; attempt++) {
      const response = await fetch(`/settings/exports/${form.dataset.host}/${action}`, {
        method: 'POST', body: new URLSearchParams({signal, endpoint})
      })
      if (!response.ok) throw Error()
      const message = await response.json()
      if (form.dataset.attempt !== sequence) return
      if (message) { status.textContent = message; return }
      action = 'result'
      await new Promise(resolve => setTimeout(resolve, 500))
    }
    status.textContent = 'Timed out waiting for this agent.'
  } catch { status.textContent = 'Could not reach this agent.' }
}
