// Draws `data-qr` as a QR code (ISO 18004): bytes, error correction L, versions 1 to 5. Those have one block of data, and
// up to 106 bytes are more than any link of Ichor. The picture is made here, so no link leaves the browser.
(() => {
  const DATA = [0, 19, 34, 55, 80, 108], CHECK = [0, 7, 10, 15, 20, 26]
  const exp = new Uint8Array(512), log = new Uint8Array(256)
  for (let i = 0, x = 1; i < 255; i++) { exp[i] = exp[i + 255] = x; log[x] = i; x = x << 1 ^ (x & 128 ? 0x11d : 0) }
  const times = (a, b) => a && b ? exp[log[a] + log[b]] : 0
  function check(data, n) {
    let by = [1]
    for (let i = 0; i < n; i++) by = by.map((c, k) => c ^ times(by[k - 1] ?? 0, exp[i])).concat(times(by[i], exp[i]))
    const rest = [...data, ...Array(n).fill(0)]
    for (let i = 0; i < data.length; i++) { const lead = rest[i]; if (lead) by.forEach((c, k) => { rest[i + k] ^= times(c, lead) }) }
    return rest.slice(data.length)
  }
  const masks = [(r, c) => (r + c) % 2, r => r % 2, (r, c) => c % 3, (r, c) => (r + c) % 3, (r, c) => ((r >> 1) + Math.floor(c / 3)) % 2, (r, c) => r * c % 2 + r * c % 3, (r, c) => (r * c % 2 + r * c % 3) % 2, (r, c) => ((r + c) % 2 + r * c % 3) % 2]

  function qr(text) {
    const bytes = [...new TextEncoder().encode(text)], v = DATA.findIndex(n => n >= bytes.length + 2)
    if (v < 1) return null
    const bits = [0, 1, 0, 0, ...Array.from({ length: 8 }, (_, i) => bytes.length >> 7 - i & 1), ...bytes.flatMap(b => Array.from({ length: 8 }, (_, i) => b >> 7 - i & 1)), 0, 0, 0, 0]
    const data = []
    for (let i = 0; i < bits.length; i += 8) data.push(parseInt(bits.slice(i, i + 8).join(''), 2))
    for (let i = 0; data.length < DATA[v]; i++) data.push(i % 2 ? 17 : 236)
    const all = [...data, ...check(data, CHECK[v])].flatMap(b => Array.from({ length: 8 }, (_, i) => b >> 7 - i & 1))
    const size = 17 + 4 * v
    const fixed = Array.from({ length: size }, () => Array(size).fill(null))
    const corner = (top, left) => { for (let r = -1; r < 8; r++) for (let c = -1; c < 8; c++) if (fixed[top + r]?.[left + c] !== undefined) { const d = Math.max(Math.abs(r - 3), Math.abs(c - 3)); fixed[top + r][left + c] = d !== 2 && d < 4 ? 1 : 0 } }
    corner(0, 0); corner(0, size - 7); corner(size - 7, 0)
    if (v > 1) for (let r = -2; r < 3; r++) for (let c = -2; c < 3; c++) fixed[size - 7 + r][size - 7 + c] = Math.max(Math.abs(r), Math.abs(c)) === 1 ? 0 : 1
    for (let i = 8; i < size - 8; i++) fixed[6][i] = fixed[i][6] = 1 - i % 2
    fixed[size - 8][8] = 1
    // The places of the two copies of what kind of code it is.
    const kind = [], kind2 = []
    for (let i = 0; i < 6; i++) kind.push([8, i])
    kind.push([8, 7], [8, 8], [7, 8])
    for (let i = 5; i >= 0; i--) kind.push([i, 8])
    for (let i = 0; i < 7; i++) kind2.push([size - 1 - i, 8])
    for (let i = 0; i < 8; i++) kind2.push([8, size - 8 + i])
    for (const [r, c] of [...kind, ...kind2]) fixed[r][c] = 0

    let best
    masks.forEach((mask, m) => {
      const grid = fixed.map(row => row.slice())
      let n = 0, up = true
      for (let right = size - 1; right > 0; right -= 2) {
        if (right === 6) right = 5
        for (let k = 0; k < size; k++) for (const c of [right, right - 1]) {
          const r = up ? size - 1 - k : k
          if (fixed[r][c] === null) grid[r][c] = (all[n++] ?? 0) ^ (mask(r, c) ? 0 : 1)
        }
        up = !up
      }
      let word = 1 << 3 | m, rest = word << 10
      for (let i = 14; i > 9; i--) if (rest >> i & 1) rest ^= 0x537 << i - 10
      word = (word << 10 | rest) ^ 0x5412
      for (const places of [kind, kind2]) places.forEach(([r, c], i) => { grid[r][c] = word >> 14 - i & 1 })
      let bad = 0
      for (const lines of [grid, grid[0].map((_, c) => grid.map(row => row[c]))]) for (const line of lines) for (const run of line.join('').match(/0+|1+/g)) if (run.length > 4) bad += run.length - 2
      for (let r = 1; r < size; r++) for (let c = 1; c < size; c++) if (grid[r][c] === grid[r - 1][c] && grid[r][c] === grid[r][c - 1] && grid[r][c] === grid[r - 1][c - 1]) bad += 3
      if (!best || bad < best.bad) best = { bad, grid }
    })
    return best.grid
  }

  function draw() {
    for (const el of document.querySelectorAll('[data-qr]:empty')) {
      const grid = qr(el.dataset.qr)
      if (!grid) { el.textContent = 'This address is too long for a picture. Copy the link.'; continue }
      const size = grid.length + 8
      const path = grid.flatMap((row, r) => row.map((on, c) => on ? `M${c + 4} ${r + 4}h1v1h-1z` : '')).join('')
      el.innerHTML = `<svg viewBox="0 0 ${size} ${size}" shape-rendering="crispEdges"><rect width="${size}" height="${size}" fill="#fff"/><path d="${path}" fill="#000" stroke="none"/></svg>`
    }
    // Not every browser can hand something to another app.
    if (navigator.share) for (const el of document.querySelectorAll('[data-share][hidden]')) el.hidden = false
  }
  new MutationObserver(draw).observe(document.documentElement, { childList: true, subtree: true })
  draw()
})()
