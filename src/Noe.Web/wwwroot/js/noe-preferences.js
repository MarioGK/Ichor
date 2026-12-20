const choices = {
  density: ["comfortable", "compact"],
  timestamps: ["show", "hide"],
  badges: ["show", "hide"],
  motion: ["device", "reduce"],
  fontSize: ["13", "12", "14", "16", "18", "20"],
  diffLayout: ["auto", "inline", "split"],
  diffWhitespace: ["ignore", "show"],
  diffWrap: ["off", "on"],
  diffUnchanged: ["hide", "show"]
};
const panels = new WeakSet();
let observer;

function app() {
  return document.querySelector(".noe-app");
}

function storageKey() {
  const { preferenceUser, preferenceWorkspace } = app()?.dataset ?? {};
  return preferenceUser && preferenceWorkspace
    ? "noe:preferences:" + JSON.stringify([preferenceUser, preferenceWorkspace])
    : null;
}

export function readPreferences() {
  let saved = {};
  try {
    const key = storageKey();
    if (key) saved = JSON.parse(localStorage.getItem(key)) ?? {};
  } catch { /* Storage can be disabled. */ }
  return Object.fromEntries(Object.entries(choices).map(([name, values]) =>
    [name, values.includes(saved[name]) ? saved[name] : values[0]]));
}

function apply() {
  const root = app();
  if (!root) return;
  const prefs = readPreferences();
  root.dataset.chatDensity = prefs.density;
  root.dataset.chatTimestamps = prefs.timestamps;
  root.dataset.projectBadges = prefs.badges;
  root.dataset.motion = prefs.motion;
  for (const panel of root.querySelectorAll("[data-preference]")) {
    if (Object.hasOwn(prefs, panel.dataset.preference)) panel.value = prefs[panel.dataset.preference];
  }
  document.dispatchEvent(new CustomEvent("noe-editor-font-size", { detail: Number(prefs.fontSize) }));
  document.dispatchEvent(new CustomEvent("noe-diff-preferences", { detail: prefs }));
}

export function initPreferences() {
  if (!observer && app()) {
    observer = new MutationObserver(apply);
    observer.observe(app(), {
      attributes: true,
      attributeFilter: ["data-preference-user", "data-preference-workspace"]
    });
    window.addEventListener("storage", event => { if (event.key === storageKey()) apply(); });
  }
  apply();
}

export function bindPanel(panel) {
  if (!panel || panels.has(panel)) return;
  panels.add(panel);
  apply();
  panel.addEventListener("change", event => {
    const field = event.target;
    const name = field.dataset.preference;
    const key = storageKey();
    if (!key || !Object.hasOwn(choices, name) || !choices[name].includes(field.value)) return;
    const next = { ...readPreferences(), [name]: field.value };
    try { localStorage.setItem(key, JSON.stringify(next)); } catch { /* Storage can be disabled. */ }
    apply();
  });
}
