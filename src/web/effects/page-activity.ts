/**
 * Tracks page visibility on `document.documentElement[data-page-hidden]` so CSS
 * infinite animations pause immediately whenever the tab or page is hidden.
 */
function syncPageHidden() {
  if (typeof document === "undefined" || !document.documentElement) return
  const ds = document.documentElement.dataset
  if (!ds) return
  if (document.hidden) ds.pageHidden = "true"
  else delete ds.pageHidden
}

if (typeof document !== "undefined") {
  syncPageHidden()
  document.addEventListener("visibilitychange", syncPageHidden)
}

export { syncPageHidden }
