// noe-uuid.js: RFC 9562 UUIDv7 for clientCommandId idempotency keys.
// Layout: 48-bit unix_ts_ms | ver(4)=0111 | rand_a(12) | var(2)=10 | rand_b(62).
// Monotonic within one page: rand_a acts as a 12-bit counter inside the same millisecond (RFC 9562 §6.2, method 1);
// on counter overflow the timestamp is advanced by 1 ms.

const HEX = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, "0"));
let lastMs = -1;
let seq = 0;

/** @returns {string} a lowercase, hyphenated UUIDv7 string. */
export function uuidv7() {
  const b = new Uint8Array(16);
  crypto.getRandomValues(b);

  let ms = Date.now();
  if (ms > lastMs) {
    seq = ((b[6] & 0x0f) << 8) | b[7];
    seq &= 0x7ff; // start in the lower half so the counter has room to grow
  } else {
    ms = lastMs;
    seq++;
    if (seq > 0xfff) { ms++; seq = 0; }
  }
  lastMs = ms;

  // 48-bit big-endian timestamp (split to stay inside safe 32-bit bit operations).
  const hi = Math.floor(ms / 0x100000000);
  const lo = ms >>> 0;
  b[0] = (hi >>> 8) & 0xff;
  b[1] = hi & 0xff;
  b[2] = (lo >>> 24) & 0xff;
  b[3] = (lo >>> 16) & 0xff;
  b[4] = (lo >>> 8) & 0xff;
  b[5] = lo & 0xff;
  b[6] = 0x70 | ((seq >>> 8) & 0x0f); // version 7
  b[7] = seq & 0xff;
  b[8] = 0x80 | (b[8] & 0x3f);        // variant 10xx

  let s = "";
  for (let i = 0; i < 16; i++) {
    s += HEX[b[i]];
    if (i === 3 || i === 5 || i === 7 || i === 9) s += "-";
  }
  return s;
}

/** Extracts the unix-ms timestamp from a UUIDv7 string (diagnostics/tests). */
export function uuidv7Time(id) {
  return parseInt(id.replace(/-/g, "").slice(0, 12), 16);
}

if (typeof window !== "undefined") window.noeUuid = uuidv7;
