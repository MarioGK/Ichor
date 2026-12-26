/** Which picture is open. Small on purpose: a page that only offers to open one does not carry the viewer. */
export interface PictureRequest {
  src: string
  name: string
  type?: string
  caption?: string
  /** Optional Blob/File backing a `blob:` src so bytes can be checked without fetch. */
  blob?: Blob
  onMark?: (file: File) => true | string | Promise<true | string>
}

let activePicture: PictureRequest | null = null
const pictureListeners = new Set<() => void>()
export const subscribePicture = (f: () => void) => (pictureListeners.add(f), () => void pictureListeners.delete(f))
const tellPicture = () => { for (const f of pictureListeners) f() }
export const openedPicture = () => activePicture

export function openPicture(req: PictureRequest) {
  activePicture = req
  tellPicture()
}

export function closePicture() {
  if (!activePicture) return
  activePicture = null
  tellPicture()
}
