'use strict'
{
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone
  const drafts = new Map()
  let question = 0
  function updateInbox() {
    const bar = document.querySelector('.flow-inbox')
    const filter = document.querySelector('[data-c="flows.filter"]')?.value.toLowerCase() || ''
    for (const row of document.querySelectorAll('.flow-row')) {
      const hide = (!filter && row.hasAttribute('data-skipped')) || !row.textContent.toLowerCase().includes(filter)
      if (row.hidden !== hide) row.hidden = hide
    }
    if (!bar) return
    const value = key => bar.querySelector(`[name=${key}]`).value.toLowerCase()
    const cards = [...document.querySelectorAll('#asklist .flow-question')].sort((a,b) => a.dataset.time-b.dataset.time)
    if (!bar.querySelector('[name=oldest]').checked) cards.reverse()
    const visible = cards.filter(e => e.dataset.kind.toLowerCase().includes(value('kind')) && e.dataset.flow.toLowerCase().includes(value('workflow')))
    question = Math.max(0, Math.min(question,visible.length-1))
    for (const e of cards) if (e.hidden !== (e !== visible[question])) e.hidden = e !== visible[question]
  }
  addEventListener('ichor-page', () => { question=0; updateInbox() })
  document.addEventListener('submit', e => {
    if (e.target.closest('#asklist .flow-question')) document.activeElement.blur()
  },true)
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', updateInbox, {once:true})
  else updateInbox()
  document.addEventListener('input', e => {
    if (e.target.closest('.flow-inbox, [data-c="flows.filter"]')) { question=0; updateInbox() }
  })
  new MutationObserver(events => {
    if (events.some(e => e.target.closest?.('#asklist,#flows') || [...e.addedNodes].some(n => n.matches?.('#asklist,#flows') || n.querySelector?.('#asklist,#flows')))) updateInbox()
  }).observe(document.documentElement,{childList:true,subtree:true,attributes:true,attributeFilter:['data-time','data-skipped','hidden']})
  document.addEventListener('keydown', e => {
    const card = document.querySelector('#asklist .flow-question:not([hidden])')
    if (!card || e.target.closest('select,input,textarea,[contenteditable]') || e.ctrlKey || e.altKey || e.metaKey) return
    const f = card.querySelector('form')
    if (e.key==='j' || e.key==='k') { question += e.key==='j'?1:-1; updateInbox() }
    else if (e.key==='l') card.querySelector('.flow-link')?.click()
    else if (/^[1-9]$/.test(e.key) && Number(e.key)<=f.elements.choice.length) f.elements.choice.selectedIndex=Number(e.key)-1
    else if (e.key==='Enter') f.requestSubmit()
    else return
    e.preventDefault(); e.stopImmediatePropagation()
  },true)
  ichor.eventCSV = () => {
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
  addEventListener('ichor-page', () => {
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
  ichor.expandRoutine = button => {
    const form = button.form
    const expanded = form.classList.toggle('schedule-writing')
    button.textContent = expanded ? 'Done editing' : 'Edit Markdown'
    form.elements.instructions.focus()
  }
  const threadChoices = new WeakMap()
  ichor.schedule = (form, field) => {
    const f = form.elements, name = field.name
    if (name === 'instructions') drafts.set(draftKey(), field.value)
    if (name === 'search') {
      const menu = f.thread
      if (!threadChoices.has(menu)) threadChoices.set(menu, [...menu.options])
      const selected = menu.value
      const query = field.value.trim().toLowerCase()
      const choices = threadChoices.get(menu).filter(o => !o.value || o.value === selected || o.text.toLowerCase().includes(query))
      menu.replaceChildren(...choices)
      menu.value = selected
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
