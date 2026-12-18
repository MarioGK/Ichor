(() => {
  const btn = document.getElementById("retry-btn");
  const pill = document.getElementById("status-pill");
  const statusText = document.getElementById("status-text");

  function retry() {
    if (btn) {
      btn.disabled = true;
      btn.textContent = "Reconnecting…";
    }
    window.location.reload();
  }

  function syncOnlineState() {
    const online = navigator.onLine;
    if (pill) pill.dataset.online = online ? "true" : "false";
    if (statusText) statusText.textContent = online ? "Network restored" : "Connection offline";
  }

  btn?.addEventListener("click", retry);
  window.addEventListener("online", () => {
    syncOnlineState();
    retry();
  });
  window.addEventListener("offline", syncOnlineState);
  syncOnlineState();
})();
