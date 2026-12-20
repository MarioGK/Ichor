export function canonicalProjectLink(path, origin) {
  if (!/^\/p\/[^/?#\\]+(?:\/t\/[^/?#\\]+)?(?:[?#].*)?$/.test(path ?? "")) return null;
  const url = new URL(path, origin);
  if (url.origin !== origin || !/^\/p\/[^/]+(?:\/t\/[^/]+)?$/.test(url.pathname)) return null;
  return url.origin + url.pathname;
}

export async function shareProjectLink(path, origin, platform) {
  const url = canonicalProjectLink(path, origin);
  if (!url) return "This project link is unavailable.";
  if (typeof platform.share === "function") {
    try {
      await platform.share({ url });
      return "Link shared.";
    } catch (error) {
      if (error?.name === "AbortError") return "";
    }
  }
  try {
    await platform.clipboard.writeText(url);
    return "Link copied.";
  } catch {
    return "Couldn’t copy this link. Open the view in a new tab to copy its address.";
  }
}

export function bindShareLink(button, status) {
  button.addEventListener("click", async () => {
    button.disabled = true;
    status.textContent = "";
    try {
      status.textContent = await shareProjectLink(button.dataset.sharePath, location.origin, navigator);
    } finally {
      button.disabled = false;
    }
  });
  button.disabled = false;
}
