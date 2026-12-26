import { Button } from "../../game/kit.tsx"
import { useEffect, useState } from "react"
import type { KeysThere } from "../../../about.ts"
import { useLiveSlice } from "../../live.ts"
import { clock, day } from "../../ui.tsx"
import { Own, Section, useRole } from "../row.tsx"
import { items, type Tab } from "../tab.ts"

const S = items({
  version: { name: "What is new", what: "The last versions of Ichor, the newest first.", help: "Ichor renews itself. An open page loads a new version by itself when you are not writing.", words: "release update version changes history" },
  data: { name: "Where your data is", what: "All of it is kept in one place, and is there on each of your devices.", help: "When the store does not answer, changes are kept on the server and sent later.", words: "store terrascale database saved" },
  keys: { name: "Keys", what: "What Ichor can reach. A key itself is never shown.", help: "There means that it is set, not that it was tried. You put a key into the folder of secrets on the server and start Ichor again.", words: "secret token api password missing", who: "owner" },
})
const names: [keyof KeysThere, string, string][] = [
  ["store", "TerraScale", "Without it the data stays in a file on the server."],
  ["signin", "Signing in", "Without it only the owner’s link opens Ichor."],
  ["github", "GitHub", "Without it Ichor does not see your repositories, and rented machines cannot work."],
  ["models", "Models for rented machines", "Without it nothing can be rented."],
  ["rent", "Agent 37", "Without it nothing can be rented."],
  ["speech", "Speech", "Without it a recording is sent, but not written down."],
]
function Keys() {
  const [there, set] = useState<KeysThere>(), [why, say] = useState(""), [turn, again] = useState(0)
  useEffect(() => { let here = true; say(""); fetch("/about/keys").then(async r => { const x = await r.json(); if (here) r.ok ? set(x) : say(x.wrong) }).catch(() => { if (here) say("Ichor does not answer.") }); return () => { here = false } }, [turn])
  if (why) return <div className="st-note" role="alert"><p>{why}</p><div><Button feelKind={false} onClick={() => again(turn + 1)}>Try again</Button></div></div>
  return <ul className="st-list">{names.map(([k, name, without]) => <li key={k}><span className="st-grow"><b>{name}</b>{there && !there[k] && <small>{without}</small>}</span><span>{!there ? "…" : there[k] ? "There" : "Missing"}</span></li>)}</ul>
}
function View() {
  const { store: s, version, rawVersions } = useLiveSlice(st => ({
    store: st.store,
    version: st.version,
    rawVersions: st.settings.find(x => x.id === "main")?.versions,
  }))
  const role = useRole(), versions = rawVersions ?? []
  return <>
    <Section><Own s={S.version}>
      {versions.length ? <ul className="st-list">{versions.map((v, i) => <li key={v.at}><span className="st-grow"><b>{v.news?.[0] ?? "Not known what is new"}</b>{v.news?.slice(1).map(n => <span key={n}>{n}</span>)}<small>{day(v.at)}, {clock(v.at)}{i === 0 && version === v.version ? ", runs now" : ""}</small></span></li>)}</ul> : null}
      <p><small>Version {version.slice(0, 9) || "not known"}</small></p>
    </Own></Section>
    {role === "owner" && <Section><Own s={S.keys}><Keys /></Own></Section>}
    <Section><Own s={S.data}><p>{!s ? "Not known yet." : !s.ok ? "The store does not answer. Changes are kept and sent later." : s.kind === "terrascale" ? "At TerraScale." : "In memory (no TerraScale key)."}</p></Own></Section>
  </>
}
export const about: Tab = { id: "about", place: "ichor", name: "About", what: "What is new, what Ichor can reach, and where your data is.", icon: "info", who: "all", items: S, now: ({ live }) => { if (live.store && !live.store.ok) return "The store does not answer"; const v = live.settings.find(x => x.id === "main")?.versions?.[0]; return v && `New ${day(v.at).toLowerCase()}, ${clock(v.at)}` }, View }
