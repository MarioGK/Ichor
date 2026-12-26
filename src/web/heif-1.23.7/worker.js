// Decodes one HEIC or HEIF photo with libheif, beside the page and in a worker of its own.
import build from "./libheif.js"

// 50 MP covers a 48 MP iPhone photo (8064x6048 = 48.77 MP).
const MAX_SIDE = 16384
const MAX_PIXELS = 50_000_000

onmessage = async e => {
  let decoder, all = []
  const lib = build()
  try {
    const bytes = e.data instanceof Uint8Array ? e.data : new Uint8Array(e.data)
    decoder = new lib.HeifDecoder()
    all = decoder.decode(bytes)
    // Other pictures, such as tiles, can come before the photo itself.
    const photo = all.find(i => i.is_primary()) ?? all[0]
    if (!photo) throw Error("This is not a readable HEIC photo.")
    const width = photo.get_width(), height = photo.get_height()
    if (!(width > 0 && height > 0) || width > MAX_SIDE || height > MAX_SIDE || width * height > MAX_PIXELS) {
      throw Error("Ichor opens photos up to 48 megapixels here. Send it as JPEG.")
    }
    const data = new Uint8ClampedArray(width * height * 4)
    for (let i = 3; i < data.length; i += 4) data[i] = 255
    const picture = await new Promise((done, bad) =>
      photo.display({ width, height, data }, d => (d ? done(d) : bad(Error("This HEIC photo is damaged."))))
    )
    for (const i of all) i.free()
    all = []
    if (decoder?.decoder) {
      lib.heif_context_free(decoder.decoder)
      decoder = null
    }
    postMessage({ width, height, data: picture.data.buffer }, [picture.data.buffer])
  } catch (error) {
    postMessage({ error: error?.message || "This HEIC photo cannot be read." })
  } finally {
    for (const i of all) i.free()
    if (decoder?.decoder) lib.heif_context_free(decoder.decoder)
  }
}
