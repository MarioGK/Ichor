// Word, Excel and PowerPoint files, their OpenDocument relatives, and EPUB books. The server of the file takes the parts out
// of the archive, with limits (`agent/unpack.blood`). A file with a password is opened here instead, so that the password
// never leaves the browser.
//
// Nothing in a document is trusted: its XML is only read, and what is shown are own elements with text, pictures from the file
// and links to the web that open elsewhere. Macros, scripts and styles of a document are never looked at.
{
  const { el } = ichor.parts, { bytesOf, askPassword, pictureFrom, typeOf, inflate, quiet } = ichor.viewing
  const text = bytes => new TextDecoder(bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le' : bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' : 'utf-8').decode(bytes)
  function xml(words) {
    const doc = new DOMParser().parseFromString(words, 'application/xml')
    if (doc.querySelector('parsererror')) throw Error('This document is damaged.')
    return doc.documentElement
  }
  // Names without their prefix: every program chooses its own.
  const kids = (n, name) => n ? [...n.children].filter(c => !name || c.localName === name) : []
  const kid = (n, ...way) => { for (const name of way) { n = n && [...n.children].find(c => c.localName === name) } return n ?? null }
  const all = (n, name) => n ? [...n.getElementsByTagNameNS('*', name)] : []
  const at = (n, name) => { for (const a of n?.attributes ?? []) if (a.localName === name) return a.value; return null }
  const safeLink = url => /^https?:\/\//i.test(url ?? '') ? url : null
  const link = (url, inner) => el('a', { c: 'document.link', href: url, target: '_blank', rel: 'noopener noreferrer', title: url }, ...inner)

  // --- The parts of a file ---

  // A pack has `names`, `bytes(name)`, `text(name)`, and `url(name)` for pictures, sound and film.
  function served(box, src, names) {
    const have = new Set(names), kept = new Map()
    // Each part needs another bounded read of the archive on the worker. Read them in order even when several
    // slides enter the viewport together, and stop asking for parts of a document that has been closed.
    let ready = Promise.resolve()
    const pack = {
      names: have,
      bytes(name) {
        const part = ready.then(() => {
          if (!box.isConnected) throw Error('The document was closed.')
          return bytesOf(null, src, { inside: name, most: 140e6 })
        })
        ready = part.then(() => {}, () => {})
        return part
      },
      async text(name) {
        if (!have.has(name)) return ''
        if (!kept.has(name)) kept.set(name, pack.bytes(name).then(text))
        return kept.get(name)
      },
      url: async name => have.has(name) ? `${src}&inside=${encodeURIComponent(name)}` : null,
    }
    return pack
  }
  // A ZIP that is already here, after its password was taken off.
  async function local(bytes) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length), entries = new Map(), bad = () => Error('This document is damaged.')
    let end = bytes.length - 22
    while (end >= 0 && end > bytes.length - 70000 && view.getUint32(end, true) !== 0x06054b50) end--
    if (end < 0 || view.getUint32(end, true) !== 0x06054b50) throw bad()
    let p = view.getUint32(end + 16, true)
    for (let i = 0, n = view.getUint16(end + 10, true); i < n; i++) {
      if (p + 46 > bytes.length || view.getUint32(p, true) !== 0x02014b50) throw bad()
      const nameLen = view.getUint16(p + 28, true), name = new TextDecoder().decode(bytes.subarray(p + 46, p + 46 + nameLen))
      entries.set(name, { how: view.getUint16(p + 10, true), size: view.getUint32(p + 20, true), full: view.getUint32(p + 24, true), at: view.getUint32(p + 42, true) })
      p += 46 + nameLen + view.getUint16(p + 30, true) + view.getUint16(p + 32, true)
    }
    const pack = {
      names: new Set(entries.keys()), raw: new Map(),
      async bytes(name) {
        if (pack.raw.has(name)) return pack.raw.get(name)
        const e = entries.get(name)
        if (!e || e.at + 30 > bytes.length) throw bad()
        const from = e.at + 30 + view.getUint16(e.at + 26, true) + view.getUint16(e.at + 28, true), raw = bytes.subarray(from, from + e.size)
        if (e.full > 134e6) throw Error('A part of this file is too large to show.')
        return e.how === 0 ? raw : e.how === 8 ? inflate(raw, e.full, 'deflate-raw') : Promise.reject(bad())
      },
      async text(name) { return pack.names.has(name) ? text(await pack.bytes(name)) : '' },
      async url(name) { return pack.names.has(name) ? pictureFrom(await pack.bytes(name), typeOf(name)) : null },
    }
    return pack
  }

  async function openPack(box, src, size) {
    const url = new URL(src, location.href), [, , kind, id] = url.pathname.split('/')
    const answer = await fetch(`/shelf/${kind}/${id}/inside?path=${encodeURIComponent(url.searchParams.get('path') ?? '')}`, { method: 'POST' })
    if (!answer.ok) throw Error('Ichor does not answer. Try again in a moment.')
    const { error, answer: found } = await answer.json()
    if (!error) {
      const pack = served(box, src, found.map(f => f.name))
      if (!pack.names.has('META-INF/manifest.xml')) return pack
      const manifest = await pack.text('META-INF/manifest.xml')
      return manifest.includes('encryption-data') ? unlockOpen(box, src, size, manifest) : pack
    }
    // A Word, Excel or PowerPoint file with a password is no archive any more.
    const bytes = await bytesOf(box, src, { size, most: 52e6 })
    if (new DataView(bytes.buffer).getUint32(0) !== 0xd0cf11e0) throw Error(error)
    return unlockOffice(box, bytes)
  }

  // --- Passwords ---

  const subtle = () => crypto.subtle ?? (() => { throw Error('Files with a password can only be opened over HTTPS. Download this one.') })()
  const joined = (...parts) => { const out = new Uint8Array(parts.reduce((a, p) => a + p.length, 0)); let i = 0; for (const p of parts) { out.set(p, i); i += p.length } return out }
  const plain64 = words => Uint8Array.from(atob((words ?? '').replace(/\s/g, '')), c => c.charCodeAt(0))
  const number4 = n => new Uint8Array([n, n >> 8, n >> 16, n >> 24])
  // AES-CBC without padding. The browser always wants one, so a block is added that decrypts to a good one.
  async function cbc(key, iv, data) {
    const k = await subtle().importKey('raw', key, 'AES-CBC', false, ['encrypt', 'decrypt'])
    const last = data.subarray(data.length - 16)
    const more = new Uint8Array(await subtle().encrypt({ name: 'AES-CBC', iv: last }, k, new Uint8Array(0)))
    return new Uint8Array(await subtle().decrypt({ name: 'AES-CBC', iv }, k, joined(data, more.subarray(0, 16))))
  }
  // Single blocks are CBC with an empty start, one by one.
  async function ecb(key, data) {
    const out = new Uint8Array(data.length), zero = new Uint8Array(16)
    const all = await cbc(key, zero, data)
    for (let i = 0; i < data.length; i++) out[i] = all[i] ^ (i < 16 ? 0 : data[i - 16])
    return out
  }
  const same = (a, b) => a.length === b.length && a.every((x, i) => x === b[i])

  // The two streams of a locked Office file, out of the old container format of Microsoft.
  function streams(bytes) {
    const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.length), bad = () => Error('This document is damaged.')
    const sector = 1 << v.getUint16(30, true), small = 1 << v.getUint16(32, true)
    if (![512, 4096].includes(sector) || small !== 64) throw bad()
    const place = n => (n + 1) * sector, most = Math.ceil(bytes.length / sector)
    const table = []
    for (let i = 0; i < 109; i++) { const n = v.getUint32(76 + i * 4, true); if (n < 0xfffffffa) table.push(n) }
    for (let n = v.getUint32(68, true), k = 0; n < 0xfffffffa && k++ < most;) {
      if (place(n) + sector > bytes.length) throw bad()
      for (let i = 0; i < sector / 4 - 1; i++) { const x = v.getUint32(place(n) + i * 4, true); if (x < 0xfffffffa) table.push(x) }
      n = v.getUint32(place(n) + sector - 4, true)
    }
    const next = n => { const p = place(table[Math.floor(n / (sector / 4))]) + (n % (sector / 4)) * 4; if (!(p + 4 <= bytes.length)) throw bad(); return v.getUint32(p, true) }
    const chain = start => { const out = []; for (let n = start; n < 0xfffffffa; n = next(n)) { if (out.length > most || place(n) > bytes.length) throw bad(); out.push(bytes.subarray(place(n), place(n) + sector)) } return joined(...out) }
    const folder = chain(v.getUint32(48, true)), dv = new DataView(folder.buffer)
    const files = {}
    let mini = null
    const shortTable = chain(v.getUint32(60, true)), sv = new DataView(shortTable.buffer)
    for (let p = 0; p + 128 <= folder.length; p += 128) {
      const len = dv.getUint16(p + 64, true), name = new TextDecoder('utf-16le').decode(folder.subarray(p, p + Math.max(0, len - 2))), start = dv.getUint32(p + 116, true), size = dv.getUint32(p + 120, true)
      if (folder[p + 66] === 5) { mini = chain(start); continue }
      if (folder[p + 66] !== 2 || !['EncryptionInfo', 'EncryptedPackage'].includes(name)) continue
      if (size >= 4096) files[name] = chain(start).subarray(0, size)
      else {
        const parts = []
        for (let n = start, k = 0; n < 0xfffffffa && k++ < 100; n = sv.getUint32(n * 4, true)) parts.push(mini.subarray(n * 64, n * 64 + 64))
        files[name] = joined(...parts).subarray(0, size)
      }
    }
    if (!files.EncryptionInfo || !files.EncryptedPackage) throw Error('This is a file of an old Office version. Ichor shows docx, xlsx and pptx.')
    return files
  }

  async function unlockOffice(box, bytes) {
    const { EncryptionInfo: info, EncryptedPackage: pkg } = streams(bytes), v = new DataView(info.buffer, info.byteOffset, info.length)
    const size = Number(new DataView(pkg.buffer, pkg.byteOffset).getBigUint64(0, true)), major = v.getUint16(0, true), minor = v.getUint16(2, true)
    if (size > 52e6) throw Error('This document is too large to open here.')
    const hashed = async (name, ...parts) => new Uint8Array(await subtle().digest(name, joined(...parts)))
    const wide = words => { const out = new Uint8Array(words.length * 2); for (let i = 0; i < words.length; i++) { out[i * 2] = words.charCodeAt(i); out[i * 2 + 1] = words.charCodeAt(i) >> 8 } return out }
    const spin = async (name, salt, words, turns) => { let h = await hashed(name, salt, wide(words)); for (let i = 0; i < turns; i++) h = await hashed(name, number4(i), h); return h }
    if (major === 4 && minor === 4) {
      const doc = xml(text(info.subarray(8))), data = all(doc, 'keyData')[0], key = all(doc, 'encryptedKey')[0]
      const read = n => ({ hash: { SHA1: 'SHA-1', SHA256: 'SHA-256', SHA384: 'SHA-384', SHA512: 'SHA-512' }[at(n, 'hashAlgorithm')], bytes: Number(at(n, 'keyBits')) / 8, salt: plain64(at(n, 'saltValue')) })
      const d = read(data), k = read(key), turns = Number(at(key, 'spinCount'))
      if (!d.hash || !k.hash || at(data, 'cipherAlgorithm') !== 'AES' || at(data, 'cipherChaining') !== 'ChainingModeCBC' || ![16, 24, 32].includes(d.bytes) || !(turns <= 1e6)) throw Error('This document is locked in a way that Ichor does not know.')
      const fill = (h, n) => { const out = new Uint8Array(n).fill(0x36); out.set(h.subarray(0, n)); return out }
      return askPassword(box, async words => {
        const secret = await spin(k.hash, k.salt, words, turns)
        const open = async (value, block) => cbc(fill(await hashed(k.hash, secret, new Uint8Array(block)), k.bytes), fill(k.salt, 16), plain64(at(key, value)))
        const proof = await open('encryptedVerifierHashInput', [0xfe, 0xa7, 0xd2, 0x76, 0x3b, 0x4b, 0x9e, 0x79]), want = await open('encryptedVerifierHashValue', [0xd7, 0xaa, 0x0f, 0x6d, 0x30, 0x61, 0x34, 0x4e])
        const have = await hashed(k.hash, proof.subarray(0, k.salt.length))
        if (!same(have, want.subarray(0, have.length))) return null
        const real = (await open('encryptedKeyValue', [0x14, 0x6e, 0x0b, 0xe7, 0xab, 0xac, 0xd0, 0xd6])).subarray(0, d.bytes), out = new Uint8Array(size)
        for (let from = 0; from < size; from += 4096) {
          const n = Math.min(size - from, 4096), iv = fill(await hashed(d.hash, d.salt, number4(from / 4096)), 16)
          out.set((await cbc(real, iv, pkg.subarray(8 + from, 8 + from + Math.ceil(n / 16) * 16))).subarray(0, n), from)
        }
        return local(out)
      })
    }
    if (minor !== 2) throw Error('This document is locked in a way that Ichor does not know.')
    const p = 12 + v.getUint32(8, true), bits = v.getUint32(28, true), salt = info.subarray(p + 4, p + 20)
    return askPassword(box, async words => {
      const h = await hashed('SHA-1', await spin('SHA-1', salt, words, 50000), number4(0))
      const half = async x => { const b = new Uint8Array(64).fill(x); h.forEach((y, i) => { b[i] = y ^ x }); return hashed('SHA-1', b) }
      const key = joined(await half(0x36), await half(0x5c)).subarray(0, bits / 8)
      const proof = await ecb(key, info.subarray(p + 20, p + 36)), want = await ecb(key, info.subarray(p + 40, p + 72))
      if (!same(await hashed('SHA-1', proof), want.subarray(0, 20))) return null
      return local((await ecb(key, pkg.subarray(8, 8 + Math.ceil(size / 16) * 16))).slice(0, size))
    })
  }

  // An OpenDocument file locks each of its parts.
  async function unlockOpen(box, src, size, manifest) {
    const pack = await local(await bytesOf(box, src, { size, most: 52e6 })), parts = []
    for (const e of all(xml(manifest), 'file-entry')) {
      const lock = kid(e, 'encryption-data')
      if (!lock) continue
      const how = kid(lock, 'algorithm'), key = kid(lock, 'key-derivation'), start = kid(lock, 'start-key-generation')
      const bits = /aes(128|192|256)-cbc$/.exec(at(how, 'algorithm-name') ?? '')?.[1]
      if (!bits || !/pbkdf2$/i.test(at(key, 'key-derivation-name') ?? '')) throw Error('This document is locked in a newer way that Ichor does not know. Save it with a password in the ODF 1.2 format, or download it.')
      parts.push({ name: at(e, 'full-path'), size: Number(at(e, 'size')), bits: Number(bits), iv: plain64(at(how, 'initialisation-vector')), salt: plain64(at(key, 'salt')), turns: Number(at(key, 'iteration-count')),
        first: /sha256$/i.test(at(start, 'start-key-generation-name') ?? '') ? 'SHA-256' : 'SHA-1', check: /sha256/i.test(at(lock, 'checksum-type') ?? '') ? 'SHA-256' : 'SHA-1', sum: plain64(at(lock, 'checksum')) })
    }
    if (parts.some(p => !(p.turns > 0 && p.turns <= 1e6)) || parts.reduce((a, p) => a + p.size, 0) > 134e6) throw Error('This document is too large to open here.')
    return askPassword(box, async words => {
      const starts = {}
      for (const p of parts) {
        const base = starts[p.first] ??= await subtle().digest(p.first, new TextEncoder().encode(words))
        const key = new Uint8Array(await subtle().deriveBits({ name: 'PBKDF2', hash: 'SHA-1', salt: p.salt, iterations: p.turns }, await subtle().importKey('raw', base, 'PBKDF2', false, ['deriveBits']), p.bits))
        const padded = await cbc(key, p.iv, await pack.bytes(p.name)), fill = padded[padded.length - 1], raw = padded.subarray(0, padded.length - fill)
        if (!same(new Uint8Array(await subtle().digest(p.check, raw.subarray(0, 1024))), p.sum)) return null
        pack.raw.set(p.name, await inflate(raw, p.size, 'deflate-raw'))
      }
      return pack
    })
  }

  // --- Pages of text ---

  // Puts blocks onto sheets of paper. A new sheet starts where the document says so.
  function paper() {
    const root = el('div', { class: 'document' })
    let sheet = null
    return { root, page() { sheet = null }, put(...blocks) { if (!sheet) { if (root.childElementCount >= 2000) return; sheet = el('div', { class: 'sheet-page' }); root.append(sheet) } sheet.append(...blocks) } }
  }
  const css = o => Object.entries(o).filter(([, v]) => v).map(([k, v]) => `${k}: ${v}`).join('; ') || null
  const hex = c => /^[0-9a-fA-F]{6}$/.test(c ?? '') ? '#' + c : null
  const points = (n, least = 6, most = 96) => Number.isFinite(n) && n > 0 ? Math.min(Math.max(n, least), most) + 'pt' : null

  const relations = async (pack, part) => {
    const cut = part.lastIndexOf('/') + 1, words = await pack.text(`${part.slice(0, cut)}_rels/${part.slice(cut)}.rels`), out = new Map()
    if (words) for (const r of kids(xml(words))) out.set(at(r, 'Id'), { to: at(r, 'TargetMode') === 'External' ? at(r, 'Target') : path(part.slice(0, cut), at(r, 'Target')), type: (at(r, 'Type') ?? '').split('/').pop(), out: at(r, 'TargetMode') === 'External' })
    return out
  }
  function path(folder, to) {
    const parts = (to ?? '').startsWith('/') ? [] : folder.split('/').filter(Boolean)
    for (const p of (to ?? '').split('/')) { if (p === '..') parts.pop(); else if (p && p !== '.') parts.push(p) }
    return parts.join('/')
  }

  async function word(pack) {
    const main = [...(await relations(pack, '')).values()].find(r => r.type === 'officeDocument')?.to ?? 'word/document.xml'
    const rels = await relations(pack, main), folder = main.slice(0, main.lastIndexOf('/') + 1)
    const styleText = await pack.text(folder + 'styles.xml'), numberText = await pack.text(folder + 'numbering.xml')
    const styles = new Map(), on = n => n && !['0', 'false', 'none'].includes(at(n, 'val') ?? '')
    const run = p => p ? { bold: kid(p, 'b') ? on(kid(p, 'b')) : undefined, italic: kid(p, 'i') ? on(kid(p, 'i')) : undefined, under: kid(p, 'u') ? on(kid(p, 'u')) : undefined, strike: kid(p, 'strike') ? on(kid(p, 'strike')) : undefined,
      size: Number(at(kid(p, 'sz'), 'val')) / 2 || undefined, color: hex(at(kid(p, 'color'), 'val')) ?? undefined, high: { yellow: '#fff3a0', green: '#b9f6ca', cyan: '#b2ebf2', red: '#ffcdd2', magenta: '#f8bbd0', lightGray: '#e0e0e0' }[at(kid(p, 'highlight'), 'val')], raise: { superscript: 'super', subscript: 'sub' }[at(kid(p, 'vertAlign'), 'val')], hidden: on(kid(p, 'vanish')) || undefined } : {}
    const para = p => p ? { align: { center: 'center', right: 'right', end: 'right', both: 'justify' }[at(kid(p, 'jc'), 'val')], left: Number(at(kid(p, 'ind'), 'left') ?? at(kid(p, 'ind'), 'start')) / 20 || undefined, first: Number(at(kid(p, 'ind'), 'firstLine')) / 20 || undefined, before: Number(at(kid(p, 'spacing'), 'before')) / 20 || undefined, after: Number(at(kid(p, 'spacing'), 'after')) / 20 || undefined,
      level: at(kid(p, 'outlineLvl'), 'val') ?? undefined, breaks: on(kid(p, 'pageBreakBefore')) || undefined, list: at(kid(p, 'numPr', 'numId'), 'val') ?? undefined, depth: Number(at(kid(p, 'numPr', 'ilvl'), 'val')) || undefined } : {}
    const only = o => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined))
    if (styleText) for (const s of kids(xml(styleText), 'style')) styles.set(at(s, 'styleId'), { name: at(kid(s, 'name'), 'val') ?? '', on: at(kid(s, 'basedOn'), 'val'), run: only(run(kid(s, 'rPr'))), para: only(para(kid(s, 'pPr'))), usual: at(s, 'default') === '1' && at(s, 'type') === 'paragraph' })
    const styled = (id, what, deep = 0) => { const s = styles.get(id); return s && deep < 12 ? { ...styled(s.on, what, deep + 1), ...s[what] } : {} }
    const usual = [...styles.entries()].find(([, s]) => s.usual)?.[0]
    const lists = new Map()
    if (numberText) {
      const n = xml(numberText), kinds = new Map(kids(n, 'abstractNum').map(a => [at(a, 'abstractNumId'), kids(a, 'lvl').map(l => ({ how: at(kid(l, 'numFmt'), 'val'), text: at(kid(l, 'lvlText'), 'val') ?? '', start: Number(at(kid(l, 'start'), 'val') ?? 1) }))]))
      for (const x of kids(n, 'num')) lists.set(at(x, 'numId'), { levels: kinds.get(at(kid(x, 'abstractNumId'), 'val')) ?? [], counts: [] })
    }
    const roman = n => { let out = ''; for (const [v, s] of [[1000, 'm'], [900, 'cm'], [500, 'd'], [400, 'cd'], [100, 'c'], [90, 'xc'], [50, 'l'], [40, 'xl'], [10, 'x'], [9, 'ix'], [5, 'v'], [4, 'iv'], [1, 'i']]) while (n >= v) { out += s; n -= v } return out }
    const counted = (n, how) => how === 'lowerLetter' ? String.fromCharCode(96 + (n - 1) % 26 + 1) : how === 'upperLetter' ? String.fromCharCode(64 + (n - 1) % 26 + 1) : how === 'lowerRoman' ? roman(n) : how === 'upperRoman' ? roman(n).toUpperCase() : String(n)
    const out = paper(), images = []

    async function picture(n) {
      const id = at(all(n, 'blip')[0], 'embed') ?? at(all(n, 'imagedata')[0], 'id'), rel = rels.get(id), size = all(n, 'extent')[0]
      const parts = []
      if (rel && !rel.out) {
        const img = el('img', { alt: at(all(n, 'docPr')[0], 'descr') || 'Picture', style: size ? `width: ${Math.min(Number(at(size, 'cx')) / 9525, 736)}px` : null })
        images.push(pack.url(rel.to).then(u => { if (u) img.src = u; else img.remove() }))
        parts.push(img)
      }
      for (const t of all(n, 'txbxContent').slice(0, 1)) parts.push(el('div', { class: 'text-box' }, ...await blocks(t, true)))
      return parts
    }
    // The words of a paragraph. A page break inside of it ends the sheet after it.
    async function inline(n, base, state) {
      const parts = []
      for (const c of n.children) {
        if (['ins', 'smartTag', 'sdt', 'sdtContent', 'fldSimple'].includes(c.localName)) parts.push(...await inline(c, base, state))
        else if (c.localName === 'hyperlink') {
          const inner = await inline(c, base, state), rel = rels.get(at(c, 'id')), url = rel?.out && safeLink(rel.to)
          parts.push(...(url ? [link(url, inner)] : inner))
        } else if (c.localName === 'oMath' || c.localName === 'oMathPara') parts.push(el('i', {}, c.textContent))
        else if (c.localName === 'r') {
          const p = kid(c, 'rPr'), f = { ...base, ...styled(at(kid(p, 'rStyle'), 'val'), 'run'), ...only(run(p)) }
          if (f.hidden) continue
          const inner = []
          for (const x of c.children) {
            if (x.localName === 't') inner.push(x.textContent)
            else if (x.localName === 'tab') inner.push('\t')
            else if (x.localName === 'noBreakHyphen') inner.push('\u2011')
            else if (x.localName === 'br' || x.localName === 'cr') { if (at(x, 'type') === 'page') state.after = true; else inner.push(el('br')) }
            else if (x.localName === 'lastRenderedPageBreak') state.before = !parts.length && !inner.length ? true : state.before
            else if (x.localName === 'drawing' || x.localName === 'pict') inner.push(...await picture(x))
            else if (x.localName === 'AlternateContent') { const choice = kid(x, 'Choice') ?? kid(x, 'Fallback'); if (choice) inner.push(...await picture(choice)) }
            else if (x.localName === 'footnoteReference') { state.notes.push(at(x, 'id')); inner.push(el('sup', {}, String(state.notes.length))) }
          }
          if (!inner.length) continue
          const style = css({ 'font-weight': f.bold && 600, 'font-style': f.italic && 'italic', 'text-decoration': [f.under && 'underline', f.strike && 'line-through'].filter(Boolean).join(' '), 'font-size': points(f.size), color: f.color, background: f.high, 'vertical-align': f.raise })
          parts.push(...(style ? [el('span', { style }, ...inner)] : inner))
        }
      }
      return parts
    }
    const state = { notes: [], after: false, before: false }
    async function paragraph(n) {
      const p = kid(n, 'pPr'), id = at(kid(p, 'pStyle'), 'val') ?? usual, s = styles.get(id), f = { ...styled(id, 'para'), ...only(para(p)) }
      state.after = state.before = false
      const inner = await inline(n, styled(id, 'run'), state)
      const level = /^heading (\d)$/i.exec(s?.name ?? '')?.[1] ?? (/^title$/i.test(s?.name ?? '') ? 1 : 0)
      const list = f.list && f.list !== '0' && lists.get(f.list), style = { 'text-align': f.align, 'margin-left': f.left && f.left + 'pt', 'text-indent': f.first && f.first + 'pt', 'margin-top': f.before && Math.min(f.before, 60) + 'pt', 'margin-bottom': f.after && Math.min(f.after, 60) + 'pt' }
      if (list) {
        const d = f.depth ?? 0, l = list.levels[d] ?? { how: 'bullet', text: '•', start: 1 }
        list.counts[d] = (list.counts[d] ?? l.start - 1) + 1
        list.counts.length = d + 1
        const sign = l.how === 'bullet' ? '•' : l.text.replace(/%(\d)/g, (_, k) => counted(list.counts[k - 1] ?? 1, list.levels[k - 1]?.how))
        inner.unshift(el('span', { class: 'list-sign' }, sign))
        style['margin-left'] = (d + 1) * 20 + 'pt'
        style['text-indent'] = '-16pt'
      }
      return { block: el(level ? 'h' + Math.min(level, 6) : 'p', { style: css(style) }, ...inner), before: f.breaks || state.before, after: state.after }
    }
    async function table(n) {
      const body = el('tbody')
      for (const r of kids(n, 'tr').slice(0, 5000)) {
        const row = el('tr')
        for (const c of kids(r, 'tc')) {
          const p = kid(c, 'tcPr'), merge = kid(p, 'vMerge')
          if (merge && at(merge, 'val') !== 'restart') { row.append(el('td', { class: 'joined' })); continue }
          row.append(el('td', { colspan: Number(at(kid(p, 'gridSpan'), 'val')) || null, style: css({ background: hex(at(kid(p, 'shd'), 'fill')) }) }, ...await blocks(c, true)))
        }
        body.append(row)
      }
      return el('table', { class: 'paper-table' }, body)
    }
    async function blocks(n, inner) {
      const list = []
      const put = (...b) => inner ? list.push(...b) : out.put(...b)
      for (const c of n.children) {
        if (c.localName === 'p') {
          const { block, before, after } = await paragraph(c)
          if (before && !inner) out.page()
          put(block)
          if (after && !inner) out.page()
          const section = kid(c, 'pPr', 'sectPr')
          if (section && !inner && at(kid(section, 'type'), 'val') !== 'continuous') out.page()
        } else if (c.localName === 'tbl') put(await table(c))
        else if (c.localName === 'sdt') { const b = await blocks(kid(c, 'sdtContent') ?? c, inner); if (inner) list.push(...b) }
      }
      return list
    }
    const body = kid(xml(await pack.text(main)), 'body')
    if (!body) throw Error('This document is damaged.')
    await blocks(body, false)
    if (state.notes.length) {
      const notes = new Map(kids(xml(await pack.text(folder + 'footnotes.xml') || '<a/>'), 'footnote').map(f => [at(f, 'id'), f.textContent.trim()]))
      out.put(el('hr'), ...state.notes.map((id, i) => el('p', { class: 'note' }, `${i + 1} ${notes.get(id) ?? ''}`)))
    }
    await Promise.all(images)
    return out.root
  }

  // --- Sheets ---

  const ROW = 24, MOST_ROWS = 250000, MOST_COLUMNS = 1024
  const letters = n => { let out = ''; for (n++; n > 0; n = Math.floor((n - 1) / 26)) out = String.fromCharCode(65 + (n - 1) % 26) + out; return out }
  // `sheets` is a list of names, and `load(i)` gives {rows: sparse list of lists of cells, widths, cut}. A cell is its text, or
  // [text, kind] with n for a number and b for bold.
  function book(names, load) {
    const root = el('div', { class: 'sheet workbook' }), about = el('p', { class: 'muted small', role: 'status' }), box = el('div', { class: 'sheet-box', tabindex: '0', role: 'table' }), tabs = el('div', { class: 'tabs', role: 'group', 'aria-label': 'Sheets' })
    let turn = 0
    const show = async i => {
      const mine = ++turn
      for (const [n, t] of [...tabs.children].entries()) t.setAttribute('aria-pressed', n === i)
      about.textContent = 'Loading…'
      box.replaceChildren()
      let sheet
      try { sheet = await load(i) } catch (e) { about.textContent = e.message; return }
      if (mine !== turn) return
      const rows = sheet.rows, count = rows.length, columns = Math.min(MOST_COLUMNS, sheet.columns)
      about.textContent = `${count.toLocaleString('en')} ${count === 1 ? 'row' : 'rows'}, ${columns} ${columns === 1 ? 'column' : 'columns'}` + (sheet.cut ? '. Only the first 250,000 rows and 1,024 columns are shown.' : '')
      if (!count) return
      const lefts = [56]
      for (let c = 0; c < columns; c++) lefts.push(lefts[c] + Math.min(Math.max(sheet.widths[c] ?? 90, 40), 420))
      const wide = lefts[columns], head = el('div', { class: 'book-head', style: `width: ${wide}px` }), body = el('div', { class: 'book-body', style: `width: ${wide}px; height: ${count * ROW}px` })
      box.replaceChildren(head, body)
      box.scrollTop = box.scrollLeft = 0
      let last = ''
      const draw = () => {
        const from = Math.max(0, Math.floor(box.scrollTop / ROW) - 8), to = Math.min(count, from + Math.ceil(box.clientHeight / ROW) + 20)
        let a = 0
        while (a < columns - 1 && lefts[a + 1] < box.scrollLeft) a++
        let b = a
        while (b < columns && lefts[b] < box.scrollLeft + box.clientWidth) b++
        const key = `${from}:${to}:${a}:${b}`
        if (key === last) return
        last = key
        const cell = (c, words, kind = '') => el('span', { class: kind, style: `left: ${lefts[c]}px; width: ${lefts[c + 1] - lefts[c]}px`, title: words.length > 30 ? words.slice(0, 2000) : null }, words)
        head.replaceChildren(...Array.from({ length: b - a }, (_, k) => cell(a + k, letters(a + k))))
        const out = []
        for (let r = from; r < to; r++) {
          const row = rows[r], line = el('div', { class: 'book-row', role: 'row', style: `top: ${r * ROW}px` }, el('b', { style: `left: ${box.scrollLeft}px` }, String(r + 1)))
          if (row) for (let c = a; c < b; c++) { const x = row[c]; if (x != null && x !== '') line.append(typeof x === 'string' ? cell(c, x) : cell(c, x[0], x[1])) }
          out.push(line)
        }
        body.replaceChildren(...out)
      }
      box.onscroll = () => requestAnimationFrame(draw)
      root.sizes?.disconnect()
      root.sizes = new ResizeObserver(() => { last = ''; draw() })
      root.sizes.observe(box)
      draw()
    }
    tabs.append(...names.map((n, i) => el('button', { c: 'book.sheet', class: 'btn ghost', 'aria-pressed': 'false', onclick: () => show(i) }, n)))
    root.append(about, box, tabs)
    root.start = () => show(0)
    return root
  }

  // A number as its format says: dates, percent, thousands and decimals.
  const BUILT = { 1: '0', 2: '0.00', 3: '#,##0', 4: '#,##0.00', 9: '0%', 10: '0.00%', 11: '0.00E+00', 14: 'yyyy-mm-dd', 15: 'd-mmm-yy', 16: 'd-mmm', 17: 'mmm-yy', 18: 'h:mm AM/PM', 19: 'h:mm:ss AM/PM', 20: 'h:mm', 21: 'h:mm:ss', 22: 'yyyy-mm-dd h:mm', 37: '#,##0', 38: '#,##0', 39: '#,##0.00', 40: '#,##0.00', 45: 'mm:ss', 46: '[h]:mm:ss', 47: 'mm:ss.0' }
  function shown(value, format, late) {
    const n = Number(value)
    if (!Number.isFinite(n)) return value
    if (!format || /^general$/i.test(format)) return String(Number(n.toPrecision(12)))
    const parts = format.split(';'), mine = (n < 0 && parts[1] ? parts[1] : n === 0 && parts[2] ? parts[2] : parts[0]).replace(/\[(?!h+\]|m+\]|s+\])[^\]]*\]/gi, ''), bare = mine.replace(/"[^"]*"|\\./g, '')
    if (/[ymdhs]/i.test(bare.replace(/am\/pm/gi, '')) && !/[#0]/.test(bare.replace(/\.0+/, ''))) {
      const ms = Math.round((n + (late ? 1462 : 0) - (n < 60 && !late ? 25568 : 25569)) * 86400000), d = new Date(ms)
      if (Number.isNaN(d.getTime())) return value
      const two = x => String(x).padStart(2, '0'), months = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'], days = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'], noon = /am\/pm/i.test(mine)
      let clock = false
      return mine.replace(/"([^"]*)"|\\(.)|\[h+\]|am\/pm|y+|m+|d+|h+|s+(\.0+)?|_./gi, (t, quoted, one) => {
        if (quoted !== undefined) return quoted
        if (one) return one
        const l = t.toLowerCase(), k = l[0]
        if (l === 'am/pm') return d.getUTCHours() < 12 ? 'AM' : 'PM'
        if (k === '[') { clock = true; return String(Math.floor(n * 24)) }
        if (k === '_') return ' '
        if (k === 'y') return l.length > 2 ? d.getUTCFullYear() : two(d.getUTCFullYear() % 100)
        if (k === 'd') return l.length === 1 ? d.getUTCDate() : l.length === 2 ? two(d.getUTCDate()) : l.length === 3 ? days[d.getUTCDay()].slice(0, 3) : days[d.getUTCDay()]
        if (k === 'h') { clock = true; const h = noon ? d.getUTCHours() % 12 || 12 : d.getUTCHours(); return l.length > 1 ? two(h) : h }
        if (k === 's') return two(d.getUTCSeconds())
        if (clock && l.length <= 2) { clock = false; return l.length > 1 ? two(d.getUTCMinutes()) : d.getUTCMinutes() }
        return l.length === 1 ? d.getUTCMonth() + 1 : l.length === 2 ? two(d.getUTCMonth() + 1) : l.length === 3 ? months[d.getUTCMonth()].slice(0, 3) : months[d.getUTCMonth()]
      })
    }
    const slots = bare.match(/[#0?][#0?,]*(\.[#0?]+)?(E[+-]?0+)?/i)
    if (!slots) return mine.replace(/"([^"]*)"|\\(.)|_./g, (t, q, o) => q ?? o ?? '').replace('@', value)
    const percent = bare.includes('%'), x = (n < 0 && parts[1] ? -n : n) * (percent ? 100 : 1), places = (slots[1] ?? '.').length - 1, least = (slots[1] ?? '').replace(/[^0]/g, '').length
    const words = slots[2] ? x.toExponential(places).toUpperCase().replace(/E([+-])(\d)$/, 'E$10$2') : x.toLocaleString('en-US', { minimumFractionDigits: least, maximumFractionDigits: places, useGrouping: slots[0].split('.')[0].includes(',') })
    const put = mine.replace(/"([^"]*)"|\\(.)|_./g, (t, q, o) => q !== undefined ? `\u0001${q}\u0001` : o ? `\u0001${o}\u0001` : '')
    return put.replace(/[#0?][#0?,]*(\.[#0?]+)?(E[+-]?0+)?/i, () => words).replace(/[*\u0001]/g, '').trim()
  }

  const unescaped = t => t.includes('&') ? t.replace(/&(?:lt|gt|amp|quot|apos|#(\d+)|#x([\da-f]+));/gi, (m, d, h) => d ? String.fromCodePoint(Math.min(+d, 0x10ffff)) : h ? String.fromCodePoint(Math.min(parseInt(h, 16), 0x10ffff)) : { '&lt;': '<', '&gt;': '>', '&amp;': '&', '&quot;': '"', '&apos;': "'" }[m.toLowerCase()]) : t
  const words = part => { let out = ''; for (const m of part.replace(/<(?:\w+:)?rPh\b[\s\S]*?<\/(?:\w+:)?rPh>/g, '').matchAll(/<(?:\w+:)?t(?:\s[^>]*)?>([\s\S]*?)<\/(?:\w+:)?t>/g)) out += unescaped(m[1]); return out }
  async function excel(pack) {
    const main = [...(await relations(pack, '')).values()].find(r => r.type === 'officeDocument')?.to ?? 'xl/workbook.xml', rels = await relations(pack, main), w = xml(await pack.text(main)), folder = main.slice(0, main.lastIndexOf('/') + 1)
    const late = ['1', 'true'].includes(at(kid(w, 'workbookPr'), 'date1904')), sheets = kids(kid(w, 'sheets'), 'sheet').filter(s => !/hidden/i.test(at(s, 'state') ?? '')).map(s => ({ name: at(s, 'name'), part: rels.get(at(s, 'id'))?.to })).filter(s => pack.names.has(s.part))
    if (!sheets.length) throw Error('This workbook has no sheet with cells.')
    const shared = [], formats = [], own = new Map()
    for (const m of (await pack.text(folder + 'sharedStrings.xml')).matchAll(/<(?:\w+:)?si\b[^>]*?(?:\/>|>([\s\S]*?)<\/(?:\w+:)?si>)/g)) shared.push(words(m[1] ?? ''))
    const styleText = await pack.text(folder + 'styles.xml')
    if (styleText) {
      const s = xml(styleText), fonts = kids(kid(s, 'fonts'), 'font').map(f => !!kid(f, 'b') && at(kid(f, 'b'), 'val') !== '0')
      for (const f of kids(kid(s, 'numFmts'), 'numFmt')) own.set(at(f, 'numFmtId'), at(f, 'formatCode'))
      for (const x of kids(kid(s, 'cellXfs'), 'xf')) formats.push({ format: own.get(at(x, 'numFmtId')) ?? BUILT[at(x, 'numFmtId')] ?? '', bold: fonts[at(x, 'fontId')] })
    }
    return book(sheets.map(s => s.name), async i => {
      const t = await pack.text(sheets[i].part), rows = [], widths = []
      let columns = 0, cut = false
      for (const c of (t.match(/<(?:\w+:)?cols>[\s\S]*?<\/(?:\w+:)?cols>/)?.[0] ?? '').matchAll(/<(?:\w+:)?col\b([^>]*)>/g)) {
        const g = n => Number(c[1].match(new RegExp(`\\b${n}="([^"]*)"`))?.[1])
        for (let k = g('min'); k <= Math.min(g('max'), MOST_COLUMNS); k++) widths[k - 1] = g('width') * 7 + 5
      }
      // A sheet can be very long, so its text is read once from the start to the end instead of as a tree.
      const find = /<(?:\w+:)?row\b([^>]*)>|<(?:\w+:)?c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/(?:\w+:)?c>)/g
      let row = -1, column = -1
      for (let m; (m = find.exec(t));) {
        if (m[1] !== undefined) { row = Number(m[1].match(/\br="(\d+)"/)?.[1] ?? row + 2) - 1; column = -1; if (row >= MOST_ROWS) { cut = true; break } continue }
        const ref = m[2].match(/\br="([A-Z]+)\d+"/)?.[1]
        column = ref ? [...ref].reduce((a, x) => a * 26 + x.charCodeAt(0) - 64, 0) - 1 : column + 1
        if (column >= MOST_COLUMNS) { cut = true; continue }
        if (!m[3] || row < 0) continue
        const kind = m[2].match(/\bt="(\w+)"/)?.[1] ?? 'n', style = formats[m[2].match(/\bs="(\d+)"/)?.[1]], raw = unescaped(m[3].match(/<(?:\w+:)?v[^>]*>([\s\S]*?)<\/(?:\w+:)?v>/)?.[1] ?? '')
        const value = kind === 's' ? shared[raw] ?? '' : kind === 'inlineStr' ? words(m[3]) : kind === 'b' ? (raw === '1' ? 'TRUE' : 'FALSE') : kind === 'n' && raw !== '' ? shown(raw, style?.format, late) : raw
        if (value === '') continue
        const css = [kind === 'n' && 'n', style?.bold && 'b'].filter(Boolean).join(' ')
        ;(rows[row] ??= [])[column] = css ? [String(value), css] : String(value)
        columns = Math.max(columns, column + 1)
      }
      return { rows, columns, widths, cut }
    })
  }

  // --- Slides ---

  function slides(width, height, count, draw) {
    const root = el('div', { class: 'document slides' })
    const seen = new IntersectionObserver(list => { for (const e of list) if (e.isIntersecting) { seen.unobserve(e.target); const n = Number(e.target.dataset.n), board = e.target.firstElementChild; draw(n, board).catch(() => board.replaceChildren(quiet('This slide cannot be shown.', true))) } }, { rootMargin: '800px' })
    const size = new ResizeObserver(() => { for (const s of root.children) if (s.classList.contains('slide')) s.style.setProperty('--scale', s.clientWidth / width) })
    for (let i = 0; i < Math.min(count, 2000); i++) {
      const s = el('div', { class: 'slide', 'data-n': i, style: `aspect-ratio: ${width} / ${height}`, 'aria-label': `Slide ${i + 1}` }, el('div', { class: 'slide-board', style: `width: ${width}px; height: ${height}px` }))
      root.append(s, el('span', { class: 'muted small num' }, `${i + 1} of ${count}`))
      seen.observe(s)
    }
    size.observe(root)
    return root
  }
  const spot = b => `left: ${b.x}px; top: ${b.y}px; width: ${b.w}px; height: ${b.h}px;`

  async function power(pack) {
    const main = [...(await relations(pack, '')).values()].find(r => r.type === 'officeDocument')?.to ?? 'ppt/presentation.xml', rels = await relations(pack, main), p = xml(await pack.text(main)), size = kid(p, 'sldSz'), px = n => Number(n ?? 0) / 9525
    const width = px(at(size, 'cx')) || 960, height = px(at(size, 'cy')) || 540, parts = kids(kid(p, 'sldIdLst'), 'sldId').map(s => rels.get([...s.attributes].find(a => a.localName === 'id' && a.prefix)?.value)?.to).filter(n => pack.names.has(n))
    if (!parts.length) throw Error('This presentation has no slides.')
    const around = new Map()
    async function part(name) {
      if (!name) return null
      if (!around.has(name)) around.set(name, (async () => ({ doc: xml(await pack.text(name)), rels: await relations(pack, name) }))())
      return around.get(name)
    }
    const next = (x, type) => [...(x?.rels.values() ?? [])].find(r => r.type === type)?.to
    return slides(width, height, parts.length, async (i, board) => {
      const slide = await part(parts[i]), layout = await part(next(slide, 'slideLayout')), master = await part(next(layout, 'slideMaster')), theme = await part(next(master, 'theme'))
      const colors = {}, map = kid(master?.doc, 'clrMap')
      for (const c of kids(all(theme?.doc, 'clrScheme')[0])) colors[c.localName] = at(c.firstElementChild, 'lastClr') ?? at(c.firstElementChild, 'val')
      const paint = n => {
        const f = n && (n.localName === 'solidFill' ? n : kid(n, 'solidFill')), c = f?.firstElementChild
        if (!c) return null
        let value = c.localName === 'schemeClr' ? colors[at(map, at(c, 'val')) ?? at(c, 'val')] ?? { tx1: colors.dk1, bg1: colors.lt1, tx2: colors.dk2, bg2: colors.lt2 }[at(c, 'val')] : at(c, 'lastClr') ?? at(c, 'val')
        if (!hex(value)) return null
        const mod = Number(at(kid(c, 'lumMod'), 'val') ?? 100000) / 100000, off = Number(at(kid(c, 'lumOff'), 'val') ?? 0) / 100000, alpha = Number(at(kid(c, 'alpha'), 'val') ?? 100000) / 1000
        const rgb = [0, 2, 4].map(k => Math.round(Math.min(255, parseInt(value.slice(k, k + 2), 16) * mod + 255 * off)))
        return alpha < 100 ? `rgb(${rgb.join(' ')} / ${alpha}%)` : `rgb(${rgb.join(' ')})`
      }
      const holder = n => { const ph = all(n, 'ph')[0]; return ph && { type: at(ph, 'type') ?? 'body', idx: at(ph, 'idx') } }
      const same = (n, ph) => all(n, 'sp').find(s => { const o = holder(s); return o && ((ph.idx && o.idx === ph.idx) || (!ph.idx && o.type === ph.type)) }) ?? all(n, 'sp').find(s => { const o = holder(s), t = x => ({ ctrTitle: 'title', subTitle: 'body', obj: 'body' }[x] ?? x); return o && t(o.type) === t(ph.type) })
      const frame = x => { const o = kid(x, 'off'), e = kid(x, 'ext'); return o && e ? { x: px(at(o, 'x')), y: px(at(o, 'y')), w: px(at(e, 'cx')), h: px(at(e, 'cy')), turn: Number(at(x, 'rot') ?? 0) / 60000 } : null }
      const styles = kid(master?.doc, 'txStyles')
      const background = [slide, layout, master].map(x => paint(kid(x?.doc, 'cSld', 'bg', 'bgPr')) ?? (kid(x?.doc, 'cSld', 'bg', 'bgRef') ? paint({ localName: 'solidFill', firstElementChild: kid(x.doc, 'cSld', 'bg', 'bgRef').firstElementChild }) : null)).find(Boolean)
      board.style.background = background ?? '#fff'
      const ink = hex(colors[at(map, 'tx1') ?? 'dk1']) ?? '#000'
      board.style.color = ink
      const write = (body, ph, chain) => {
        const out = [], counts = []
        const lists = [...chain.map(s => kid(s, 'txBody', 'lstStyle')), kid(styles, !ph ? 'otherStyle' : /title/i.test(ph.type) ? 'titleStyle' : 'bodyStyle')]
        for (const line of kids(body, 'p')) {
          const pp = kid(line, 'pPr'), level = Number(at(pp, 'lvl') ?? 0), from = lists.map(l => kid(l, `lvl${level + 1}pPr`)).filter(Boolean)
          const first = (name, get) => { for (const x of [pp, ...from]) { const v = x && get(x); if (v != null) return v } return null }
          const inner = []
          for (const r of kids(line)) {
            if (r.localName === 'br') { inner.push(el('br')); continue }
            if (r.localName !== 'r' && r.localName !== 'fld') continue
            const rp = kid(r, 'rPr'), chainR = [rp, ...from.map(x => kid(x, 'defRPr'))].filter(Boolean), g = name => { for (const x of chainR) { const v = at(x, name); if (v != null) return v } return null }
            const color = chainR.map(paint).find(Boolean), url = safeLink(slide.rels.get(at(kid(rp, 'hlinkClick'), 'id'))?.to)
            const run = el('span', { style: css({ 'font-size': (Number(g('sz')) || 1800) / 75 + 'px', 'font-weight': ['1', 'true'].includes(g('b')) && 600, 'font-style': ['1', 'true'].includes(g('i')) && 'italic', 'text-decoration': g('u') && g('u') !== 'none' && 'underline', color }) }, kid(r, 't')?.textContent ?? '')
            inner.push(url ? link(url, [run]) : run)
          }
          const bullet = first('bu', x => kid(x, 'buNone') ? '' : kid(x, 'buChar') ? '•' : kid(x, 'buAutoNum') ? '1.' : null), indent = first('marL', x => at(x, 'marL'))
          if (bullet && inner.length) { counts[level] = (counts[level] ?? 0) + 1; inner.unshift(el('span', { class: 'list-sign', style: `font-size: ${(Number(at(kid(kids(line, 'r')[0], 'rPr'), 'sz')) || Number(from.map(x => at(kid(x, 'defRPr'), 'sz')).find(Boolean)) || 1800) / 75}px` }, bullet === '1.' ? counts[level] + '.' : bullet)) }
          out.push(el('p', { style: css({ 'text-align': { ctr: 'center', r: 'right', just: 'justify' }[first('algn', x => at(x, 'algn'))], 'margin-left': indent && px(indent) + 'px', 'text-indent': bullet ? '-1em' : null }) }, ...inner))
        }
        return out
      }
      async function tree(n, rels, into, move, own) {
        for (const s of kids(n)) {
          if (!['sp', 'pic', 'grpSp', 'graphicFrame', 'cxnSp', 'AlternateContent'].includes(s.localName)) continue
          if (s.localName === 'AlternateContent') { await tree(kid(s, 'Choice') ?? kid(s, 'Fallback'), rels, into, move, own); continue }
          const ph = holder(s)
          if (!own && ph) continue
          const chain = ph ? [s, same(layout?.doc, ph), same(master?.doc, ph)].filter(Boolean) : [s], x = s.localName === 'graphicFrame' ? kid(s, 'xfrm') : chain.map(c => kid(c, 'spPr', 'xfrm') ?? kid(c, 'grpSpPr', 'xfrm')).find(Boolean)
          let b = frame(x)
          if (!b) continue
          if (s.localName === 'grpSp') {
            const co = kid(x, 'chOff'), ce = kid(x, 'chExt'), g = move(b), sx = g.w / (px(at(ce, 'cx')) || g.w || 1), sy = g.h / (px(at(ce, 'cy')) || g.h || 1), ox = px(at(co, 'x')), oy = px(at(co, 'y'))
            await tree(s, rels, into, c => ({ ...c, x: g.x + (c.x - ox) * sx, y: g.y + (c.y - oy) * sy, w: c.w * sx, h: c.h * sy }), own)
            continue
          }
          b = move(b)
          const place = spot(b) + (b.turn ? `transform: rotate(${b.turn}deg);` : '')
          if (s.localName === 'pic') {
            const url = await pack.url(rels.get(at(all(s, 'blip')[0], 'embed'))?.to)
            if (url) into.append(el('img', { src: url, alt: at(all(s, 'cNvPr')[0], 'descr') || 'Picture', style: place }))
          } else if (s.localName === 'graphicFrame') {
            const t = all(s, 'tbl')[0]
            if (t) into.append(el('div', { style: place }, el('table', { class: 'paper-table' }, ...kids(t, 'tr').map(r => el('tr', {}, ...kids(r, 'tc').map(c => el('td', { colspan: at(c, 'gridSpan'), style: css({ background: paint(kid(c, 'tcPr')) }) }, ...write(kid(c, 'txBody'), null, []))))))))
            else into.append(el('div', { class: 'no-chart', style: place }, 'A chart, which Ichor cannot draw'))
          } else {
            const shape = at(kid(s, 'spPr', 'prstGeom'), 'prst'), line = kid(s, 'spPr', 'ln'), fill = kid(s, 'spPr', 'noFill') ? null : paint(kid(s, 'spPr')), stroke = line && !kid(line, 'noFill') && paint(line), props = chain.map(c => kid(c, 'txBody', 'bodyPr')).filter(Boolean), anchor = props.map(c => at(c, 'anchor')).find(Boolean) ?? (ph && /title/i.test(ph.type) ? 'ctr' : 't')
            const box = el('div', { class: 'shape', style: place + (css({ background: fill, border: stroke && `${Math.max(px(at(line, 'w')) || 1, 1)}px solid ${stroke}`, 'border-radius': shape === 'ellipse' ? '50%' : shape === 'roundRect' && '12px', 'justify-content': { ctr: 'center', b: 'flex-end' }[anchor] }) ?? '') })
            const body = kid(s, 'txBody')
            if (body) box.append(...write(body, ph, chain))
            if (body || fill || stroke) into.append(box)
          }
        }
      }
      for (const [x, own] of [[master, false], [layout, false], [slide, true]]) if (x) await tree(kid(x.doc, 'cSld', 'spTree'), x.rels, board, b => b, own)
    })
  }

  // --- OpenDocument ---

  const cm = v => { const m = /^(-?[\d.]+)(cm|mm|in|pt|px)$/.exec(v ?? ''); return m ? m[1] * { cm: 37.8, mm: 3.78, in: 96, pt: 1.333, px: 1 }[m[2]] : 0 }
  function openStyles(...docs) {
    const styles = new Map()
    for (const d of docs) for (const s of [...all(d, 'style'), ...all(d, 'list-style')]) {
      const t = kid(s, 'text-properties'), p = kid(s, 'paragraph-properties'), g = kid(s, 'graphic-properties') ?? kid(s, 'drawing-page-properties'), c = kid(s, 'table-cell-properties')
      styles.set(at(s, 'name'), { on: at(s, 'parent-style-name'), list: s.localName === 'list-style' && !kid(s, 'list-level-style-number') ? 'bullet' : s.localName === 'list-style' ? 'number' : null, css: Object.fromEntries(Object.entries({
        'font-weight': at(t, 'font-weight') === 'bold' ? 600 : null, 'font-style': at(t, 'font-style') === 'italic' ? 'italic' : null, 'text-decoration': [at(t, 'text-underline-style') && at(t, 'text-underline-style') !== 'none' && 'underline', at(t, 'text-line-through-style') && at(t, 'text-line-through-style') !== 'none' && 'line-through'].filter(Boolean).join(' '),
        'font-size': /pt$/.test(at(t, 'font-size') ?? '') ? points(parseFloat(at(t, 'font-size'))) : null, color: /^#[0-9a-f]{6}$/i.test(at(t, 'color') ?? '') ? at(t, 'color') : null, 'text-align': { center: 'center', end: 'right', right: 'right', justify: 'justify' }[at(p, 'text-align')],
      }).filter(([, v]) => v)), fill: /^#[0-9a-f]{6}$/i.test(at(g, 'fill-color') ?? '') && at(g, 'fill') !== 'none' ? at(g, 'fill-color') : /^#[0-9a-f]{6}$/i.test(at(c, 'background-color') ?? '') ? at(c, 'background-color') : null, breaks: at(p, 'break-before') === 'page' })
    }
    const get = (name, deep = 0) => { const s = styles.get(name); if (!s || deep > 12) return { css: {} }; const up = get(s.on, deep + 1); return { ...s, fill: s.fill ?? up.fill, css: { ...up.css, ...s.css } } }
    return get
  }
  function openWords(pack, style) {
    const images = []
    const picture = n => {
      const img = el('img', { alt: kid(n, 'title')?.textContent || 'Picture', style: at(n, 'width') ? `width: ${Math.min(cm(at(n, 'width')), 736)}px` : null }), name = at(kid(n, 'image'), 'href')
      images.push(pack.url(name?.replace(/^\.\//, '')).then(u => { if (u) img.src = u; else img.remove() }))
      return img
    }
    const inline = n => [...n.childNodes].flatMap(c => {
      if (c.nodeType === 3) return [c.data.replace(/\s+/g, ' ')]
      if (c.nodeType !== 1) return []
      switch (c.localName) {
        case 's': return ['\u00a0'.repeat(Math.min(Number(at(c, 'c') ?? 1), 200))]
        case 'tab': return ['\t']
        case 'line-break': return [el('br')]
        case 'span': return [el('span', { style: css(style(at(c, 'style-name')).css) }, ...inline(c))]
        case 'a': return safeLink(at(c, 'href')) ? [link(at(c, 'href'), inline(c))] : inline(c)
        case 'frame': return kid(c, 'image') ? [picture(c)] : kid(c, 'text-box') ? [el('div', { class: 'text-box' }, ...blocks(kid(c, 'text-box')))] : []
        case 'note': return [el('sup', { title: kid(c, 'note-body')?.textContent.trim() }, kid(c, 'note-citation')?.textContent ?? '*')]
        case 'annotation': case 'tracked-changes': return []
        default: return inline(c)
      }
    })
    const list = (n, deep, kind) => {
      kind = style(at(n, 'style-name')).list ?? kind
      let count = 0
      return kids(n).filter(i => i.localName === 'list-item' || i.localName === 'list-header').flatMap(i => kids(i).flatMap((c, k) => {
        if (c.localName === 'list') return list(c, deep + 1, kind)
        const [b] = blocks({ children: [c] })
        if (!b) return []
        if (k === 0) b.prepend(el('span', { class: 'list-sign' }, kind === 'number' ? ++count + '.' : '•'))
        b.style.marginLeft = (deep + 1) * 20 + 'pt'
        b.style.textIndent = '-16pt'
        return [b]
      }))
    }
    // `onPage` is told where a new sheet starts.
    const blocks = (n, onPage) => [...n.children].flatMap(c => {
      switch (c.localName) {
        case 'p': case 'h': {
          const s = style(at(c, 'style-name'))
          if (s.breaks) onPage?.()
          const b = el(c.localName === 'h' ? 'h' + Math.min(Number(at(c, 'outline-level') ?? 1), 6) : 'p', { style: css(s.css) }, ...inline(c))
          return onPage ? (onPage(b), []) : [b]
        }
        case 'list': { const all = list(c, 0, 'bullet'); return onPage ? (all.forEach(onPage), []) : all }
        case 'table': { const t = openTable(c); return onPage ? (onPage(t), []) : [t] }
        case 'soft-page-break': onPage?.(); return []
        case 'section': case 'table-of-content': case 'index-body': return blocks(c, onPage)
        case 'frame': { const b = el('p', {}, ...inline({ childNodes: [c] })); return onPage ? (onPage(b), []) : [b] }
        default: return []
      }
    })
    const openTable = n => el('table', { class: 'paper-table' }, ...all(n, 'table-row').slice(0, 5000).map(r => el('tr', {}, ...kids(r, 'table-cell').slice(0, 200).map(c => el('td', { colspan: at(c, 'number-columns-spanned'), rowspan: at(c, 'number-rows-spanned'), style: css({ background: style(at(c, 'style-name')).fill }) }, ...blocks(c))))))
    return { blocks, images, picture }
  }
  async function open(pack, kind) {
    const content = xml(await pack.text('content.xml')), styleDoc = xml(await pack.text('styles.xml') || '<a/>'), style = openStyles(styleDoc, content), body = kid(content, 'body')?.firstElementChild
    if (!body) throw Error('This document is damaged.')
    if (kind === 'ods') {
      const tables = kids(body, 'table')
      return book(tables.map((t, i) => at(t, 'name') ?? `Sheet ${i + 1}`), async i => {
        const rows = [], widths = []
        let columns = 0, cut = false, r = 0
        for (const row of all(tables[i], 'table-row')) {
          const cells = []
          let c = 0
          for (const cell of kids(row)) {
            if (cell.localName !== 'table-cell' && cell.localName !== 'covered-table-cell') continue
            const times = Number(at(cell, 'number-columns-repeated') ?? 1), t = kids(cell, 'p').map(p => p.textContent).join(' ') || (at(cell, 'value') ?? '')
            if (t) for (let k = 0; k < times && c + k < MOST_COLUMNS; k++) cells[c + k] = [t, ['float', 'percentage', 'currency', 'date', 'time'].includes(at(cell, 'value-type')) ? 'n' : style(at(cell, 'style-name')).css['font-weight'] ? 'b' : '']
            c += times
          }
          const times = Number(at(row, 'number-rows-repeated') ?? 1)
          if (cells.length) { columns = Math.max(columns, cells.length); for (let k = 0; k < times; k++) { if (r + k >= MOST_ROWS) { cut = true; break } rows[r + k] = cells } }
          r += times
          if (r >= MOST_ROWS) { cut ||= cells.length > 0; break }
        }
        return { rows, columns, widths, cut }
      })
    }
    const w = openWords(pack, style)
    if (kind === 'odt') {
      const out = paper()
      w.blocks(body, b => b ? out.put(b) : out.page())
      await Promise.all(w.images)
      return out.root
    }
    const pages = kids(body, 'page'), layout = all(styleDoc, 'page-layout-properties').map(p => ({ w: cm(at(p, 'page-width')), h: cm(at(p, 'page-height')) })).find(p => p.w > p.h) ?? { w: 1058, h: 595 }
    if (!pages.length) throw Error('This presentation has no slides.')
    return slides(layout.w, layout.h, pages.length, async (i, board) => {
      const page = pages[i], master = all(styleDoc, 'master-page').find(m => at(m, 'name') === at(page, 'master-page-name'))
      board.style.background = style(at(page, 'style-name')).fill ?? style(at(master, 'style-name')).fill ?? '#fff'
      const put = (n, from) => {
        for (const s of kids(n)) {
          if (s.localName === 'g') { put(s, from); continue }
          if (!at(s, 'width') || (from === 'master' && at(s, 'class'))) continue
          const f = style(at(s, 'style-name')), box = el('div', { class: 'shape', style: spot({ x: cm(at(s, 'x')), y: cm(at(s, 'y')), w: cm(at(s, 'width')), h: cm(at(s, 'height')) }) + (css({ background: f.fill, ...f.css }) ?? '') })
          if (kid(s, 'image')) { const img = w.picture(s); img.style.cssText = 'width: 100%; height: 100%; object-fit: contain'; box.append(img) } else box.append(...w.blocks(kid(s, 'text-box') ?? s))
          if (s.localName !== 'thumbnail') board.append(box)
        }
      }
      if (master) put(master, 'master')
      put(page)
      await Promise.all(w.images)
    })
  }

  ichor.viewers.office = async (box, { src, name, size }) => {
    if (size > 52.4e6) throw Error('Ichor shows office files up to 50 MB. Download this one.')
    const kind = name.split('.').pop().toLowerCase(), pack = await openPack(box, src, size)
    const root = await (kind === 'docx' ? word(pack) : kind === 'xlsx' ? excel(pack) : kind === 'pptx' ? power(pack) : open(pack, kind))
    box.replaceChildren(root)
    if (root.start) await root.start()
    if (!root.childElementCount) box.replaceChildren(quiet('This document is empty.'))
  }

  // --- Books ---

  const KEPT = new Set('p h1 h2 h3 h4 h5 h6 em strong i b u s sub sup blockquote ul ol li table thead tbody tr td th div span section article aside br hr pre code figure figcaption dl dt dd small ruby rt rp cite q'.split(' '))
  ichor.viewers.book = async (box, { src, size }) => {
    if (size > 52.4e6) throw Error('Ichor shows books up to 50 MB. Download this one.')
    const pack = await openPack(box, src, size), locked = await pack.text('META-INF/encryption.xml')
    // Some books only hide their fonts. Everything else is a copy protection.
    if (locked && all(xml(locked), 'EncryptedData').some(d => !/embedding|pdf\/enc#RC/.test(at(all(d, 'EncryptionMethod')[0], 'Algorithm') ?? ''))) throw Error('This book has a copy protection. Open it with the program of its shop.')
    const main = at(all(xml(await pack.text('META-INF/container.xml')), 'rootfile')[0], 'full-path'), opf = xml(await pack.text(main)), folder = main.slice(0, main.lastIndexOf('/') + 1)
    const items = new Map(kids(kid(opf, 'manifest'), 'item').map(i => [at(i, 'id'), { to: path(folder, decodeURIComponent(at(i, 'href') ?? '')), type: at(i, 'media-type'), props: at(i, 'properties') ?? '' }]))
    const chapters = kids(kid(opf, 'spine'), 'itemref').map(r => items.get(at(r, 'idref'))).filter(i => i && pack.names.has(i.to)).map(i => ({ part: i.to, title: '' }))
    if (!chapters.length) throw Error('This book has no chapters.')
    const nav = [...items.values()].find(i => i.props.split(' ').includes('nav')), ncx = items.get(at(kid(opf, 'spine'), 'toc')) ?? [...items.values()].find(i => i.type === 'application/x-dtbncx+xml'), names = new Map()
    if (nav) for (const a of all(xml(await pack.text(nav.to)), 'a')) { const to = path(nav.to.slice(0, nav.to.lastIndexOf('/') + 1), decodeURIComponent((at(a, 'href') ?? '').split('#')[0])); if (!names.has(to)) names.set(to, a.textContent.trim()) }
    else if (ncx) for (const p of all(xml(await pack.text(ncx.to)), 'navPoint')) { const to = path(ncx.to.slice(0, ncx.to.lastIndexOf('/') + 1), decodeURIComponent((at(kid(p, 'content'), 'src') ?? '').split('#')[0])); if (!names.has(to)) names.set(to, kid(p, 'navLabel')?.textContent.trim()) }
    for (const [i, c] of chapters.entries()) c.title = names.get(c.part) || `Chapter ${i + 1}`
    const key = 'ichor-book:' + src, sizes = [80, 90, 100, 115, 130, 150, 175, 200]
    let now = Math.min(ichor.parts.read(key, 0), chapters.length - 1), big = ichor.parts.read('ichor-book-size', 100)
    const page = el('div', { class: 'book-page', tabindex: '0' }), about = el('span', { class: 'muted small num', role: 'status' })
    const list = el('select', { c: 'book.chapter', 'aria-label': 'Chapter' }, ...chapters.map((c, i) => new Option(c.title, i)))
    list.addEventListener('change', () => go(Number(list.value)))
    const button = (c, sign, label, run) => el('button', { c, class: 'btn ghost', title: label, 'aria-label': label, onclick: run }, sign)
    const before = button('book.before', '←', 'Chapter before', () => go(now - 1)), next = button('book.next', '→', 'Next chapter', () => go(now + 1))
    const resize = by => { big = sizes[Math.min(Math.max(sizes.indexOf(big) + by, 0), sizes.length - 1)]; ichor.parts.write('ichor-book-size', big); page.style.fontSize = big + '%' }
    async function go(i, anchor) {
      now = i
      ichor.parts.write(key, i)
      list.value = i
      before.disabled = !i
      next.disabled = i === chapters.length - 1
      about.textContent = `${i + 1} of ${chapters.length}`
      page.replaceChildren(quiet('Loading…'))
      const part = chapters[i].part, here = part.slice(0, part.lastIndexOf('/') + 1), words = await pack.text(part)
      let doc = new DOMParser().parseFromString(words, 'application/xhtml+xml')
      if (doc.querySelector('parsererror')) doc = new DOMParser().parseFromString(words, 'text/html')
      if (now !== i) return
      const players = []
      const media = async (n, tag) => {
        const own = el(tag, { controls: true, preload: 'metadata', 'aria-label': at(n, 'title') ?? (tag === 'video' ? 'Film' : 'Sound'), playsinline: true }), from = at(n, 'src') ?? at([...n.children].find(c => c.localName === 'source'), 'src')
        const url = await pack.url(path(here, decodeURIComponent(from ?? '')))
        if (!url) return []
        players.push([own, url])
        return [own]
      }
      const make = async n => {
        const out = []
        for (const c of n.childNodes) {
          if (c.nodeType === 3) { out.push(c.data); continue }
          if (c.nodeType !== 1) continue
          const tag = c.localName.toLowerCase()
          if (['script', 'style', 'head', 'title', 'iframe', 'object', 'form', 'input', 'button', 'link', 'meta'].includes(tag)) continue
          if (tag === 'img' || tag === 'image') {
            const url = await pack.url(path(here, decodeURIComponent(at(c, 'src') ?? at(c, 'href') ?? '')))
            if (url) out.push(el('img', { src: url, alt: at(c, 'alt') || 'Picture' }))
          } else if (tag === 'audio' || tag === 'video') out.push(...await media(c, tag))
          else if (tag === 'a') {
            const to = at(c, 'href') ?? '', inner = await make(c), url = safeLink(to)
            if (url) out.push(link(url, inner))
            else {
              const [file, mark] = to.split('#'), target = file ? path(here, decodeURIComponent(file)) : part, n = chapters.findIndex(x => x.part === target)
              out.push(n < 0 ? el('span', {}, ...inner) : el('button', { c: 'book.link', class: 'book-link', onclick: () => n === now ? jump(mark) : go(n, mark) }, ...inner))
            }
          } else {
            const e = el(KEPT.has(tag) ? tag : 'span', { colspan: /^\d{1,2}$/.test(at(c, 'colspan') ?? '') ? at(c, 'colspan') : null, 'data-mark': at(c, 'id') }, ...await make(c))
            out.push(e)
          }
        }
        return out
      }
      const content = await make(doc.body ?? doc.documentElement)
      if (now !== i) return
      page.replaceChildren(...content)
      page.scrollTop = 0
      if (anchor) jump(anchor)
      // Show the chapter first. Stagger the media reads, without blocking playback on browsers that ignore preload.
      for (const [player, url] of players) {
        if (!player.isConnected) break
        await new Promise(done => {
          const finish = () => {
            clearTimeout(timer)
            player.removeEventListener('loadedmetadata', finish)
            player.removeEventListener('error', finish)
            done()
          }
          const timer = setTimeout(finish, 2000)
          player.addEventListener('loadedmetadata', finish)
          player.addEventListener('error', finish)
          player.src = url
        })
      }
    }
    const jump = mark => page.querySelector(`[data-mark="${CSS.escape(mark)}"]`)?.scrollIntoView()
    const title = all(opf, 'title')[0]?.textContent.trim(), author = all(opf, 'creator')[0]?.textContent.trim()
    box.classList.add('whole')
    page.style.fontSize = big + '%'
    box.replaceChildren(el('div', { class: 'line book-tools' }, before, list, next, about, el('span', { class: 'grow' }), button('book.smaller', 'A−', 'Smaller text', () => resize(-1)), button('book.larger', 'A+', 'Larger text', () => resize(1))), el('p', { class: 'muted small' }, [title, author].filter(Boolean).join(', ')), page)
    await go(now)
  }
}
