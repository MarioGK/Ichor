// Sizes the frames of agent pages. A frame only says how tall its page is, and only its own height changes.
addEventListener('message', (event) => {
  // A sandboxed frame has no origin. Anything else is not one of ours.
  if (event.origin !== 'null' || !event.data || event.data.noe !== 'height') return
  const height = Number(event.data.height)
  if (!Number.isFinite(height)) return
  for (const frame of document.querySelectorAll('iframe[data-noe-frame]')) {
    if (frame.contentWindow !== event.source) continue
    frame.style.height = Math.min(Math.max(height, 40), 1200) + 'px'
  }
})

// Keeps the newest line of a thread in view, until the person scrolls up to read.
const scroll = document.getElementById('scroll')
if (scroll) {
  let follow = true
  const down = () => { if (follow) scroll.scrollTop = scroll.scrollHeight }
  scroll.addEventListener('scroll', () => { follow = scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 80 }, { passive: true })
  new MutationObserver(down).observe(scroll, { childList: true, subtree: true, characterData: true })
  new ResizeObserver(down).observe(scroll)
  down()
}
