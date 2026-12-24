'use strict'
{
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone
  const drafts = new Map()
  noe.eventCSV = () => {
    const rows = [['id', 'type', 'source', 'routing', 'summary', 'time']]
    for (const e of document.querySelectorAll('#eventlog .event')) {
      const {id,kind,hook,at} = e.dataset
      rows.push([id,kind,hook,[...e.querySelectorAll(':scope > .small')].map(x=>x.textContent).join('; '),e.querySelector('.grow').textContent,new Date(Number(at)).toISOString()])
    }
    const cell = s => '"' + s.replace(/^([\s=+@-])/, "'$1").replaceAll('"','""') + '"'
    const link = document.createElement('a')
    link.href = URL.createObjectURL(new Blob([rows.map(row => row.map(cell).join(',')).join('\r\n')],{type:'text/csv'}))
    link.download = 'events.csv'
    link.click()
    setTimeout(() => URL.revokeObjectURL(link.href), 1000)
  }
  const draftKey = () => `${document.body.dataset.workspace}:${location.pathname}${location.search}`
  let saving
  addEventListener('noe-page', () => {
    const f = document.querySelector('#form-routines')?.elements
    if (!f) {
      if (saving && /^\/routines\/ro_[^/]+$/.test(location.pathname)) drafts.delete(saving)
      saving = null
      return
    }
    if (location.pathname === '/routines/new' && [...f.zone.list.options].some(o => o.value === zone)) {
      f.zone.value = zone
      f.zone.dispatchEvent(new Event('input', {bubbles:true}))
    }
    if (drafts.has(draftKey())) f.instructions.value = drafts.get(draftKey())
  })
  document.addEventListener('submit', e => { if (e.target.id === 'form-routines') saving = draftKey() }, true)
  noe.expandRoutine = button => {
    const form = button.form
    const expanded = form.classList.toggle('schedule-writing')
    button.textContent = expanded ? 'Done editing' : 'Edit Markdown'
    form.elements.instructions.focus()
  }
  noe.schedule = (form, field) => {
    const f = form.elements, name = field.name
    if (name === 'instructions') drafts.set(draftKey(), field.value)
    if (name === 'search') {
      for (const o of f.thread.options) o.hidden = Boolean(o.value) && !o.text.toLowerCase().includes(field.value.toLowerCase())
    }
    if (!/^(repeat|time|day[0-6]?|date|monthday|minutes|schedule|zone)$/.test(name)) return false
    if (name === 'schedule') f.repeat.value = 'custom'
    if (name === 'zone') return true
    const [hour, minute] = (f.time.value || '09:00').split(':').map(Number)
    const at = `${minute} ${hour}`
    const days = [...form.querySelectorAll('.schedule-days input:checked')].map(x => x.value)
    const schedules = {
      hourly: '0 * * * *', daily: `${at} * * *`, weekly: `${at} * * ${f.day.value}`,
      weekdays: `${at} * * 1-5`, days: `${at} * * ${days.join(',')}`,
      monthly: `${at} ${f.monthday.value} * *`, every: `every ${f.minutes.value}`,
      once: `once ${f.date.value} ${f.time.value}`, never: ''
    }
    if (f.repeat.value !== 'custom') f.schedule.value = schedules[f.repeat.value]
    return true
  }
}
