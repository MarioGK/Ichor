import { forbiddenPathReason } from "./small.ts"
import type { Quest, Task } from "./types.ts"

// Workers on CLI Proxy can read text tool results only. Proof commands and
// pictures collected independently by Ichor and the Angel aren't worker tools.
const media = /\b(?:images?|screenshots?|pictures?|photos?|audio|recordings?|videos?|movies?|binar(?:y|ies)|multimodal|visual(?:ly)?|browser screenshots?|screen shots?|watch video|listen to|view[-_]image|input_image|pixels?|preview_screenshot|pdf|png|jpe?g|webp|gif|wav|mp[34]|webm|non[- ]text)\b/i
const broad = /\b(?:repo(?:sitory)?[- ]wide|codebase|(?:entire|whole) (?:repo(?:sitory)?|project|system)|(?:all|every) (?:files?|modules?|components?|packages?)|unbounded|everything|across (?:the )?(?:repo(?:sitory)?|project))\b/i
const difficult = /\b(?:complex|difficult|architecture|redesign|rewrite|overhaul|cross[- ](?:cutting|server)|concurren\w*|deadlocks?|race(?: conditions?)?|persistence|migrat\w*|security|auth(?:entication|orization)?|permissions?|secrets?|credentials?|billing|payments?|deployments?|production|merge(?: conflicts?| repairs?)?|rebase|benchmarks?|responsive layout|keyboard navigation)\b/i
const research = /\b(?:research|investigate|trace|find|locate|list|inspect|read|review|summari[sz]e|compare|identify|document|explain|map|reports?|check|audit|scout|analy[sz]e|synthesi[sz]e|findings?|join (?:the )?(?:answers|reports|findings))\b/i
const edit = /\b(?:edit|update|add|fix|format|rename|replace|adjust|correct|implement|write|document|change|link|label|extract|simplify|count|render|tests?|fixtures?|assertions?|coverage|regression|typo|copy|formatting|documentation)\b/i

