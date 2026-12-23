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
