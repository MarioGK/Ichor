// Mark a picture from the Files panel. Keep only strokes in the history. The original remains untouched.
{
  const {el, say} = ichor.parts
  function markPicture(image) {
    const composer = byId('composer')
    if (!composer?.attachFiles || !image?.naturalWidth) return say('Open a picture in a thread to mark it.', true)
    const width = image.naturalWidth, height = image.naturalHeight
    if (width * height > 32e6) return say('This picture is too large to draw on.', true)
    const scale = Math.min(1, 4096 / Math.max(width, height), Math.sqrt(12e6 / (width * height)))
    const canvas = el('canvas', {width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)), tabindex: '0', 'aria-label': 'Draw here. Move with the arrows and press Space to start or stop.'})
    canvas.dataset.c = 'mark.canvas'
    const ctx = canvas.getContext('2d'), strokes = []
    let stroke, pointer, tool = 'pen', color, cursor
    const close = () => box.hidePopover()
    const button = (key, name, onclick) => el('button', {class: 'btn ghost', c: 'mark.' + key, onclick}, name)
    const tools = el('div', {class: 'line', role: 'group', 'aria-label': 'Tool'})
    const palette = el('div', {class: 'line', role: 'group', 'aria-label': 'Color'})
    const label = el('input', {c: 'mark.words', placeholder: 'Text to place on the picture', maxlength: 140, 'aria-label': 'Text to place'})
    const count = el('span', {class: 'muted small', role: 'status'})
    const undo = button('undo', 'Undo', () => { stroke = null; strokes.pop(); paint() })
    const done = button('done', 'Attach copy', () => {
      if (!composer.isConnected) return close()
      cursor = null
      paint()
      done.disabled = true
      canvas.toBlob(blob => {
        if (!box.isConnected || !composer.isConnected) return
        done.disabled = false
        if (!blob) return say('The picture could not be saved.', true)
        const name = (image.alt || 'Picture').split('/').pop().replace(/\.[^.]+$/, '').slice(0, 110)
        const before = composer.querySelector('#images').childElementCount
        composer.attachFiles([new File([blob], `${name}-marked.png`, {type: 'image/png'})])
        if (composer.querySelector('#images').childElementCount > before) { close(); say('A marked copy is attached.') }
      })
    })
    done.className = 'btn'
    const box = el('div', {class: 'dialog picture-notes', popover: 'manual', role: 'dialog', 'aria-label': 'Mark a picture'},
      el('div', {class: 'line'}, el('strong', {class: 'grow'}, 'Mark a picture'), button('cancel', 'Cancel', close), done),
      el('div', {class: 'line'}, tools, palette, undo, count), label, el('div', {class: 'mark-board'}, canvas))
    function select(id) {
      stroke = null
      tool = id
      for (const b of tools.children) b.setAttribute('aria-pressed', b.dataset.c === 'mark.' + id)
      label.hidden = tool !== 'text'
      if (!label.hidden) label.focus()
    }
    for (const [id, title] of [['pen', 'Pen'], ['arrow', 'Arrow'], ['text', 'Text'], ['erase', 'Eraser']]) tools.append(button(id, title, () => select(id)))
    for (const [token, name] of [['bad', 'Red'], ['blue', 'Blue'], ['green', 'Green'], ['orange', 'Orange'], ['text', 'Ink']]) {
      const b = button('color', '', () => {
        color = getComputedStyle(b.firstChild).backgroundColor
        for (const item of palette.children) item.setAttribute('aria-pressed', item === b)
      })
      b.setAttribute('aria-label', name)
      b.title = name
      b.replaceChildren(el('i', {style: `background:var(--${token})`}))
      palette.append(b)
    }
    const unit = () => canvas.width / canvas.getBoundingClientRect().width
    const point = e => {
      const rect = canvas.getBoundingClientRect()
      return [(e.clientX - rect.left) * unit(), (e.clientY - rect.top) * canvas.height / rect.height]
    }
    function paint() {
      ctx.clearRect(0, 0, canvas.width, canvas.height)
      ctx.lineJoin = ctx.lineCap = 'round'
      for (const s of strokes) {
        ctx.globalCompositeOperation = s.tool === 'erase' ? 'destination-out' : 'source-over'
        ctx.fillStyle = ctx.strokeStyle = s.color
        ctx.lineWidth = s.size * (s.tool === 'erase' ? 6 : 1)
        const [x, y] = s.points[0], [a, b] = s.points.at(-1)
        if (s.tool === 'text') {
          ctx.font = `600 ${s.size * 5}px system-ui`
          ctx.fillText(s.text, x, y)
          continue
        }
        ctx.beginPath()
        ctx.moveTo(x, y)
        if (s.tool === 'arrow') {
          const angle = Math.atan2(b - y, a - x)
          ctx.lineTo(a, b)
          for (const delta of [-.55, .55]) { ctx.moveTo(a, b); ctx.lineTo(a - Math.cos(angle + delta) * s.size * 4, b - Math.sin(angle + delta) * s.size * 4) }
        } else {
          for (const p of s.points) ctx.lineTo(...p)
          if (s.points.length === 1) ctx.lineTo(x + .01, y)
        }
        ctx.stroke()
      }
      ctx.globalCompositeOperation = 'destination-over'
      ctx.drawImage(image, 0, 0, canvas.width, canvas.height)
      ctx.globalCompositeOperation = 'source-over'
      if (cursor) { ctx.strokeStyle = color; ctx.lineWidth = unit() * 2; ctx.beginPath(); ctx.arc(...cursor, unit() * 9, 0, Math.PI * 2); ctx.stroke() }
      undo.disabled = done.disabled = !strokes.length
      count.textContent = `${strokes.length} ${strokes.length === 1 ? 'mark' : 'marks'}`
    }
    function begin(p) {
      if (tool === 'text' && !label.value.trim()) return label.focus()
      stroke = {tool, color, size: Math.max(1, unit() * 4), text: label.value, points: [p]}
      strokes.push(stroke)
      paint()
    }
    canvas.onpointerdown = e => {
      if (e.button || !e.isPrimary) return
      cursor = null
      pointer = e.pointerId
      canvas.setPointerCapture(pointer)
      begin(point(e))
    }
    canvas.onpointermove = e => {
      if (stroke && pointer === e.pointerId && stroke.tool !== 'text') { stroke.points.push(point(e)); paint() }
    }
    canvas.onlostpointercapture = () => { pointer = stroke = null }
    box.onkeydown = e => {
      if (e.key === 'Escape') return close()
      if (e.target === label) { if (e.key === 'Enter') canvas.focus(); return }
      const key = e.key.toLowerCase(), mode = {d:'pen', a:'arrow', t:'text', e:'erase'}[key]
      if ((e.metaKey || e.ctrlKey) && key === 'z') undo.click()
      else if (e.metaKey || e.ctrlKey || e.altKey) return
      else if (mode) select(mode)
      else if (e.target === canvas && (key.startsWith('arrow') || key === ' ')) {
        const [x, y] = cursor ?? [canvas.width / 2, canvas.height / 2], step = unit() * (e.shiftKey ? 1 : 10)
        cursor = [Math.min(canvas.width, Math.max(0, x + ((key === 'arrowright') - (key === 'arrowleft')) * step)), Math.min(canvas.height, Math.max(0, y + ((key === 'arrowdown') - (key === 'arrowup')) * step))]
        if (key === ' ') { if (stroke) stroke = null; else begin(cursor) }
        else stroke?.points.push(cursor)
        paint()
      } else return
      e.preventDefault()
      e.stopPropagation()
    }
    box.ontoggle = () => { if (!box.matches(':popover-open')) box.remove() }
    document.body.append(box)
    box.showPopover()
    select(tool)
    palette.children[1].click()
    paint()
    canvas.focus()
  }
  ichor.markPicture = markPicture
}
