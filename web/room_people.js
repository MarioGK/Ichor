// Keep the room's live channel separate from its private workspace channels.
(() => {
  const room = () => document.getElementById('room-here')?.dataset.room
  const post = (id, action, fields) => fetch(`/rooms/${id}/${action}`, {
    method: 'POST', body: new URLSearchParams(fields), keepalive: action === 'pulse'
  })
  function banner(text, url) {
    const link = url && url !== location.pathname
    const toast = document.createElement(link ? 'a' : 'div')
    toast.className = 'room-alert'
    toast.setAttribute('role', 'status')
    if (link) { toast.href = url; toast.dataset.c = 'room.notice' }
    toast.textContent = text
    document.querySelector('.room-alert')?.remove()
    document.getElementById('room-here')?.after(toast)
    setTimeout(() => toast.remove(), 8500)
  }

  let typing = false, last = 0, stop, previous, observer
  async function pulse(away = document.hidden) {
    const id = room()
    if (!id) return
    last = Date.now()
    try {
      const response = await post(id, 'pulse', { typing: typing ? 'yes' : '', away: away ? 'yes' : '' })
      if (id !== room() || away) return
      if (!response.ok) {
        if (document.getElementById('shared-compose') && [401,403,404].includes(response.status)) location.reload()
        return
      }
      const [key, text, url] = await response.json()
      if (key && key !== sessionStorage.getItem('room-notified')) {
        sessionStorage.setItem('room-notified', key)
        banner(text, url)
      }
    } catch { /* The next heartbeat reconnects. */ }
  }
  function quiet() {
    clearTimeout(stop)
    if (typing) { typing = false; pulse() }
  }
  function picks(area) {
    const menu = area.form.querySelector('.room-picks')
    if (!menu) return
    const match = /(?:^|\s)@([^\s@]*)$/u.exec(area.value.slice(0, area.selectionStart))
    menu.replaceChildren()
    if (!match) return
    const term = match[1].toLowerCase()
    const start = area.selectionStart - term.length - 1
    for (const person of document.querySelectorAll('#room-here [data-call]')) {
      const name = person.dataset.call
      if (!name.toLowerCase().startsWith(term)) continue
      const button = document.createElement('button')
      button.type = 'button'
      button.className = 'btn'
      button.dataset.c = 'room.mention'
      button.textContent = `@${name}`
      button.onclick = () => {
        area.setRangeText(`@${name} `, start, area.selectionStart, 'end')
        area.focus()
        area.dispatchEvent(new Event('input', { bubbles: true }))
      }
      menu.append(button)
    }
  }
  function enter() {
    clearTimeout(stop)
    typing = false
    if (previous && previous !== room()) post(previous, 'pulse', { away: 'yes' }).catch(() => {})
    previous = room()
    pulse()
    observer?.disconnect()
    const feed = document.querySelector('.shared-scroll')
    if (!feed) return
    let following = true
    feed.addEventListener('scroll', () => { following = feed.scrollHeight - feed.clientHeight - feed.scrollTop < 48 })
    const format = new Intl.DateTimeFormat([], { hour: 'numeric', minute: '2-digit' })
    function update() {
      for (const time of feed.querySelectorAll('time:empty')) {
        const at = new Date(Number(time.dataset.at))
        time.textContent = format.format(at)
        time.title = at.toLocaleString()
      }
      if (following) feed.scrollTop = feed.scrollHeight
    }
    observer = new MutationObserver(update)
    observer.observe(feed, { subtree: true, childList: true })
    update()
  }
  addEventListener('noe-page', enter)
  // Refresh the owner-only list on open. An invitation can be used while the dialog is closed.
  document.addEventListener('toggle', async e => {
    if (e.target.id !== 'room-set' || e.newState !== 'open') return
    const list = document.getElementById('room-manage')
    if (!list || list.dataset.members === document.getElementById('room-here')?.dataset.members) return
    try {
      const response = await post(room(), 'members', {})
      if (response.ok) list.outerHTML = await response.text()
    } catch { banner('Could not refresh the people in this room.') }
  }, true)
  addEventListener('pagehide', () => pulse(true))
  addEventListener('noe-sent', quiet)
  document.addEventListener('visibilitychange', () => pulse())
  setInterval(() => { if (!document.hidden && room()) pulse() }, 4500)
  addEventListener('input', e => {
    if (!room() || !e.target.closest('#shared-compose textarea, #composer [data-c="composer.text"]')) return
    if (e.target.matches('#shared-compose textarea')) picks(e.target)
    if (!e.target.value?.trim()) return quiet()
    const send = !typing || Date.now() - last > 1800
    typing = true
    if (send) pulse()
    clearTimeout(stop)
    stop = setTimeout(quiet, 3000)
  })
  addEventListener('keydown', e => {
    if (!e.target.matches('#shared-compose textarea') || e.isComposing) return
    const menu = e.target.form.querySelector('.room-picks')
    if (e.key === 'Escape') { menu?.replaceChildren(); return }
    if (menu?.firstChild && ['Tab','Enter','ArrowDown'].includes(e.key) && !e.shiftKey) {
      e.preventDefault()
      if (e.key === 'ArrowDown') menu.firstChild.focus()
      else menu.firstChild.click()
      return
    }
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); e.target.form.requestSubmit() }
  })
  addEventListener('submit', async e => {
    if (e.target.id !== 'shared-compose') return
    e.preventDefault()
    const area = e.target.elements.text, button = e.target.querySelector('button'), text = area.value
    if (!text.trim() || button.disabled) return
    button.disabled = true
    try {
      const response = await post(room(), 'message', { text })
      if (!response.ok) throw Error()
      if (area.value === text) { area.value = ''; picks(area); quiet() }
      area.focus()
      const feed = document.querySelector('.shared-scroll')
      if (feed) feed.scrollTop = feed.scrollHeight
    } catch { banner('Message not sent. Your draft is still here.') }
    finally { button.disabled = false }
  })
  addEventListener('change', async e => {
    if (!e.target.matches('[data-c="room.picture"]') || !e.target.files.length) return
    const id = room()
    try {
      const image = await createImageBitmap(e.target.files[0])
      const canvas = document.createElement('canvas'), side = Math.min(image.width, image.height)
      canvas.width = canvas.height = 80
      canvas.getContext('2d').drawImage(image, (image.width-side)/2, (image.height-side)/2, side, side, 0, 0, 80, 80)
      image.close()
      const response = await post(id, 'portrait', { picture: canvas.toDataURL('image/jpeg', .84) })
      if (!response.ok) throw Error()
      banner('Picture updated.')
    } catch { banner('Could not save this picture. Choose another image.') }
  })
  enter()
})()
