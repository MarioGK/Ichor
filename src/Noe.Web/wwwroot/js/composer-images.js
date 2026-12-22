const bindings = new WeakMap();
const formats = new Map([['image/png', 'png'], ['image/jpeg', 'jpg'], ['image/gif', 'gif'], ['image/webp', 'webp']]);

function clipboardImages(data) {
  const files = Array.from(data?.items ?? [])
    .filter(item => item.kind === 'file')
    .map(item => item.getAsFile())
    .filter(file => file?.type.startsWith('image/'));
  return files.length ? files : Array.from(data?.files ?? []).filter(file => file.type.startsWith('image/'));
}

async function thumbnail(file) {
  const bitmap = await createImageBitmap(file);
  try {
    const scale = Math.min(1, 96 / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL('image/jpeg', 0.75);
  } finally {
    bitmap.close();
  }
}

async function upload(file, threadId, maxBytes, signal) {
  const extension = formats.get(file.type);
  if (!extension) throw new Error('Use a PNG, JPEG, GIF or WebP image.');
  if (!file.size || file.size > maxBytes) throw new Error('The image is empty or exceeds the upload limit.');
  const preview = await thumbnail(file).catch(() => null);
  if (!preview) throw new Error('The browser could not read this image.');
  const body = new FormData();
  body.append('threadId', threadId);
  body.append('file', file, file.name || `clipboard.${extension}`);
  const response = await fetch('/api/uploads', {
    method: 'POST', headers: { 'X-Noe-Csrf': '1' }, body, signal
  });
  if (!response.ok) throw new Error(response.status === 413 ? 'The image exceeds the upload limit.' : 'Image upload failed. Try again.');
  const result = await response.json();
  if (!result.attachmentId || result.threadId !== threadId || result.contentType !== file.type || result.size !== file.size)
    throw new Error('The image upload could not be verified.');
  return { id: result.attachmentId, name: result.name, mediaType: result.contentType, sizeBytes: result.size, preview };
}

const savedKey = threadId => 'noe-draft-images:' + threadId;

/** Keeps the uploaded images of an unsent message in this tab, next to its text draft. */
export function saveImages(threadId, images) {
  try {
    if (images.length) sessionStorage.setItem(savedKey(threadId), JSON.stringify(images));
    else sessionStorage.removeItem(savedKey(threadId));
  } catch { /* Without storage the images last until the page reloads. */ }
}

export function savedImages(threadId) {
  try {
    return JSON.parse(sessionStorage.getItem(savedKey(threadId)) ?? '[]');
  } catch {
    return [];
  }
}

export function bindImagePaste(area, dotnet, threadId, maxBytes) {
  if (!area || !threadId || bindings.has(area)) return;
  const controller = new AbortController();
  const { signal } = controller;
  bindings.set(area, controller);
  area.addEventListener('paste', event => {
    if (event.defaultPrevented || area.disabled || area.readOnly || area.form?.dataset.recording === 'true') return;
    const files = clipboardImages(event.clipboardData);
    if (!files.length) return;
    // Leave native text insertion intact for mixed clipboard contents.
    if (!event.clipboardData.getData('text/plain')) event.preventDefault();
    void attach(files).catch(() => {});
  }, { signal });

  async function attach(files) {
    const slots = await dotnet.invokeMethodAsync('BeginImagePaste', files.length);
    if (slots <= 0) return;
    try {
      for (const file of files.slice(0, slots)) {
        if (signal.aborted) return;
        let image;
        try {
          image = await upload(file, threadId, maxBytes, signal);
        } catch (error) {
          if (signal.aborted) return;
          await dotnet.invokeMethodAsync('ImagePasteFailed', error instanceof TypeError ? 'Image upload failed. Try again.' : error.message);
          continue;
        }
        if (!signal.aborted) await dotnet.invokeMethodAsync('AddPastedImage', image);
      }
    } finally {
      if (!signal.aborted) await dotnet.invokeMethodAsync('EndImagePaste');
    }
  }
}

export function unbindImagePaste(area) {
  bindings.get(area)?.abort();
  bindings.delete(area);
}
