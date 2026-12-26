/** Injects a deferred stylesheet into <head> at most once per page load. */
export function injectStyleOnce(key: string, css: string): void {
  if (typeof document === "undefined") return
  if (document.querySelector(`style[data-ichor-css="${key}"]`)) return
  const el = document.createElement("style")
  el.dataset.ichorCss = key
  el.textContent = css
  document.head.appendChild(el)
}
