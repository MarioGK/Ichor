// Decodes one HEIC or HEIF photo with libheif, beside the page and in a worker of its own.
import build from './libheif.js'

onmessage = async e => {
  let decoder, all = []
  const lib = build()
  try {
    decoder = new lib.HeifDecoder()
    all = decoder.decode(e.data)
    // Other pictures, such as tiles, can come before the photo itself.
    const photo = all.find(i => i.is_primary()) ?? all[0]
    if (!photo) throw Error('This is not a readable HEIC photo.')
    const width = photo.get_width(), height = photo.get_height()
    if (!(width > 0 && height > 0) || width > 16384 || height > 16384 || width * height > 32e6) throw Error('Ichor shows pictures of up to 32 megapixels. Download this one.')
    const empty = new ImageData(width, height)
    for (let i = 3; i < empty.data.length; i += 4) empty.data[i] = 255
    const picture = await new Promise((done, bad) => photo.display(empty, d => d ? done(d) : bad(Error('This HEIC photo is damaged.'))))
    postMessage({ picture })
  } catch (error) { postMessage({ error: error?.message || 'This HEIC photo cannot be read.' }) } finally {
    for (const i of all) i.free()
    if (decoder?.decoder) lib.heif_context_free(decoder.decoder)
  }
}
