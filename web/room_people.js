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
    const head = document.querySelector('.room-chat :is(.shared-head, #head)')
    head?.after(toast)
    setTimeout(() => toast.remove(), 8500)
  }

  let typing = false, last = 0, stop, previous, observer, roster, size, manageGen = 0
  async function pulse(away = document.hidden) {
    const id = room()
    if (!id) return
    last = Date.now()
    try {
      const response = await post(id, 'pulse', { typing: typing ? 'yes' : '', away: away ? 'yes' : '' })
      if (id !== room() || away) return
      if (!response.ok) {
        if (document.querySelector('.guest-shell .room-chat') && [401,403,404].includes(response.status)) location.reload()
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
  function enter() {
    clearTimeout(stop)
    typing = false
    manageGen++
    if (previous && previous !== room()) post(previous, 'pulse', { away: 'yes' }).catch(() => {})
    previous = room()
    pulse()
    observer?.disconnect()
    roster?.disconnect()
    size?.disconnect()
    const feed = document.querySelector('.room-chat :is(.shared-scroll, #scroll)')
    if (!feed) return
    const me = feed.closest('.room-layout').dataset.person
    const aside = document.getElementById('room-aside'), indicator = document.querySelector('.room-typing')
    function showTyping() {
      const writing = [...aside.querySelectorAll('.room-writing')].map(label => label.closest('.room-person')).filter(row => row.dataset.person !== me)
      indicator.replaceChildren()
      for (const row of writing.slice(0, 3)) indicator.append(row.querySelector('.room-face').cloneNode(true))
      if (writing.length) indicator.append(writing.length === 1 ? `${writing[0].dataset.call} is typing…` : `${writing.length} people are typing…`)
    }
    roster = new MutationObserver(showTyping)
    roster.observe(aside, { childList: true, subtree: true })
    showTyping()
    let following = feed.matches('.shared-scroll')
    if (following) {
      const atEnd = () => { following = feed.scrollHeight - feed.clientHeight - feed.scrollTop < 48 }
      feed.addEventListener('scroll', atEnd)
      // What somebody opens stays where they clicked. Otherwise it moves away under the pointer.
      feed.addEventListener('click', e => { if (e.target.closest('summary')) following = false })
      feed.addEventListener('toggle', atEnd, true)
      size = new ResizeObserver(() => { if (following) feed.scrollTop = feed.scrollHeight })
      size.observe(feed)
      size.observe(feed.querySelector('#shared-messages'))
    }
    const format = new Intl.DateTimeFormat([], { hour: 'numeric', minute: '2-digit' })
    const dates = new Intl.DateTimeFormat([], { weekday: 'long', month: 'short', day: 'numeric' })
    function update() {
      let prev, lastRow, day
      const today = new Date().toDateString()
      for (const message of feed.querySelectorAll('.shared-message, .mine[data-author]')) {
        const at = new Date(Number(message.dataset.at)), time = message.querySelector('.shared-by time')
        const date = at.toDateString(), newDay = date !== day
        if (time && !time.textContent) { time.textContent = format.format(at); time.title = at.toLocaleString() }
        const row = message.closest('.turn') || message
        const label = row.querySelector('.room-day')
        if (label) {
          const text = date === today ? 'Today' : dates.format(at)
          if (newDay && label.textContent !== text) label.textContent = text
          label.hidden = !newDay
        }
        message.classList.toggle('room-own', message.dataset.author === me)
        const next = !newDay && row.previousElementSibling === lastRow && !lastRow.querySelector('.guest,.quest-card') && message.dataset.author === prev.dataset.author && at - Number(prev.dataset.at) < 300000
        row.classList.toggle('room-next', next)
        prev = message
        lastRow = row
        day = date
      }
      if (following) feed.scrollTop = feed.scrollHeight
    }
    observer = new MutationObserver(update)
    observer.observe(feed, { subtree: true, childList: true })
    update()
  }
  addEventListener('ichor-page', enter)
  // Refresh the owner-only list on open. An invitation can be used while the dialog is closed.
  document.addEventListener('submit', e => {
    if (e.target.matches('.room-invite')) manageGen++
  }, true)
  document.addEventListener('click', e => {
    if (e.target.closest('[data-c="room.cancel"], [data-c="room.exclude"]')) manageGen++
  }, true)
  document.addEventListener('toggle', async e => {
    if (e.target.id !== 'room-set' || e.newState !== 'open') return
    const list = document.getElementById('room-manage')
    const id = room()
    if (!id || !list || list.dataset.members === document.getElementById('room-here')?.dataset.members) return
    const gen = ++manageGen
    try {
      const response = await post(id, 'members', {})
      if (!response.ok) throw Error()
      const html = await response.text()
      const current = document.getElementById('room-manage')
      if (gen !== manageGen || id !== room() || !current) return
      current.outerHTML = html
    } catch { if (gen === manageGen && id === room()) banner('Could not refresh the people in this room.') }
  }, true)
  addEventListener('pagehide', () => pulse(true))
  addEventListener('ichor-sent', quiet)
  document.addEventListener('visibilitychange', () => pulse())
  setInterval(() => { if (!document.hidden && room()) pulse() }, 4500)
  addEventListener('input', e => {
    if (!room() || !e.target.closest('#composer [data-c="composer.text"]')) return
    if (!e.target.value?.trim()) return quiet()
    const send = !typing || Date.now() - last > 1800
    typing = true
    if (send) pulse()
    clearTimeout(stop)
    stop = setTimeout(quiet, 3000)
  })
  addEventListener('click', e => {
    const toggle = e.target.closest('[data-c="room.people"]')
    if (toggle) {
      const open = toggle.closest('.room-layout').classList.toggle('show-people')
      toggle.setAttribute('aria-expanded', String(open))
    }
  })
  addEventListener('keydown', e => {
    if (e.key === 'Escape') document.querySelector('.show-people [data-c="room.people"]')?.click()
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
