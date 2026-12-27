/** Only the memory tab needs Markdown here. Keep its parser out of the initial page. */
import { Markdown } from "../markdown.tsx"
import { Icon, Sure } from "../ui.tsx"

export function Known({ title, empty, items, forget, open }: { title?: string; empty: string; items: { id: string; name?: string; text: string; note?: string }[]; /** Without it nothing can be taken away here. */ forget?: (id: string) => unknown; open?: boolean }) {
  const list = !items.length ? <p><small>{empty}</small></p>
    : <ul className="known">{items.map(x => <li key={x.id}>
      <div>{x.name && <b>{x.name}</b>}<Markdown text={x.text} />{x.note && <small>{x.note}</small>}</div>
      {forget && <Sure className="quiet" ask="Forget it?" onYes={() => forget(x.id)}>Forget</Sure>}
    </li>)}</ul>
  return title ? <details className="known" open={open || undefined}><summary className="fold-sum"><Icon name="down" size={14} />{title} <span>{items.length}</span></summary>{list}</details> : list
}
