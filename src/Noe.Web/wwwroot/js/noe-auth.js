(() => {
    const toggle = document.querySelector("[data-password-toggle]");
    const password = document.getElementById("auth-passphrase");
    if (!toggle || !password) return;

    function setPasswordVisibility(visible) {
        password.type = visible ? "text" : "password";
        toggle.textContent = visible ? "Hide password" : "Show password";
    }

    toggle.addEventListener("click", () => setPasswordVisibility(password.type === "password"));
    password.form?.addEventListener("submit", () => setPasswordVisibility(false));
    window.addEventListener("pagehide", () => setPasswordVisibility(false));
    toggle.hidden = false;
})();
