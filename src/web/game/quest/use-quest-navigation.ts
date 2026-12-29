/** Cite registration, deep-link focus, passage highlight, scroll jump, and quest keyboard shortcuts. */
import { useCallback, useEffect, useRef, type Dispatch, type RefObject, type SetStateAction } from "react"
import { can } from "../../../rights.ts"
import type { Quest, Task } from "../../../types.ts"
import {
  findPassageRanges,
  highlightPassageInElement,
  readCiteSource,
  registerCiteHandler,
  type CiteOpenRequest,
  type CiteTarget,
} from "../../cite.tsx"
import { feel } from "../../effects/feel.ts"
import { foldKey, readBody, type ReportFolds } from "../../report-body.tsx"
import { busy } from "../../ui.tsx"
import type { FightCiteOpen } from "../fight.tsx"
import { useKeys } from "../kit.tsx"
import { DETAIL_TARGETS, parseNoteTarget, parseTaskTarget, pickVisibleElement, PROOF_TARGETS, queryVisible } from "./helpers.ts"

export function useQuestNavigation({
  q,
  tasks,
  effectiveQuestId,
  inner,
  guest,
  canAct,
  target,
  jumpSeq,
  mainRef,
  headingRef,
  reportFolds,
  activeCiteJump,
  composerMode,
  selectedTaskId,
  setGoneCite,
  setReportLookup,
  setWorkDetailsOpen,
  setVictoryMoreOpen,
  setShowDoneMap,
  setSelectedTaskId,
  setPlanOpen,
  setPlanTouched,
  setAskedOpen,
  setDetailsOpen,
  setNotesOpen,
  setProofRevealSeq,
  setFightCiteOpen,
  setActiveCiteJump,
  setFlashed,
  setComposerMode,
}: {
  q?: Quest
  tasks: Task[]
  effectiveQuestId?: string
  inner: boolean
  guest?: boolean
  canAct: boolean
  target?: string
  jumpSeq: number
  mainRef: RefObject<HTMLElement | null>
  headingRef: RefObject<HTMLHeadingElement | null>
  reportFolds: RefObject<ReportFolds>
  activeCiteJump?: { seq: number; req: CiteOpenRequest }
  composerMode: "change" | "add" | null
  selectedTaskId: string | null
  setGoneCite: Dispatch<SetStateAction<CiteTarget | undefined>>
  setReportLookup: Dispatch<SetStateAction<"loading" | "retry" | undefined>>
  setWorkDetailsOpen: Dispatch<SetStateAction<boolean>>
  setVictoryMoreOpen: Dispatch<SetStateAction<boolean>>
  setShowDoneMap: Dispatch<SetStateAction<boolean>>
  setSelectedTaskId: Dispatch<SetStateAction<string | null>>
  setPlanOpen: Dispatch<SetStateAction<boolean>>
  setPlanTouched: Dispatch<SetStateAction<boolean>>
  setAskedOpen: Dispatch<SetStateAction<boolean>>
  setDetailsOpen: Dispatch<SetStateAction<boolean>>
  setNotesOpen: Dispatch<SetStateAction<boolean>>
  setProofRevealSeq: Dispatch<SetStateAction<number>>
  setFightCiteOpen: Dispatch<SetStateAction<FightCiteOpen | undefined>>
  setActiveCiteJump: Dispatch<SetStateAction<{ seq: number; req: CiteOpenRequest } | undefined>>
  setFlashed: Dispatch<SetStateAction<string | undefined>>
  setComposerMode: Dispatch<SetStateAction<"change" | "add" | null>>
}) {
  const qRef = useRef(q)
  qRef.current = q
  const tasksRef = useRef(tasks)
  tasksRef.current = tasks
  const citeClaimedRef = useRef(false)

  useEffect(() => {
    if (!target) headingRef.current?.focus()
  }, [q?.id, !!q])

  // Register `openCite` handler for this quest page BEFORE the deep-link effect so cite jumps own scroll & highlight.
  useEffect(() => {
    if (!effectiveQuestId) return
    return registerCiteHandler(req => {
      const c = req.cite
      if (c.quest !== effectiveQuestId) return false
      if (c.agent) return false
      if (c.change && qRef.current && inner) return false

      citeClaimedRef.current = true
      const curQ = qRef.current
      if (!curQ) {
        setGoneCite(c)
        req.resolve("reached")
        return true
      }

      setGoneCite(undefined)
      setReportLookup(undefined)
      const part = c.part
      const isLiveQuest = curQ.state === "delivered"
      if (c.task || (part && /^(?:rounds?|evidence|finding|later|proof)(?:[:-]|$)/.test(part))) setWorkDetailsOpen(true)
      if (c.task) {
        if (isLiveQuest) setVictoryMoreOpen(true)
        const taskObj = tasksRef.current.find(x => x.id === c.task)
        if (taskObj) {
          if (taskObj.state === "done") setShowDoneMap(true)
          setSelectedTaskId(taskObj.id)
        }
      } else if (part === "plan") {
        setPlanOpen(true)
        setPlanTouched(true)
        if (isLiveQuest) setVictoryMoreOpen(true)
      } else if (part === "asked") {
        setAskedOpen(true)
        if (isLiveQuest) setVictoryMoreOpen(true)
      } else if (part && DETAIL_TARGETS.has(part)) {
        setDetailsOpen(true)
        if (isLiveQuest) setVictoryMoreOpen(true)
      } else if (part === "proof") {
        if (isLiveQuest) setVictoryMoreOpen(true)
        setProofRevealSeq(s => s + 1)
      } else if (part) {
        const roundM = /^round[:-](\d+)$/.exec(part)
        const evM = /^evidence[:-](\d+)$/.exec(part)
        const findingM = /^finding[:-](\d+)$/.exec(part)
        if (roundM) {
          setFightCiteOpen({ seq: req.seq, round: Number(roundM[1]), openHealed: true })
        } else if (evM) {
          setFightCiteOpen({ seq: req.seq, round: Number(evM[1]), openProof: true })
        } else if (findingM) {
          setFightCiteOpen({ seq: req.seq, openHealed: true })
        } else if (part === "evidence" || part === "rounds" || (isLiveQuest && (part === "later" || part === "built"))) {
          setFightCiteOpen({ seq: req.seq, openProof: true, openHealed: true })
        }
      }

      setActiveCiteJump({ seq: req.seq, req })
      return true
    })
  }, [effectiveQuestId, inner])

  // Deep-link target opening
  useEffect(() => {
    if (citeClaimedRef.current) {
      citeClaimedRef.current = false
      return
    }
    if (!q || !target) return
    const taskId = parseTaskTarget(target)
    const noteId = parseNoteTarget(target)
    let selector = ""

    if (taskId) {
      setWorkDetailsOpen(true)
      setSelectedTaskId(taskId)
      if (q.state === "delivered") setVictoryMoreOpen(true)
      const t = tasks.find(x => x.id === taskId)
      if (t?.state === "done") setShowDoneMap(true)
      selector = `[data-target="task:${CSS.escape(taskId)}"]`
    } else if (noteId) {
      setDetailsOpen(true)
      setNotesOpen(true)
      if (q.state === "delivered") setVictoryMoreOpen(true)
      selector = `[data-target="note:${CSS.escape(noteId)}"]`
    } else if (target === "notes") {
      setDetailsOpen(true)
      setNotesOpen(true)
      if (q.state === "delivered") setVictoryMoreOpen(true)
      selector = `[data-target="notes"]`
    } else if (target === "plan") {
      setPlanOpen(true)
      setPlanTouched(true)
      if (q.state === "delivered") setVictoryMoreOpen(true)
      selector = `[data-target="plan"]`
    } else if (target === "result") {
      setWorkDetailsOpen(true)
      selector = `[data-target="rounds"], [data-target="built"], [data-target="proof"]`
    } else if (target === "threads") {
      selector = `[data-target="threads"]`
    } else if (PROOF_TARGETS.has(target)) {
      selector = target === "proof" ? "" : `[data-target="${CSS.escape(target)}"]`
    } else if (DETAIL_TARGETS.has(target)) {
      setDetailsOpen(true)
      if (q.state === "delivered") setVictoryMoreOpen(true)
      selector = `[data-target="${CSS.escape(target)}"]`
    } else if (target !== "agents" && target !== "chat" && target !== "changes" && !target.startsWith("changes/")) {
      selector = `[data-target="${CSS.escape(target)}"]`
    }

    if (!selector) return

    let timer: ReturnType<typeof setTimeout> | undefined
    let raf2 = 0
    let rafFlash = 0
    const focusTarget = (attempt: number) => {
      const root = mainRef.current
      if (!root) return
      const el = pickVisibleElement(root, selector) ?? document.getElementById(target)
      if (!el) {
        if (attempt < 3) raf2 = requestAnimationFrame(() => focusTarget(attempt + 1))
        return
      }
      for (let p = el.parentElement; p && p !== root; p = p.parentElement) {
        if (p instanceof HTMLDetailsElement && !p.open) p.open = true
      }
      el.scrollIntoView({ block: "center" })
      const flashKey = taskId ? `task:${taskId}` : noteId ? `note:${noteId}` : target
      setFlashed(undefined)
      rafFlash = requestAnimationFrame(() => {
        setFlashed(flashKey)
        timer = setTimeout(() => setFlashed(prev => (prev === flashKey ? undefined : prev)), 2500)
      })
    }
    const raf = requestAnimationFrame(() => focusTarget(0))
    return () => {
      cancelAnimationFrame(raf)
      cancelAnimationFrame(raf2)
      cancelAnimationFrame(rafFlash)
      clearTimeout(timer)
    }
  }, [q?.id, target, jumpSeq])

  // Locate, scroll to, and highlight the cited passage after folds & panels commit (or show gone/changed banner).
  useEffect(() => {
    if (!activeCiteJump || activeCiteJump.req.cite.quest !== effectiveQuestId) return
    let cancelled = false
    let rafId: number | undefined
    let timerId: ReturnType<typeof setTimeout> | undefined
    let flashClear: ReturnType<typeof setTimeout> | undefined
    let stopRead: (() => void) | undefined
    let observer: MutationObserver | undefined
    let searched = false
    const { req } = activeCiteJump
    const c = req.cite
    const part = c.part

    const flashFallback = (key: string) => {
      setFlashed(undefined)
      requestAnimationFrame(() => {
        if (cancelled) return
        setFlashed(key)
        flashClear = setTimeout(() => setFlashed(prev => (prev === key ? undefined : prev)), 2500)
      })
    }

    const collectCandidates = (root: HTMLElement): { el: HTMLElement; flashKey: string }[] => {
      const out: { el: HTMLElement; flashKey: string }[] = []
      const seen = new Set<HTMLElement>()
      const add = (els: HTMLElement[], flashKey: string) => {
        for (const el of els) {
          if (!seen.has(el)) {
            seen.add(el)
            out.push({ el, flashKey })
          }
        }
      }

      if (c.task) {
        const fk = `task:${c.task}`
        add(queryVisible(root, `[data-task-detail="${CSS.escape(c.task)}"]`), fk)
        add(queryVisible(root, `[data-task-id="${CSS.escape(c.task)}"]`), fk)
        return out
      }

      if (part === "report") {
        // Highlighting a container opens every nested details. Search its leaves instead.
        add(queryVisible(root, ".report-short, .report-fold > summary, .report-suggests li, .report .md"), part)
        return out
      }

      if (part) {
        const findingM = /^finding[:-](\d+)$/.exec(part)
        if (findingM) {
          add(queryVisible(root, `[data-finding="${CSS.escape(findingM[1]!)}"]`), "rounds")
          add(queryVisible(root, `[data-target="rounds"]`), "rounds")
          return out
        }
        const roundM = /^round[:-](\d+)$/.exec(part)
        if (roundM) {
          add(queryVisible(root, `.jf-round-detail .jf-round-why`), "rounds")
          add(queryVisible(root, `.jf-round-detail`), "rounds")
          add(queryVisible(root, `[data-target="rounds"]`), "rounds")
          return out
        }
        const evM = /^evidence[:-](\d+)$/.exec(part)
        if (evM) {
          add(queryVisible(root, `.jf-round-detail .jf-proof-list`), "evidence")
          add(queryVisible(root, `[data-target="evidence"]`), "evidence")
          return out
        }
        // First try visible [data-cite] elements with exact matching part.
        const matchingSources = queryVisible(root, "[data-cite]").filter(el => readCiteSource(el)?.part === part)
        add(matchingSources, part)
        // Then try matching [data-target] sections.
        add(queryVisible(root, `[data-target="${CSS.escape(part)}"]`), part)
        if (part === "why") add(queryVisible(root, `.gq-why-banner`), "why")
        if (part === "plan") add(queryVisible(root, `.gq-gets`), "plan")
        if (part === "built") add(queryVisible(root, `.jf-v-new, .jf-v-look, .jf-moment-v, .gq-gets`), "built")
        return out
      }

      // Whole quest / title cite
      add(queryVisible(root, `.gq-title, .jf-v-title`), "built")
      add(queryVisible(root, `[data-cite]:not(.report)`), "built")
      return out
    }

    const nearestFallbackEl = (root: HTMLElement): HTMLElement | undefined => {
      if (c.task) return queryVisible(root, `[data-target="way"]`)[0]
      if (part) {
        if (/^(?:finding|round)[:-]/.test(part) || part === "rounds") return queryVisible(root, `[data-target="rounds"]`)[0]
        if (/^evidence/.test(part)) return queryVisible(root, `[data-target="evidence"], [data-target="rounds"]`)[0]
        return queryVisible(root, `[data-target="${CSS.escape(part)}"]`)[0]
      }
      return undefined
    }

    const attemptLocate = (attempt: number) => {
      if (cancelled) return
      const root = mainRef.current
      if (!root) {
        setGoneCite(c)
        req.resolve("reached")
        return
      }
      const candidates = collectCandidates(root)
      for (const { el, flashKey } of candidates) {
        if (highlightPassageInElement(el, c.text, () => flashFallback(flashKey))) {
          setGoneCite(undefined)
          req.resolve("reached")
          return
        }
      }
      if (part === "report" && !searched) {
        searched = true
        // Older inline reports can already contain a folded passage.
        for (const el of root.querySelectorAll<HTMLElement>(".report details:not([open]) .md")) {
          if (findPassageRanges(el, c.text).length && highlightPassageInElement(el, c.text, () => flashFallback("report"))) {
            req.resolve("reached")
            return
          }
        }
        if (reportFolds.current.size && c.quest) {
          setReportLookup("loading")
          stopRead = readBody({ source: "cite", quest: c.quest, text: c.text }, result => {
            if (cancelled || result.status === "loading") return
            stopRead?.()
            if (result.status === "retry") {
              setReportLookup("retry")
              req.resolve("offline")
              return
            }
            setReportLookup(undefined)
            const resume = () => {
              if (!cancelled) rafId = requestAnimationFrame(() => attemptLocate(0))
            }
            if (result.status === "ready" && result.match &&
              reportFolds.current.get(foldKey(result.match))?.(result.match, resume)) return
            resume()
          })
          return
        }
      }
      if (c.task && candidates.some(({ el }) => el.querySelector('[data-read="loading"]'))) {
        // The selected detail owns the request. Resume on commit, even on a slow connection.
        observer = new MutationObserver(() => {
          observer?.disconnect()
          rafId = requestAnimationFrame(() => attemptLocate(attempt))
        })
        observer.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ["data-read"] })
        return
      }
      // Wait for proof output fetches or async React fold commits before declaring gone/changed.
      const proofLoading = part === "proof" && queryVisible(root, `.proof-out-state`).some(e => e.textContent?.includes("Loading"))
      if (proofLoading && attempt < 25) {
        timerId = setTimeout(() => attemptLocate(attempt + 1), 80)
        return
      }
      if (attempt < 4) {
        rafId = requestAnimationFrame(() => attemptLocate(attempt + 1))
        return
      }
      // Place is gone or text has changed -> stay on nearest surviving place (this quest page) and show the passage!
      const near = nearestFallbackEl(root)
      if (near) near.scrollIntoView({ block: "nearest" })
      setGoneCite(c)
      req.resolve("reached")
    }

    rafId = requestAnimationFrame(() => attemptLocate(0))
    return () => {
      cancelled = true
      if (rafId !== undefined) cancelAnimationFrame(rafId)
      clearTimeout(timerId)
      clearTimeout(flashClear)
      stopRead?.()
      observer?.disconnect()
    }
  }, [activeCiteJump, effectiveQuestId])

  const jumpTo = useCallback((selector: string, openDetailsFirst?: boolean) => {
    if (openDetailsFirst) {
      setDetailsOpen(true)
      setVictoryMoreOpen(true)
    }
    requestAnimationFrame(() => {
      const root = mainRef.current
      const el = root ? pickVisibleElement(root, selector) : null
      for (let parent = el?.parentElement; parent && parent !== root; parent = parent.parentElement) {
        if (parent instanceof HTMLDetailsElement && !parent.open) parent.open = true
      }
      el?.scrollIntoView({ behavior: "smooth", block: "start" })
    })
  }, [])

  useKeys(
    [
      {
        key: "d",
        label: "Toggle developer details",
        group: "Quest",
        run: () => {
          if (guest) return false
          setDetailsOpen(v => !v)
          if (q?.state === "delivered") setVictoryMoreOpen(true)
          feel("switch")
        },
      },
      {
        key: "p",
        label: "Toggle plan",
        group: "Quest",
        run: () => {
          if (q?.small || !q?.plan) return false
          setPlanOpen(v => !v)
          setPlanTouched(true)
          feel("switch")
        },
      },
      {
        key: "a",
        label: "Add a note to this quest",
        group: "Quest",
        run: () => {
          if (!canAct || !q) return false
          if (q.state === "asking" || q.state === "push?" || q.state === "stuck") {
            if (!can(q, q.state === "asking" ? "change" : "say")) return false
            setComposerMode(m => (m === "change" ? null : "change"))
          } else if (busy(q) || q.state === "posted" || q.state === "paused") {
            if (!can(q, "say")) return false
            setComposerMode(m => (m === "add" ? null : "add"))
          } else {
            return false
          }
          feel("open")
        },
      },
      {
        key: "Escape",
        label: "Close open panel or composer",
        group: "Quest",
        run: () => {
          if (composerMode) {
            setComposerMode(null)
            feel("close")
            return
          }
          if (selectedTaskId) {
            setSelectedTaskId(null)
            feel("close")
            return
          }
          return false
        },
      },
    ],
    !!q,
  )

  return { jumpTo }
}