// Fold accents before matching so word boundaries also work in Portuguese.
const fold = (value: string) => value.normalize("NFD").replace(/\p{M}/gu, "")
// In Portuguese, gravação also means a database write. Match just the
// unambiguous save phrase so a separate request to inspect media still wins.
const dataWritePt = /\b(?:dispensar a gravacao(?=[.,;:!?\n]|$)|versao antes da gravacao(?=[.,;:!?\n]|$)|gravacao (?:n[oa]|d[oa]s?) (?:banco de dados|registros?|dados|alteracoes|tabelas?))\b/gi
// “Print” can mean a screenshot in Portuguese. A code identifier, function
// call or print operation in a proof log needs no image. Ignore only that
// token, so a second request to inspect an actual screenshot still wins.
const printOperation = /(?<=[a-z0-9_]-)print(?=-)|\bprint(?=\(|\s+(?:call|function)\b)/gi
const mediaPt = /\b(?:imagem|imagens|capturas? (?:de |da )?(?:tela|ecra)|prints?|fotos?|fotografias?|audios?|gravac(?:ao|oes)|videos?|filmes?|binari[oa]s?|visuais|visualmente|midias?|nao[- ]textua(?:l|is)|ouvir|ouca|escut(?:e|ar))\b/i
const broadPt = /\b(?:tod[oa]s? (?:[oa]s? )?(?:codigo|arquivos?|ficheiros?|modulos?|componentes?|pacotes?|repositorios?|projetos?|sistemas?|classes?|pastas?|soluc(?:ao|oes)|base de codigo)|(?:codigo|repositorio|projeto|sistema|solucao|base de codigo) (?:inteir[oa]|complet[oa])|base de codigo|em massa|sem limites?|tudo)\b/i
const difficultPt = /\b(?:complex[oa]s?|dific(?:il|eis)|arquitetura|redesenh\w*|reescrev\w*|reescrita|concorr\w*|condic(?:ao|oes) de corrida|persistencia|migr\w*|seguranca|sensiv(?:el|eis)|controle de acesso|banco de dados|autentic\w*|autoriz\w*|permiss(?:ao|oes)|segredos?|senhas?|chaves?|credencia(?:l|is)|cobrancas?|faturamento|pagamentos?|implantac(?:ao|oes)|producao|conflitos? de mesclagem|layout responsivo|navegacao (?:por|com o) teclado)\b/i
const researchPt = /\b(?:(?:pesquis|encontr|localiz|list|inspecion|revis|compar|analis|audit)(?:ar|em?)|(?:investigu|rastrei|identifiqu|expliqu|mapei|verifiqu|busqu)em?|(?:investig|rastre|identific|explic|mape|verific|busc)ar|ler|leiam?|resum(?:am?|ir))\b/i
const writePt = /\b(?:(?:edit|atualiz|adicion|ajust|alter|format|renome|implement|document|cri|mud|adapt|acrescent|consert)(?:ar|em?)|(?:modific|troc|simplific)ar|(?:modifiqu|troqu|simplifiqu)em?|corr(?:igir|ijam?)|(?:inclu|substitu|extra|inser)(?:ir|am?)|(?:escrev|remov)(?:er|am?))\b/i
const testsPt = /\b(?:testar|testes?|testem|testando|cobertura|regressao|asser(?:cao|coes)|correcao|edicao|ajuste|formatacao|documentacao)\b/i
const angelProof = /\b(?:the |o )?Angel (?:(?:will |can |to )?(?:verify|check|review|inspect|capture|collect)|(?:vai |deve |pode |ira )?(?:verific|revis|inspecion|captur|colet|valid)(?:a|ar|ara|e)|confer(?:e|ir|ira)|confira)\b[^.;,\n]*/gi

const textPath = /^(?:[\w-][\w.-]*\/)*[\w-][\w.-]*\.(?:[cm]?[jt]sx?|css|scss|html?|mdx?|txt|jsonc?|ya?ml|toml|py|rs|go|java|kt|rb|php|sh|vue|svelte|swift|dart|exs?|c|cs|cpp|h)$/i

export function safeFlashPath(path: string): boolean {
  return textPath.test(path) && !path.includes("..") && !forbiddenPathReason(path)
}

export function flashMediaCompatible(t: Partial<Task>, q: Partial<Quest>): boolean {
  if (q.media?.length || t.files?.some(path => /\.(?:png|jpe?g|webp|gif|pdf|wav|mp[34]|webm|mov|m4a|ogg)$/i.test(path))) return false
  const scope = [t.title, t.brief, t.done_means].filter(Boolean).join("\n") || [q.title, q.goal].join("\n")
  const work = fold([scope, t.why].join("\n")).replace(angelProof, "").replace(dataWritePt, "")
  return !media.test(work) && !mediaPt.test(work.replace(printOperation, ""))
}

export function textWork(t: Partial<Task>, q: Partial<Quest>): boolean {
  if (t.role === "repair" || ("merge" in t && t.merge) || ("retryMerge" in t && t.retryMerge)) return false
  return flashMediaCompatible(t, q)
}

export function flashWork(t: Partial<Task>, q: Partial<Quest>): boolean {
  const files = t.files ?? []
  // Keep ambiguous, repeated, mixed or merge repairs with a stronger worker.
  // Only fresh, bounded Angel findings naming the assigned files can qualify.
  if (t.role === "repair") {
    if (t.tries !== 0 || t.run || t.tried?.length || t.why || (q.round ?? 1) > 2 ||
        !files.length || files.length > 2 || files.some(f => !t.brief?.includes(f)) ||
        !textWork({ ...t, role: "builder" }, q)) return false
  } else if (!textWork(t, q)) return false
  if (files.length > 4 || !files.every(safeFlashPath)) return false
  const work = fold([t.title, t.brief, t.done_means].join("\n"))
  const checked = t.role === "scout" && !files.length ? work.replace(/\bmerge suggestions that are the same\b/gi, "") : work
  if (broad.test(checked) || broadPt.test(checked) || difficult.test(checked) || difficultPt.test(checked)) return false
  const scope = fold([t.title, t.brief].join(" ")).trim()
  if (!scope) return false
  // A scout cannot turn an unscoped write into read-only work by its role alone.
  const readScope = scope.replace(/\b(?:do not|don't|never|without)\s+(?:edit|modify|rewrite|write to|patch|update)(?=\s+(?:any|the|a)?\s*(?:files?|code|src\/|docs\/))/gi, "")
  if (t.role === "scout" && /\b(?:edit|modify|rewrite|write to|patch|update) (?:the |a )?(?:files?|code|src\/|docs\/)/i.test(readScope)) return false
  if (t.role === "scout") {
    if (writePt.test(work.replace(/\bsem (?:editar|alterar|modificar|escrever)\b/gi, ""))) return false
    if (!files.length && q.files?.some(path => !safeFlashPath(path))) return false
    const read = research.test(scope) || researchPt.test(scope)
    return files.length ? !!t.rule || read : read && scope.split(/\s+/).length >= 3
  }
  if (!files.length) return false
  return !!t.rule || t.role === "tester" || edit.test(scope) || writePt.test(scope) || testsPt.test(scope)
}
