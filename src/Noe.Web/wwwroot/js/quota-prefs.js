const key = "noe:quota:v1";

export function read() {
  try {
    const saved = JSON.parse(localStorage.getItem(key));
    return saved && typeof saved === "object" ? saved : {};
  } catch {
    return {};
  }
}

export function write(prefs) {
  try {
    localStorage.setItem(key, JSON.stringify(prefs));
  } catch { /* Storage can be disabled. */ }
}
