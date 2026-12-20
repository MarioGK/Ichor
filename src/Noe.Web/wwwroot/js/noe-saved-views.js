const storeKey = (workspace, user) => "noe:views:" + JSON.stringify([workspace, user]);
const valid = href => typeof href === "string" && /^\/p\/[\w.%~-]+(?:\/t\/[\w.%~-]+)?$/.test(href);

export function load(workspace, user) {
    try {
        const value = JSON.parse(localStorage.getItem(storeKey(workspace, user))) ?? {};
        return {
            saved: Array.isArray(value.saved) ? value.saved.filter(view => valid(view?.href) && typeof view.label === "string").slice(0, 20) : [],
            lastClosed: valid(value.lastClosed) ? value.lastClosed : null
        };
    } catch {
        return { saved: [], lastClosed: null };
    }
}

export function change(workspace, user, action, href, label) {
    if (!valid(href)) return null;
    const value = load(workspace, user);
    if (action === "toggle") {
        const saved = value.saved.some(view => view.href === href);
        value.saved = saved ? value.saved.filter(view => view.href !== href)
            : [{ href, label: label.slice(0, 120) }, ...value.saved].slice(0, 20);
    } else if (action === "close") {
        value.lastClosed = href;
    } else {
        return null;
    }
    try {
        localStorage.setItem(storeKey(workspace, user), JSON.stringify(value));
        return value;
    } catch {
        return null;
    }
}
