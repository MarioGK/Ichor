/** Brand marks stay local. Isolating each SVG as an image also scopes its gradient IDs. */
import { makerOf } from "../../model-list.ts"
import { splitModel } from "../../model-words.ts"
import antigravity from "./providers/antigravity.svg" with { type: "text" }
import claude from "./providers/claude.svg" with { type: "text" }
import codex from "./providers/codex.svg" with { type: "text" }
import deepseek from "./providers/deepseek.svg" with { type: "text" }
import gemini from "./providers/gemini.svg" with { type: "text" }
import google from "./providers/google.svg" with { type: "text" }
import mistral from "./providers/mistral.svg" with { type: "text" }
import openai from "./providers/openai.svg" with { type: "text" }
import opencode from "./providers/opencode.svg" with { type: "text" }
import zai from "./providers/zai.svg" with { type: "text" }

const logos = new Map<string, string>()
function register(svg: string, ...names: string[]) {
  const url = "data:image/svg+xml," + encodeURIComponent(svg)
  for (const name of names) logos.set(name, url)
}
register(claude, "anthropic", "claude", "claudeagent", "claudecode")
register(openai, "openai")
register(codex, "codex")
register(google, "google")
register(gemini, "gemini", "geminicli")
register(antigravity, "antigravity")
register(opencode, "opencode", "opencodego", "opencodezen")
register(deepseek, "deepseek")
register(zai, "zai", "zhipu")
register(mistral, "mistral", "mistralai")

type Props = { name: string; fallback?: string } | { model: string }

export function ProviderLogo(props: Props) {
  let name: string
  if ("model" in props) {
    const { provider, id } = splitModel(props.model)
    name = makerOf(provider, id)
  } else name = props.name
  const src = logos.get(name.toLowerCase().replace(/[ ._-]/g, ""))
  if (src) return <img className="mp-logo" src={src} width={20} height={20} title={name} alt="" aria-hidden="true" draggable={false} />
  return "fallback" in props && props.fallback ? <span className="mp-mark" aria-hidden="true" title={name}>{props.fallback}</span> : null
}
