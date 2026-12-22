(() => {
    if ("serviceWorker" in navigator && window.isSecureContext) {
        navigator.serviceWorker.register("/sw.js", { scope: "/" }).catch(() => {});
    }

    const toggle = document.querySelector("[data-password-toggle]");
    const password = document.getElementById("auth-passphrase");
    if (!toggle || !password) return;

    function setPasswordVisibility(visible) {
        password.type = visible ? "text" : "password";
        const label = visible ? "Hide password" : "Show password";
        toggle.setAttribute("aria-label", label);
        toggle.setAttribute("aria-pressed", visible ? "true" : "false");
        toggle.title = label;
    }

    toggle.addEventListener("click", () => setPasswordVisibility(password.type === "password"));
    password.form?.addEventListener("submit", () => setPasswordVisibility(false));
    window.addEventListener("pagehide", () => setPasswordVisibility(false));
    toggle.hidden = false;
})();
