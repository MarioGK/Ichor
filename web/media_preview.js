;(() => {
  'use strict'
  const LARGE_PREVIEW_BYTES = 4 * 1024 * 1024
  const td = new TextDecoder('utf-8', { fatal: false })
  const te = new TextEncoder()

  function fmtSize(n) {
    return n < 1000 ? `${n} B` : n < 1e6 ? `${Math.ceil(n / 1000)} kB` : `${(n / 1e6).toFixed(1)} MB`
  }
  function extOf(name) {
    const base = String(name || '').split('/').pop().toLowerCase()
    const dot = base.lastIndexOf('.')
    return dot > 0 ? base.slice(dot + 1) : ''
  }
  function h(tag, attrs = {}, ...kids) {
    const el = document.createElement(tag)
    for (const [k, v] of Object.entries(attrs)) {
      if (v == null || v === false) continue
      if (k === 'class') el.className = v
      else if (k === 'text') el.textContent = v
      else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v)
      else if (k === 'dataset') Object.assign(el.dataset, v)
      else el.setAttribute(k, v === true ? '' : String(v))
    }
    for (const kid of kids) {
      if (kid == null || kid === false) continue
      el.append(typeof kid === 'string' ? document.createTextNode(kid) : kid)
    }
    return el
  }

  // --- CRC32 & ZipCrypto + Deflate-raw ---

  const CRC_TABLE = new Uint32Array(256)
  for (let i = 0; i < 256; i++) {
    let c = i
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
    CRC_TABLE[i] = c >>> 0
  }
  function crc32Byte(crc, b) { return (CRC_TABLE[(crc ^ b) & 0xff] ^ (crc >>> 8)) >>> 0 }
  function crc32(bytes) {
    let c = 0xffffffff
    for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8)
    return (c ^ 0xffffffff) >>> 0
  }

  async function inflateRaw(bytes) {
    return ichor.viewing.inflate(bytes, 32 * 1024 * 1024, 'deflate-raw')
  }

  function zipCryptoDecrypt(data, password, checkByte) {
    if (data.length < 12) throw Object.assign(Error('Corrupt encrypted ZIP entry'), { code: 'bad-zip' })
    const pw = te.encode(password)
    let k0 = 0x12345678, k1 = 0x23456789, k2 = 0x34567890
    const upd = b => {
      k0 = crc32Byte(k0, b)
      k1 = (Math.imul(((k1 + (k0 & 0xff)) >>> 0), 134775813) + 1) >>> 0
      k2 = crc32Byte(k2, (k1 >>> 24) & 0xff)
    }
    const dec = b => {
      const t = (k2 | 2) >>> 0
      const k = ((Math.imul(t, t ^ 1) >>> 8) & 0xff)
      const p = b ^ k
      upd(p)
      return p
    }
    for (let i = 0; i < pw.length; i++) upd(pw[i])
    let last = 0
    for (let i = 0; i < 12; i++) last = dec(data[i])
    if (last !== checkByte) throw Object.assign(Error('Incorrect password'), { code: 'password-incorrect' })
    const out = new Uint8Array(data.length - 12)
    for (let i = 12; i < data.length; i++) out[i - 12] = dec(data[i])
    return out
  }

  async function winZipAesDecrypt(data, password, aesStrength) {
    const keyLen = aesStrength === 1 ? 16 : aesStrength === 2 ? 24 : 32
    const saltLen = keyLen / 2
    if (data.length < saltLen + 2 + 10) throw Object.assign(Error('Corrupt AES ZIP entry'), { code: 'bad-zip' })
    const salt = data.slice(0, saltLen)
    const pv = data.slice(saltLen, saltLen + 2)
    const cipher = data.slice(saltLen + 2, data.length - 10)
    const baseKey = await crypto.subtle.importKey('raw', te.encode(password), 'PBKDF2', false, ['deriveBits'])
    const derived = new Uint8Array(await crypto.subtle.deriveBits({ name: 'PBKDF2', salt, iterations: 1000, hash: 'SHA-1' }, baseKey, (keyLen * 2 + 2) * 8))
    const encKeyBytes = derived.slice(0, keyLen)
    const pvDerived = derived.slice(keyLen * 2, keyLen * 2 + 2)
    if (pvDerived[0] !== pv[0] || pvDerived[1] !== pv[1]) throw Object.assign(Error('Incorrect password'), { code: 'password-incorrect' })
    // WinZip AES uses little-endian 128-bit counter starting at 1.
    const aesKey = await crypto.subtle.importKey('raw', encKeyBytes, { name: 'AES-ECB' }, false, ['encrypt']).catch(() => null)
    // Fallback: AES-CTR with 16-byte blocks encrypted one block at a time via AES-CBC with zero IV!
    const cbcKey = aesKey || await crypto.subtle.importKey('raw', encKeyBytes, { name: 'AES-CBC' }, false, ['encrypt'])
    const out = new Uint8Array(cipher.length)
    const ctr = new Uint8Array(16)
    const zeroIv = new Uint8Array(16)
    for (let offset = 0, block = 1; offset < cipher.length; offset += 16, block++) {
      ctr.fill(0)
      let n = block
      for (let j = 0; j < 8 && n > 0; j++) { ctr[j] = n & 0xff; n = Math.floor(n / 256) }
      const ksBuf = await crypto.subtle.encrypt({ name: 'AES-CBC', iv: zeroIv }, cbcKey, ctr)
      const ks = new Uint8Array(ksBuf)
      const end = Math.min(16, cipher.length - offset)
      for (let j = 0; j < end; j++) out[offset + j] = cipher[offset + j] ^ ks[j]
    }
    return out
  }

  function parseZip(bytes) {
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    let eocd = -1
    for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65557); i--) {
      if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break }
    }
    if (eocd < 0) throw Error('Not a valid ZIP archive.')
    const count = dv.getUint16(eocd + 10, true)
    let off = dv.getUint32(eocd + 16, true)
    const entries = []
    for (let i = 0; i < count; i++) {
      if (off + 46 > bytes.length || dv.getUint32(off, true) !== 0x02014b50) break
      const flags = dv.getUint16(off + 8, true)
      const method = dv.getUint16(off + 10, true)
      const modTime = dv.getUint16(off + 12, true)
      const crc = dv.getUint32(off + 16, true)
      const compSize = dv.getUint32(off + 20, true)
      const size = dv.getUint32(off + 24, true)
      const nameLen = dv.getUint16(off + 28, true)
      const extraLen = dv.getUint16(off + 30, true)
      const commentLen = dv.getUint16(off + 32, true)
      const localOff = dv.getUint32(off + 42, true)
      const name = td.decode(bytes.subarray(off + 46, off + 46 + nameLen))
      const extra = bytes.subarray(off + 46 + nameLen, off + 46 + nameLen + extraLen)
      let aesStrength = 0, aesMethod = method
      for (let e = 0; e + 4 <= extra.length;) {
        const eid = extra[e] | (extra[e + 1] << 8)
        const elen = extra[e + 2] | (extra[e + 3] << 8)
        if (eid === 0x9901 && elen >= 7) {
          aesStrength = extra[e + 8]
          aesMethod = extra[e + 9] | (extra[e + 10] << 8)
        }
        e += 4 + elen
      }
      entries.push({ name, flags, method, aesStrength, aesMethod, modTime, crc, compSize, size, localOff, encrypted: (flags & 1) !== 0, dir: name.endsWith('/') })
      off += 46 + nameLen + extraLen + commentLen
    }
    async function extract(entry, password) {
      if (entry.dir) return new Uint8Array(0)
      if (entry.size > 32 * 1024 * 1024) throw Error('This entry is too large to preview.')
      const lo = entry.localOff
      if (lo + 30 > bytes.length || dv.getUint32(lo, true) !== 0x04034b50) throw Error('Corrupt ZIP entry.')
      const nl = dv.getUint16(lo + 26, true), el = dv.getUint16(lo + 28, true)
      const start = lo + 30 + nl + el
      let raw = bytes.subarray(start, start + entry.compSize)
      let method = entry.method
      if (entry.encrypted) {
        if (!password) throw Object.assign(Error('Password required'), { code: 'password-required' })
        if (entry.method === 99) {
          raw = await winZipAesDecrypt(raw, password, entry.aesStrength || 3)
          method = entry.aesMethod
        } else {
          const check = (entry.flags & 8) ? ((entry.modTime >>> 8) & 0xff) : ((entry.crc >>> 24) & 0xff)
          raw = zipCryptoDecrypt(raw, password, check)
        }
      }
      let plain
      if (method === 0) plain = new Uint8Array(raw)
      else if (method === 8) {
        try { plain = await inflateRaw(raw) }
        catch {
          if (entry.encrypted) throw Object.assign(Error('Incorrect password'), { code: 'password-incorrect' })
          throw Error('Could not decompress ZIP entry.')
        }
      } else throw Error(`Unsupported ZIP compression method ${method}.`)
      if (entry.encrypted && entry.method !== 99 && entry.crc && crc32(plain) !== entry.crc) {
        throw Object.assign(Error('Incorrect password'), { code: 'password-incorrect' })
      }
      return plain
    }
    return { entries, extract, find: p => entries.find(e => e.name === p || e.name.toLowerCase() === p.toLowerCase()) }
  }

  // --- OLE2 / CFBF + OOXML Agile Encryption (password-protected DOCX/XLSX/PPTX) ---

  function isOle2(bytes) {
    return bytes.length >= 512 && bytes[0] === 0xd0 && bytes[1] === 0xcf && bytes[2] === 0x11 && bytes[3] === 0xe0
  }

  function parseOle2Streams(bytes) {
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    const secShift = dv.getUint16(30, true), secSize = 1 << secShift
    const miniShift = dv.getUint16(32, true), miniSize = 1 << miniShift
    const dirSec = dv.getUint32(48, true)
    const miniCutoff = dv.getUint32(56, true)
    const miniFatSec = dv.getUint32(60, true)
    const difat = []
    for (let i = 0; i < 109; i++) {
      const s = dv.getUint32(76 + i * 4, true)
      if (s < 0xfffffffc) difat.push(s)
    }
    const secOff = s => (s + 1) * secSize
    const fat = []
    for (const s of difat) {
      const base = secOff(s)
      for (let i = 0; i < secSize; i += 4) fat.push(dv.getUint32(base + i, true))
    }
    const readChain = (start, size) => {
      const chunks = []
      let cur = start, left = size ?? Infinity, guard = 0
      while (cur < 0xfffffffc && left > 0 && guard++ < 100000) {
        const base = secOff(cur)
        const take = Math.min(secSize, left, bytes.length - base)
        if (take <= 0) break
        chunks.push(bytes.subarray(base, base + take))
        left -= take
        cur = fat[cur]
      }
      const total = chunks.reduce((a, c) => a + c.length, 0)
      const out = new Uint8Array(total)
      let p = 0
      for (const c of chunks) { out.set(c, p); p += c.length }
      return out
    }
    const dirBytes = readChain(dirSec)
    const entries = []
    for (let i = 0; i + 128 <= dirBytes.length; i += 128) {
      const edv = new DataView(dirBytes.buffer, dirBytes.byteOffset + i, 128)
      const nlen = edv.getUint16(64, true)
      if (nlen < 2 || nlen > 64) continue
      let name = ''
      for (let c = 0; c < nlen - 2; c += 2) name += String.fromCharCode(edv.getUint16(c, true))
      entries.push({ name, type: dirBytes[i + 66], start: edv.getUint32(116, true), size: edv.getUint32(120, true) })
    }
    const root = entries[0]
    const miniStream = root && root.size > 0 ? readChain(root.start, root.size) : new Uint8Array(0)
    const miniFatBytes = miniFatSec < 0xfffffffc ? readChain(miniFatSec) : new Uint8Array(0)
    const miniFat = new Uint32Array(miniFatBytes.buffer, miniFatBytes.byteOffset, Math.floor(miniFatBytes.byteLength / 4))
    const readMini = (start, size) => {
      const out = new Uint8Array(size)
      let cur = start, p = 0, guard = 0
      while (cur < 0xfffffffc && p < size && guard++ < 100000) {
        const take = Math.min(miniSize, size - p)
        out.set(miniStream.subarray(cur * miniSize, cur * miniSize + take), p)
        p += take
        cur = miniFat[cur]
      }
      return out
    }
    const streams = new Map()
    for (const e of entries) {
      if (e.type !== 2) continue
      streams.set(e.name, e.size < miniCutoff ? readMini(e.start, e.size) : readChain(e.start, e.size))
    }
    return streams
  }

  function b64ToBytes(b64) {
    const bin = atob(b64.replace(/\s+/g, ''))
    const out = new Uint8Array(bin.length)
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
    return out
  }
  function concatBytes(...arrs) {
    const total = arrs.reduce((a, b) => a + b.length, 0)
    const out = new Uint8Array(total)
    let p = 0
    for (const a of arrs) { out.set(a, p); p += a.length }
    return out
  }
  async function shaDigest(algo, bytes) {
    return new Uint8Array(await crypto.subtle.digest(algo, bytes))
  }
  async function agileHash(password, salt, spinCount, algo) {
    const pw = new Uint8Array(password.length * 2)
    for (let i = 0; i < password.length; i++) {
      const code = password.charCodeAt(i)
      pw[i * 2] = code & 0xff
      pw[i * 2 + 1] = (code >>> 8) & 0xff
    }
    let h0 = await shaDigest(algo, concatBytes(salt, pw))
    const iter = new Uint8Array(4)
    const idv = new DataView(iter.buffer)
    for (let i = 0; i < spinCount; i++) {
      idv.setUint32(0, i, true)
      h0 = await shaDigest(algo, concatBytes(iter, h0))
    }
    return h0
  }
  async function aesCbcDecryptNoPad(keyBytes, iv, data) {
    // Web Crypto AES-CBC requires PKCS#7 padding; append an extra encrypted padding block trick or decrypt per-block.
    // Cleanly decrypt without padding check by computing the final block's ciphertext with known PKCS#7 pad via ECB-over-CBC:
    const key = await crypto.subtle.importKey('raw', keyBytes, { name: 'AES-CBC' }, false, ['decrypt', 'encrypt'])
    const padBlock = new Uint8Array(16).fill(16)
    const lastBlock = data.subarray(data.length - 16)
    const encPad = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-CBC', iv: lastBlock }, key, padBlock)).subarray(0, 16)
    const padded = concatBytes(data, encPad)
    const plain = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-CBC', iv }, key, padded))
    return plain.subarray(0, data.length)
  }

  async function decryptAgileOffice(bytes, password) {
    const streams = parseOle2Streams(bytes)
    const info = streams.get('EncryptionInfo'), pkg = streams.get('EncryptedPackage')
    if (!info || !pkg) throw Error('Unsupported legacy Office binary format.')
    if (!password) throw Object.assign(Error('Password required'), { code: 'password-required' })
    const idv = new DataView(info.buffer, info.byteOffset, info.byteLength)
    const major = idv.getUint16(0, true), minor = idv.getUint16(2, true)
    if (major !== 4 || minor !== 4) throw Error('Only OOXML Agile Encryption is supported in the browser.')
    const xmlStr = td.decode(info.subarray(8)).replace(/\0+$/, '')
    const doc = new DOMParser().parseFromString(xmlStr, 'application/xml')
    const kd = doc.querySelector('keyData'), pe = doc.querySelector('encryptedKey')
    if (!kd || !pe) throw Error('Invalid Office encryption metadata.')
    const algoMap = { SHA1: 'SHA-1', SHA256: 'SHA-256', SHA384: 'SHA-384', SHA512: 'SHA-512' }
    const peAlgo = algoMap[(pe.getAttribute('hashAlgorithm') || 'SHA512').toUpperCase()] || 'SHA-512'
    const kdAlgo = algoMap[(kd.getAttribute('hashAlgorithm') || 'SHA512').toUpperCase()] || 'SHA-512'
    const spin = Number(pe.getAttribute('spinCount') || 100000)
    const keyLen = Number(pe.getAttribute('keyBits') || 256) / 8
    const blockSize = Number(pe.getAttribute('blockSize') || 16)
    const peSalt = b64ToBytes(pe.getAttribute('saltValue'))
    const kdSalt = b64ToBytes(kd.getAttribute('saltValue'))
    const hFinal = await agileHash(password, peSalt, spin, peAlgo)
    const deriveKey = async blockKey => {
      const d = await shaDigest(peAlgo, concatBytes(hFinal, new Uint8Array(blockKey)))
      const k = new Uint8Array(keyLen).fill(0x36)
      k.set(d.subarray(0, Math.min(d.length, keyLen)))
      return k
    }
    const verInputKey = await deriveKey([0xfe, 0xa7, 0xd2, 0x76, 0x3b, 0x4b, 0x9e, 0x79])
    const verHashKey = await deriveKey([0xd7, 0xaa, 0x0f, 0x6d, 0x30, 0x61, 0x34, 0x4e])
    const encKeyKey = await deriveKey([0x14, 0x6e, 0x0b, 0xe7, 0xab, 0xac, 0xd0, 0xd6])
    const verInput = await aesCbcDecryptNoPad(verInputKey, peSalt.subarray(0, blockSize), b64ToBytes(pe.getAttribute('encryptedVerifierHashInput')))
    const verHashExpected = await aesCbcDecryptNoPad(verHashKey, peSalt.subarray(0, blockSize), b64ToBytes(pe.getAttribute('encryptedVerifierHashValue')))
    const verHashActual = await shaDigest(peAlgo, verInput.subarray(0, peSalt.length))
    for (let i = 0; i < verHashActual.length; i++) {
      if (verHashActual[i] !== verHashExpected[i]) throw Object.assign(Error('Incorrect password'), { code: 'password-incorrect' })
    }
    const secretKey = (await aesCbcDecryptNoPad(encKeyKey, peSalt.subarray(0, blockSize), b64ToBytes(pe.getAttribute('encryptedKeyValue')))).subarray(0, Number(kd.getAttribute('keyBits') || 256) / 8)
    const pdv = new DataView(pkg.buffer, pkg.byteOffset, pkg.byteLength)
    const realSize = Number(pdv.getBigUint64(0, true))
    const out = new Uint8Array(realSize)
    const segSize = 4096
    const segIdx = new Uint8Array(4)
    const sdv = new DataView(segIdx.buffer)
    for (let off = 0, seg = 0; off < realSize; off += segSize, seg++) {
      sdv.setUint32(0, seg, true)
      const ivFull = await shaDigest(kdAlgo, concatBytes(kdSalt, segIdx))
      const iv = new Uint8Array(blockSize).fill(0x36)
      iv.set(ivFull.subarray(0, Math.min(ivFull.length, blockSize)))
      const chunk = pkg.subarray(8 + off, Math.min(pkg.length, 8 + off + segSize))
      const dec = await aesCbcDecryptNoPad(secretKey, iv, chunk)
      out.set(dec.subarray(0, Math.min(dec.length, realSize - off)), off)
    }
    return out
  }

  // --- OpenDocument password decryption (manifest:encryption-data) ---

  async function decryptOdfEntry(zip, manifestDoc, path, password) {
    const entry = zip.find(path)
    if (!entry) return null
    const raw = await zip.extract(entry)
    const fileEntries = [...manifestDoc.getElementsByTagName('*')].filter(n => n.localName === 'file-entry')
    const meta = fileEntries.find(n => n.getAttribute('manifest:full-path') === path || n.getAttribute('full-path') === path)
    const encData = meta && [...meta.getElementsByTagName('*')].find(n => n.localName === 'encryption-data')
    if (!encData) return raw
    if (!password) throw Object.assign(Error('Password required'), { code: 'password-required' })
    const alg = [...encData.getElementsByTagName('*')].find(n => n.localName === 'algorithm')
    const kdf = [...encData.getElementsByTagName('*')].find(n => n.localName === 'key-derivation')
    const startAlg = [...encData.getElementsByTagName('*')].find(n => n.localName === 'start-key-generation')
    const iv = b64ToBytes(alg?.getAttribute('manifest:initialisation-vector') || alg?.getAttribute('initialisation-vector') || '')
    const salt = b64ToBytes(kdf?.getAttribute('manifest:salt') || kdf?.getAttribute('salt') || '')
    const iters = Number(kdf?.getAttribute('manifest:iteration-count') || kdf?.getAttribute('iteration-count') || 1024)
    const keySize = Number(kdf?.getAttribute('manifest:key-size') || kdf?.getAttribute('key-size') || 32)
    const startName = (startAlg?.getAttribute('manifest:start-key-generation-name') || '').toLowerCase()
    const pwHash = await shaDigest(startName.includes('256') ? 'SHA-256' : 'SHA-1', te.encode(password))
    const baseKey = await crypto.subtle.importKey('raw', pwHash, 'PBKDF2', false, ['deriveBits'])
    const keyBytes = new Uint8Array(await crypto.subtle.deriveBits({ name: 'PBKDF2', salt, iterations: iters, hash: 'SHA-1' }, baseKey, keySize * 8))
    const aesKey = await crypto.subtle.importKey('raw', keyBytes, { name: 'AES-CBC' }, false, ['decrypt'])
    let decrypted
    try { decrypted = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-CBC', iv }, aesKey, raw)) }
    catch { throw Object.assign(Error('Incorrect password'), { code: 'password-incorrect' }) }
    try { return await inflateRaw(decrypted) }
    catch { throw Object.assign(Error('Incorrect password'), { code: 'password-incorrect' }) }
  }

  // --- Password UI ---

  function showPasswordPrompt(box, name, incorrect, onUnlock) {
    const form = h('form', { class: 'preview-lock stack' })
    const input = h('input', { type: 'password', required: true, autocomplete: 'off', placeholder: 'Enter file password', 'aria-label': 'File password', dataset: { c: 'preview.password' } })
    const err = h('span', { class: 'wrong small', role: 'alert', text: incorrect ? 'Incorrect password. Try again.' : '' })
    const submit = h('button', { type: 'submit', class: 'btn main', dataset: { c: 'preview.unlock' }, text: 'Unlock', disabled: true })
    input.addEventListener('input', () => {
      err.textContent = ''
      submit.disabled = !input.value
      input.dataset.entered = String(input.value.length)
    })
    form.addEventListener('submit', async e => {
      e.preventDefault()
      err.textContent = ''
      submit.disabled = true
      try { await onUnlock(input.value) }
      catch (ex) {
        err.textContent = ex?.code === 'password-incorrect' ? 'Incorrect password. Try again.' : (ex?.message || 'Could not unlock file.')
        submit.disabled = false
        input.focus()
      }
    })
    form.append(
      h('b', { text: `${name} is password-protected` }),
      h('span', { class: 'muted small', text: 'Unlocked in your browser only. The password is never sent to Ichor.' }),
      h('div', { class: 'line' }, input, submit),
      err,
    )
    box.replaceChildren(form)
    input.focus()
  }

  // --- Safe renderers for each file kind ---

  function renderCode(text, name) {
    const pre = h('pre', { class: 'rich-code' })
    const code = h('code')
    let shown = text
    if (extOf(name) === 'json') {
      try { shown = JSON.stringify(JSON.parse(text), null, 2) } catch {}
    }
    code.textContent = shown.slice(0, 500_000)
    pre.append(code)
    return h('div', { class: 'code' }, pre)
  }

  function renderMarkdownSafe(text) {
    const root = h('div', { class: 'md rich-md' })
    const lines = text.replace(/\r\n/g, '\n').split('\n')
    let inCode = false, codeLines = [], list = null
    const flushList = () => { if (list) { root.append(list); list = null } }
    for (const line of lines) {
      if (line.trim().startsWith('```')) {
        flushList()
        if (inCode) {
          root.append(renderCode(codeLines.join('\n'), 'txt'))
          codeLines = []
          inCode = false
        } else inCode = true
        continue
      }
      if (inCode) { codeLines.push(line); continue }
      const hm = line.match(/^(#{1,6})\s+(.*)$/)
      if (hm) { flushList(); root.append(h(`h${hm[1].length}`, { text: hm[2] })); continue }
      const lm = line.match(/^\s*[-*]\s+(.*)$/)
      if (lm) {
        if (!list) list = h('ul')
        list.append(h('li', { text: lm[1] }))
        continue
      }
      flushList()
      if (line.trim()) root.append(h('p', { text: line }))
    }
    flushList()
    if (inCode && codeLines.length) root.append(renderCode(codeLines.join('\n'), 'txt'))
    return root
  }

  function renderHtmlSandboxed(text, name) {
    const iframe = h('iframe', {
      sandbox: '',
      referrerpolicy: 'no-referrer',
      title: name,
      class: 'rich-html-frame',
    })
    iframe.srcdoc = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; base-uri 'none'; form-action 'none'">` + text
    return iframe
  }

  function renderZip(box, bytes, name, password) {
    const zip = parseZip(bytes)
    const hasEncrypted = zip.entries.some(e => e.encrypted && !e.dir)
    const show = async pw => {
      if (hasEncrypted && !pw) {
        showPasswordPrompt(box, name, false, async p => {
          const first = zip.entries.find(e => e.encrypted && !e.dir)
          if (first) await zip.extract(first, p)
          await show(p)
        })
        return
      }
      const wrap = h('div', { class: 'stack rich-zip' })
      const files = zip.entries.filter(e => !e.dir)
      wrap.append(h('div', { class: 'muted small', text: `${files.length} ${files.length === 1 ? 'file' : 'files'} in archive` }))
      const list = h('div', { class: 'list zip-list' })
      const previewArea = h('div', { class: 'zip-entry-view' })
      for (const entry of files.slice(0, 500)) {
        const btn = h('button', {
          type: 'button', class: 'item zip-row', dataset: { c: 'preview.zip-entry' },
          onclick: async () => {
            previewArea.replaceChildren(h('span', { class: 'muted small', text: 'Extracting…' }))
            try {
              const data = await zip.extract(entry, pw)
              const ext = extOf(entry.name)
              if (/^(png|jpg|jpeg|gif|webp|svg)$/.test(ext)) {
                const url = URL.createObjectURL(new Blob([data], { type: ext === 'svg' ? 'image/svg+xml' : `image/${ext === 'jpg' ? 'jpeg' : ext}` }))
                previewArea.replaceChildren(h('div', { class: 'picture-box' }, h('img', { src: url, alt: entry.name })))
              } else {
                previewArea.replaceChildren(h('div', { class: 'muted small', text: entry.name }), renderCode(td.decode(data), entry.name))
              }
            } catch (err) {
              previewArea.replaceChildren(h('span', { class: 'wrong small', text: err.message }))
            }
          },
        }, h('span', { class: 'grow name', text: entry.name }), h('span', { class: 'muted small num', text: fmtSize(entry.size) }))
        list.append(btn)
      }
      wrap.append(list, previewArea)
      box.replaceChildren(wrap)
    }
    return show(password)
  }

  async function renderDocx(box, zip) {
    const entry = zip.find('word/document.xml')
    if (!entry) throw Error('Invalid Word document (missing word/document.xml).')
    const xml = td.decode(await zip.extract(entry))
    const doc = new DOMParser().parseFromString(xml, 'application/xml')
    const body = h('div', { class: 'rich-doc stack' })
    for (const node of doc.getElementsByTagName('*')) {
      if (node.localName === 'p' && node.parentElement?.localName === 'body') {
        const text = [...node.getElementsByTagName('*')].filter(x => x.localName === 't').map(x => x.textContent).join('')
        if (!text.trim()) continue
        const styleEl = [...node.getElementsByTagName('*')].find(x => x.localName === 'pStyle')
        const styleVal = styleEl?.getAttribute('w:val') || styleEl?.getAttribute('val') || ''
        const tag = /^Heading1/i.test(styleVal) ? 'h2' : /^Heading2/i.test(styleVal) ? 'h3' : /^Heading/i.test(styleVal) ? 'h4' : 'p'
        body.append(h(tag, { text }))
      } else if (node.localName === 'tbl' && node.parentElement?.localName === 'body') {
        const table = h('table')
        for (const tr of [...node.children].filter(x => x.localName === 'tr')) {
          const row = h('tr')
          for (const tc of [...tr.children].filter(x => x.localName === 'tc')) {
            const cellText = [...tc.getElementsByTagName('*')].filter(x => x.localName === 't').map(x => x.textContent).join(' ')
            row.append(h('td', { text: cellText }))
          }
          table.append(row)
        }
        body.append(h('div', { class: 'md-table' }, table))
      }
    }
    if (!body.childElementCount) body.append(h('span', { class: 'muted', text: 'Empty document.' }))
    box.replaceChildren(body)
  }

  async function renderXlsx(box, zip) {
    const shared = []
    const ssEntry = zip.find('xl/sharedStrings.xml')
    if (ssEntry) {
      const ssDoc = new DOMParser().parseFromString(td.decode(await zip.extract(ssEntry)), 'application/xml')
      for (const si of [...ssDoc.getElementsByTagName('*')].filter(x => x.localName === 'si')) {
        shared.push([...si.getElementsByTagName('*')].filter(x => x.localName === 't').map(x => x.textContent).join(''))
      }
    }
    const sheets = zip.entries.filter(e => /^xl\/worksheets\/sheet\d+\.xml$/i.test(e.name)).sort((a, b) => a.name.localeCompare(b.name))
    if (!sheets.length) throw Error('Invalid Excel workbook (no worksheets found).')
    const wbNames = []
    const wbEntry = zip.find('xl/workbook.xml')
    if (wbEntry) {
      const wbDoc = new DOMParser().parseFromString(td.decode(await zip.extract(wbEntry)), 'application/xml')
      for (const s of [...wbDoc.getElementsByTagName('*')].filter(x => x.localName === 'sheet')) {
        wbNames.push(s.getAttribute('name') || `Sheet ${wbNames.length + 1}`)
      }
    }
    const wrap = h('div', { class: 'stack rich-xlsx' })
    const tabs = h('div', { class: 'line' })
    const tableWrap = h('div', { class: 'md-table' })
    const showSheet = async idx => {
      const xml = td.decode(await zip.extract(sheets[idx]))
      const sDoc = new DOMParser().parseFromString(xml, 'application/xml')
      const table = h('table')
      const rows = [...sDoc.getElementsByTagName('*')].filter(x => x.localName === 'row').slice(0, 500)
      for (const [rIdx, r] of rows.entries()) {
        const tr = h('tr')
        for (const c of [...r.children].filter(x => x.localName === 'c').slice(0, 100)) {
          const t = c.getAttribute('t')
          const vEl = [...c.children].find(x => x.localName === 'v')
          const isEl = [...c.children].find(x => x.localName === 'is')
          let val = ''
          if (t === 's' && vEl) val = shared[Number(vEl.textContent)] ?? ''
          else if (t === 'inlineStr' && isEl) val = isEl.textContent || ''
          else if (vEl) val = vEl.textContent || ''
          tr.append(h(rIdx === 0 ? 'th' : 'td', { text: val }))
        }
        table.append(tr)
      }
      tableWrap.replaceChildren(table)
      ;[...tabs.children].forEach((b, i) => b.setAttribute('aria-pressed', i === idx ? 'true' : 'false'))
    }
    if (sheets.length > 1) {
      sheets.forEach((_, idx) => {
        tabs.append(h('button', { type: 'button', class: 'btn ghost small', dataset: { c: 'preview.sheet-tab' }, text: wbNames[idx] || `Sheet ${idx + 1}`, onclick: () => showSheet(idx) }))
      })
      wrap.append(tabs)
    }
    wrap.append(tableWrap)
    box.replaceChildren(wrap)
    await showSheet(0)
  }

  async function renderPptx(box, zip) {
    const slides = zip.entries.filter(e => /^ppt\/slides\/slide\d+\.xml$/i.test(e.name)).sort((a, b) => {
      const na = Number(a.name.match(/slide(\d+)/i)?.[1] || 0)
      const nb = Number(b.name.match(/slide(\d+)/i)?.[1] || 0)
      return na - nb
    })
    if (!slides.length) throw Error('Invalid PowerPoint deck (no slides found).')
    const wrap = h('div', { class: 'stack rich-slides' })
    for (const [idx, s] of slides.entries()) {
      const sDoc = new DOMParser().parseFromString(td.decode(await zip.extract(s)), 'application/xml')
      const card = h('div', { class: 'card rich-slide' })
      card.append(h('div', { class: 'muted small', text: `Slide ${idx + 1}` }))
      for (const p of [...sDoc.getElementsByTagName('*')].filter(x => x.localName === 'p')) {
        const line = [...p.getElementsByTagName('*')].filter(x => x.localName === 't').map(x => x.textContent).join('')
        if (line.trim()) card.append(h('p', { text: line }))
      }
      wrap.append(card)
    }
    box.replaceChildren(wrap)
  }

  async function renderOdf(box, bytes, name, password) {
    const zip = parseZip(bytes)
    const manEntry = zip.find('META-INF/manifest.xml')
    const manDoc = manEntry ? new DOMParser().parseFromString(td.decode(await zip.extract(manEntry)), 'application/xml') : null
    let contentBytes
    try {
      contentBytes = manDoc ? await decryptOdfEntry(zip, manDoc, 'content.xml', password) : await zip.extract(zip.find('content.xml'))
    } catch (err) {
      if (err.code === 'password-required' || err.code === 'password-incorrect') {
        showPasswordPrompt(box, name, err.code === 'password-incorrect', p => renderOdf(box, bytes, name, p))
        return
      }
      throw err
    }
    if (!contentBytes) throw Error('Invalid OpenDocument file (missing content.xml).')
    const doc = new DOMParser().parseFromString(td.decode(contentBytes), 'application/xml')
    const ext = extOf(name)
    if (ext === 'ods') {
      const wrap = h('div', { class: 'stack' })
      for (const tbl of [...doc.getElementsByTagName('*')].filter(x => x.localName === 'table')) {
        const title = tbl.getAttribute('table:name') || tbl.getAttribute('name') || 'Sheet'
        wrap.append(h('div', { class: 'muted small', text: title }))
        const table = h('table')
        const rows = [...tbl.children].filter(x => x.localName === 'table-row').slice(0, 300)
        for (const [rIdx, r] of rows.entries()) {
          const tr = h('tr')
          for (const c of [...r.children].filter(x => x.localName === 'table-cell').slice(0, 80)) {
            const rep = Math.min(Number(c.getAttribute('table:number-columns-repeated') || 1), 10)
            const txt = (c.textContent || '').trim()
            if (!txt && rep > 1) continue
            for (let k = 0; k < rep; k++) tr.append(h(rIdx === 0 ? 'th' : 'td', { text: txt }))
          }
          if (tr.childElementCount) table.append(tr)
        }
        wrap.append(h('div', { class: 'md-table' }, table))
      }
      box.replaceChildren(wrap)
      return
    }
    if (ext === 'odp') {
      const wrap = h('div', { class: 'stack rich-slides' })
      const pages = [...doc.getElementsByTagName('*')].filter(x => x.localName === 'page')
      pages.forEach((pg, idx) => {
        const card = h('div', { class: 'card rich-slide' }, h('div', { class: 'muted small', text: `Slide ${idx + 1}` }))
        for (const p of [...pg.getElementsByTagName('*')].filter(x => x.localName === 'p' || x.localName === 'h')) {
          if (p.textContent?.trim()) card.append(h('p', { text: p.textContent.trim() }))
        }
        wrap.append(card)
      })
      box.replaceChildren(wrap)
      return
    }
    const body = h('div', { class: 'rich-doc stack' })
    for (const node of [...doc.getElementsByTagName('*')].filter(x => x.localName === 'h' || x.localName === 'p')) {
      if (!node.textContent?.trim()) continue
      body.append(h(node.localName === 'h' ? 'h3' : 'p', { text: node.textContent.trim() }))
    }
    box.replaceChildren(body)
  }

  async function renderOffice(box, bytes, name, password) {
    if (isOle2(bytes)) {
      try {
        bytes = await decryptAgileOffice(bytes, password)
      } catch (err) {
        if (err.code === 'password-required' || err.code === 'password-incorrect') {
          showPasswordPrompt(box, name, err.code === 'password-incorrect', p => renderOffice(box, bytes, name, p))
          return
        }
        throw err
      }
    }
    const ext = extOf(name)
    if (ext === 'odt' || ext === 'ods' || ext === 'odp') return renderOdf(box, bytes, name, password)
    const zip = parseZip(bytes)
    if (ext === 'docx') return renderDocx(box, zip)
    if (ext === 'xlsx') return renderXlsx(box, zip)
    if (ext === 'pptx') return renderPptx(box, zip)
    throw Error(`Unsupported Office file: ${name}`)
  }

  function renderNotebook(box, bytes) {
    const nb = JSON.parse(td.decode(bytes))
    const cells = Array.isArray(nb.cells) ? nb.cells : []
    const wrap = h('div', { class: 'stack rich-nb' })
    for (const [idx, cell] of cells.entries()) {
      const src = Array.isArray(cell.source) ? cell.source.join('') : String(cell.source || '')
      const card = h('div', { class: 'card nb-cell' })
      if (cell.cell_type === 'markdown') {
        card.append(renderMarkdownSafe(src))
      } else {
        const count = cell.execution_count != null ? `[${cell.execution_count}]` : `[${idx + 1}]`
        card.append(h('div', { class: 'muted small num', text: `In ${count}` }), renderCode(src, 'py'))
        for (const out of cell.outputs || []) {
          if (out.output_type === 'stream') {
            const t = Array.isArray(out.text) ? out.text.join('') : String(out.text || '')
            card.append(h('pre', { class: 'out', text: t }))
          } else if (out.data) {
            if (out.data['image/png']) {
              const png = Array.isArray(out.data['image/png']) ? out.data['image/png'].join('') : out.data['image/png']
              card.append(h('img', { src: `data:image/png;base64,${png.trim()}`, alt: 'Notebook output', class: 'nb-img' }))
            } else if (out.data['text/plain']) {
              const t = Array.isArray(out.data['text/plain']) ? out.data['text/plain'].join('') : String(out.data['text/plain'])
              card.append(h('pre', { class: 'out', text: t }))
            }
          } else if (out.output_type === 'error') {
            card.append(h('pre', { class: 'out wrong', text: `${out.ename || 'Error'}: ${out.evalue || ''}` }))
          }
        }
      }
      wrap.append(card)
    }
    if (!cells.length) wrap.append(h('span', { class: 'muted', text: 'Empty notebook.' }))
    box.replaceChildren(wrap)
  }

  async function renderEpub(box, bytes) {
    const zip = parseZip(bytes)
    const container = zip.find('META-INF/container.xml')
    let opfPath = ''
    if (container) {
      const cDoc = new DOMParser().parseFromString(td.decode(await zip.extract(container)), 'application/xml')
      opfPath = cDoc.querySelector('rootfile')?.getAttribute('full-path') || ''
    }
    if (!opfPath) opfPath = zip.entries.find(e => e.name.endsWith('.opf'))?.name || ''
    if (!opfPath) throw Error('Invalid EPUB archive (missing OPF manifest).')
    const baseDir = opfPath.includes('/') ? opfPath.slice(0, opfPath.lastIndexOf('/') + 1) : ''
    const opfDoc = new DOMParser().parseFromString(td.decode(await zip.extract(zip.find(opfPath))), 'application/xml')
    const title = opfDoc.getElementsByTagNameNS('*', 'title')[0]?.textContent || 'Ebook'
    const manifest = new Map()
    for (const item of [...opfDoc.getElementsByTagName('*')].filter(x => x.localName === 'item')) {
      manifest.set(item.getAttribute('id'), item.getAttribute('href'))
    }
    const spine = [...opfDoc.getElementsByTagName('*')].filter(x => x.localName === 'itemref').map(x => manifest.get(x.getAttribute('idref'))).filter(Boolean)
    const wrap = h('div', { class: 'stack rich-epub' })
    wrap.append(h('h3', { text: title }))
    const nav = h('div', { class: 'line' })
    const chapterBox = h('div', { class: 'rich-doc stack' })
    const openChapter = async idx => {
      const href = spine[idx]
      const entry = zip.find(baseDir + href) || zip.find(href)
      if (!entry) return
      const html = td.decode(await zip.extract(entry))
      const doc = new DOMParser().parseFromString(html, 'text/html')
      chapterBox.replaceChildren()
      for (const el of doc.body.querySelectorAll('h1,h2,h3,h4,p,li,blockquote')) {
        const text = (el.textContent || '').trim()
        if (text) chapterBox.append(h(el.localName === 'li' ? 'p' : el.localName, { text }))
      }
      if (!chapterBox.childElementCount && doc.body.textContent?.trim()) {
        chapterBox.append(h('p', { text: doc.body.textContent.trim() }))
      }
      ;[...nav.children].forEach((b, i) => b.setAttribute('aria-pressed', i === idx ? 'true' : 'false'))
    }
    if (spine.length > 1) {
      spine.slice(0, 40).forEach((_, idx) => {
        nav.append(h('button', { type: 'button', class: 'btn ghost small', dataset: { c: 'preview.chapter' }, text: `Chapter ${idx + 1}`, onclick: () => openChapter(idx) }))
      })
      wrap.append(nav)
    }
    wrap.append(chapterBox)
    box.replaceChildren(wrap)
    if (spine.length) await openChapter(0)
    else chapterBox.append(h('span', { class: 'muted', text: 'No chapters found.' }))
  }

  let fontSeq = 0
  async function renderFont(box, bytes, name) {
    const family = `IchorPreviewFont_${++fontSeq}`
    const face = new FontFace(family, bytes)
    await face.load()
    document.fonts.add(face)
    const sample = h('input', { type: 'text', value: 'The quick brown fox jumps over the lazy dog 0123456789', 'aria-label': 'Sample text', dataset: { c: 'preview.font-sample' } })
    const lines = h('div', { class: 'stack font-specimens' })
    const draw = text => {
      lines.replaceChildren(...[14, 20, 32, 44].map(px => h('div', { class: 'font-row' },
        h('span', { class: 'muted small num', text: `${px}px` }),
        h('div', { style: `font-family: "${family}", sans-serif; font-size: ${px}px; line-height: 1.3;`, text }),
      )))
    }
    sample.addEventListener('input', () => draw(sample.value || 'AaBbCc 0123'))
    draw(sample.value)
    box.replaceChildren(h('div', { class: 'stack rich-font' }, h('div', { class: 'muted small', text: name }), sample, lines))
  }

  async function renderBytes(box, kind, bytes, name) {
    const ext = extOf(name)
    if (kind === 'zip' || /^(zip|jar|whl)$/.test(ext)) return renderZip(box, bytes, name)
    if (kind === 'office' || /^(docx|xlsx|pptx|odt|ods|odp)$/.test(ext)) return renderOffice(box, bytes, name)
    if (kind === 'notebook' || ext === 'ipynb') return renderNotebook(box, bytes)
    if (kind === 'epub' || ext === 'epub') return renderEpub(box, bytes)
    if (kind === 'font' || /^(ttf|otf|woff|woff2)$/.test(ext)) return renderFont(box, bytes, name)
    if (kind === 'pdf' || ext === 'pdf') {
      const url = URL.createObjectURL(new Blob([bytes], {type:'application/pdf'}))
      const viewer = h('div', {dataset:{viewer:'pdf', src:url, name, size:bytes.byteLength}})
      box.replaceChildren(viewer)
      try { await window.ichorView(viewer) } finally { URL.revokeObjectURL(url) }
      return
    }
    if (/^(mp3|wav|ogg|oga|m4a|flac|opus|aac)$/.test(ext)) {
      const url = URL.createObjectURL(new Blob([bytes], { type: `audio/${ext === 'mp3' ? 'mpeg' : ext}` }))
      box.replaceChildren(h('audio', { controls: true, src: url, 'aria-label': name }))
      return
    }
    if (/^(mp4|webm|mov|m4v|ogv)$/.test(ext)) {
      const url = URL.createObjectURL(new Blob([bytes], { type: `video/${ext === 'mov' || ext === 'm4v' ? 'mp4' : ext}` }))
      box.replaceChildren(h('video', { controls: true, playsinline: true, src: url, 'aria-label': name }))
      return
    }
    if (/^(png|jpg|jpeg|gif|webp|avif|bmp|svg)$/.test(ext)) {
      const mime = ext === 'svg' ? 'image/svg+xml' : `image/${ext === 'jpg' ? 'jpeg' : ext}`
      const url = URL.createObjectURL(new Blob([bytes], { type: mime }))
      box.replaceChildren(h('div', { class: 'picture-box' }, h('img', { src: url, alt: name })))
      return
    }
    const text = td.decode(bytes)
    if (ext === 'csv' || ext === 'tsv') {
      let raw = false
      const body = h('div', { class: 'stack' })
      const toggle = h('button', { type: 'button', class: 'btn ghost small', dataset: { c: 'preview.toggle-raw' }, text: 'Raw' })
      const draw = () => {
        toggle.textContent = raw ? 'Rendered' : 'Raw'
        if (raw) body.replaceChildren(renderCode(text, name))
        else {
          const sheet = h('div', { class: 'sheet', dataset: { size: bytes.length, tabs: ext === 'tsv' ? '1' : '' } })
          const url = URL.createObjectURL(new Blob([bytes], { type: 'text/plain' }))
          sheet.dataset.src = url
          body.replaceChildren(sheet)
          window.ichorSheet?.(sheet)
        }
      }
      toggle.onclick = () => { raw = !raw; draw() }
      box.replaceChildren(h('div', { class: 'line' }, h('span', { class: 'grow muted small', text: name }), toggle), body)
      draw()
      return
    }
    if (ext === 'md' || ext === 'markdown') {
      let raw = false
      const body = h('div')
      const toggle = h('button', { type: 'button', class: 'btn ghost small', dataset: { c: 'preview.toggle-raw' }, text: 'Raw' })
      const draw = () => { toggle.textContent = raw ? 'Rendered' : 'Raw'; body.replaceChildren(raw ? renderCode(text, name) : renderMarkdownSafe(text)) }
      toggle.onclick = () => { raw = !raw; draw() }
      box.replaceChildren(h('div', { class: 'line' }, h('span', { class: 'grow muted small', text: name }), toggle), body)
      draw()
      return
    }
    if (ext === 'html' || ext === 'htm') {
      let raw = false
      const body = h('div')
      const toggle = h('button', { type: 'button', class: 'btn ghost small', dataset: { c: 'preview.toggle-raw' }, text: 'Raw' })
      const draw = () => { toggle.textContent = raw ? 'Rendered' : 'Raw'; body.replaceChildren(raw ? renderCode(text, name) : renderHtmlSandboxed(text, name)) }
      toggle.onclick = () => { raw = !raw; draw() }
      box.replaceChildren(h('div', { class: 'line' }, h('span', { class: 'grow muted small', text: name }), toggle), body)
      draw()
      return
    }
    box.replaceChildren(renderCode(text, name))
  }

  async function openEl(el, force) {
    if (el.dataset.ready && !force) return
    const size = Number(el.dataset.size || 0), name = el.dataset.name || 'file', kind = el.dataset.kind || ''
    if (!force && size > LARGE_PREVIEW_BYTES) {
      el.dataset.ready = 'gate'
      const gate = h('div', { class: 'stack preview-gate' },
        h('span', { text: `${name} is ${fmtSize(size)}.` }),
        h('button', { type: 'button', class: 'btn', dataset: { c: 'preview.load-anyway' }, text: 'Load anyway', onclick: () => openEl(el, true) }),
      )
      el.replaceChildren(gate)
      return
    }
    el.dataset.ready = '1'
    el.textContent = 'Loading…'
    try {
      const resp = await fetch(el.dataset.src)
      if (!resp.ok) throw Error('Could not load this file.')
      const bytes = new Uint8Array(await resp.arrayBuffer())
      await renderBytes(el, kind, bytes, name)
    } catch (err) {
      el.replaceChildren(h('span', { class: 'wrong', text: err.message || 'Could not preview this file.' }))
    }
  }

  async function previewFileBlob(box, file, force) {
    if (file.size > 128 * 1024 * 1024) { box.textContent = 'This file is too large to preview. You can still send it.'; return }
    if (!force && file.size > LARGE_PREVIEW_BYTES) {
      const gate = h('div', { class: 'stack preview-gate' },
        h('span', { text: `${file.name} is ${fmtSize(file.size)}.` }),
        h('button', { type: 'button', class: 'btn', dataset: { c: 'preview.load-anyway' }, text: 'Load anyway', onclick: () => previewFileBlob(box, file, true) }),
      )
      box.replaceChildren(gate)
      return
    }
    box.textContent = 'Loading…'
    try {
      const bytes = new Uint8Array(await file.arrayBuffer())
      await renderBytes(box, '', bytes, file.name)
    } catch (err) {
      box.replaceChildren(h('span', { class: 'wrong', text: err.message || 'Could not preview this file.' }))
    }
  }

  // Add a Raw/Table toggle to CSV/TSV sheets rendered by `ichorSheet`.
  const origSheet = window.ichorSheet
  window.ichorSheet = async el => {
    const size = Number(el.dataset.size || 0)
    if (size > LARGE_PREVIEW_BYTES && !el.dataset.forceLoad) {
      el.dataset.ready = 'gate'
      const gate = h('div', { class: 'stack preview-gate' },
        h('span', { text: `${el.dataset.name || 'This table'} is ${fmtSize(size)}.` }),
        h('button', { type: 'button', class: 'btn', dataset: { c: 'preview.load-anyway' }, text: 'Load anyway', onclick: () => { el.dataset.forceLoad = '1'; delete el.dataset.ready; window.ichorSheet(el) } }),
      )
      el.replaceChildren(gate)
      return
    }
    await origSheet(el)
    if (!el.querySelector('.sheet-box') || el.querySelector('[data-c="preview.toggle-raw"]')) return
    let raw = false, rawEl = null
    const about = el.firstElementChild
    const sheetBox = el.querySelector('.sheet-box')
    const bar = h('div', { class: 'line' })
    const btn = h('button', {
      type: 'button', class: 'btn ghost small', dataset: { c: 'preview.toggle-raw' }, text: 'Raw',
      onclick: async () => {
        raw = !raw
        btn.textContent = raw ? 'Table' : 'Raw'
        sheetBox.hidden = raw
        if (raw) {
          if (!rawEl) {
            const txt = await fetch(el.dataset.src).then(r => r.text()).catch(() => 'Could not load raw source.')
            rawEl = renderCode(txt, el.dataset.name || 'table.csv')
            el.append(rawEl)
          }
          rawEl.hidden = false
        } else if (rawEl) rawEl.hidden = true
      },
    })
    if (about) { about.classList.add('grow'); bar.append(about, btn); el.prepend(bar) }
  }

  window.ichorRichPreview = { open: openEl, file: previewFileBlob, renderBytes }
})()
