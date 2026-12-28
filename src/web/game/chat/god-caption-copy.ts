/**
 * Natural, truthful headline and compact folded header status for workspace God chat
 * notifications (Fold into header A and Side flag E). Pure and side-effect free.
 */
import type { GodCaption } from "../../effects/god-caption.ts"

export type GodCaptionCopyInput = Omit<GodCaption, "questId"> & {
  questId?: string
  leaderName?: string
  level?: number
  decision?: "plan" | "release"
  report?: boolean
  confirmedLive?: boolean
}

export type GodCaptionCopy = {
  headline: string
  status: string
}

const clean = (value?: string): string => (value ?? "").replace(/\s+/g, " ").trim()

function questTag(n?: number): string {
  return n !== undefined ? `#${n}` : "Quest"
}

function questObj(n?: number): string {
  return n !== undefined ? `#${n}` : "a quest"
}

function hasLeader(name?: string): string {
  return clean(name)
}

export function godCaptionCopy(value: GodCaptionCopyInput): GodCaptionCopy {
  const n = value.questN
  const tag = questTag(n)
  const obj = questObj(n)
  const who = hasLeader(value.leaderName)
  const state = clean(value.state)
  const moment = value.moment

  // Leader level notices never fabricate a quest number.
  if (moment === "level") {
    const level = value.level
    if (level !== undefined) {
      return {
        headline: who ? `${who} reached level ${level}` : `Leader reached level ${level}`,
        status: `Lv ${level}`,
      }
    }
    return {
      headline: who ? `${who} leveled up` : "Leader leveled up",
      status: "Level up",
    }
  }

  if (moment === "streak") {
    return {
      headline: who ? `${who} hit a first-try streak` : "First-try streak",
      status: "Streak",
    }
  }

  // Distinct approvals and questions take precedence over generic stage names.
  if (value.decision === "plan" || state === "Plan approval requested") {
    return {
      headline: n !== undefined ? `Approve plan for #${n}` : "Approve quest plan",
      status: "Plan",
    }
  }
  if (value.decision === "release" || state === "Release approval requested") {
    return {
      headline: n !== undefined ? `Approve release for #${n}` : "Approve release",
      status: "Release",
    }
  }
  if (state === "Question requested") {
    return {
      headline: n !== undefined ? `Question on #${n}` : "Question requested",
      status: "Question",
    }
  }
  if (state === "Permission needed") {
    return {
      headline: n !== undefined ? `Permission needed for #${n}` : "Permission needed",
      status: "Permission",
    }
  }

  // Repairs and Angel findings.
  if (moment === "back" || (moment === "wound" && state === "Working")) {
    return {
      headline: who ? `${who} is fixing ${obj}` : `Fixing ${obj}`,
      status: "Repairs",
    }
  }
  if (moment === "wound") {
    return {
      headline: n !== undefined ? `Problem found on #${n}` : "Problem found",
      status: "Repairs",
    }
  }
  if (moment === "healed") {
    return {
      headline: n !== undefined ? `Fixed problem on #${n}` : "Problem fixed",
      status: "Fixed",
    }
  }

  // Outcome distinctions: report vs confirmed live vs delivered.
  if (moment === "delivered" || moment === "live" || state === "Delivered") {
    if (value.report) {
      return {
        headline: n !== undefined ? `#${n} report ready` : "Report ready",
        status: "Report",
      }
    }
    if (value.confirmedLive || moment === "live") {
      return {
        headline: n !== undefined ? `#${n} went live` : "Quest went live",
        status: "Live",
      }
    }
    return {
      headline: n !== undefined ? `#${n} delivered` : "Quest delivered",
      status: "Delivered",
    }
  }

  // Specific lifecycle and blocked states.
  switch (state) {
    case "Queued":
      return {
        headline: n !== undefined ? `Quest #${n} posted` : "Quest posted",
        status: "Posted",
      }
    case "Planning":
      return {
        headline: who ? `${who} is planning ${obj}` : `Planning ${obj}`,
        status: "Planning",
      }
    case "Working":
      return {
        headline: who ? `${who} is building ${obj}` : `Working on ${obj}`,
        status: "Working",
      }
    case "Angel review":
      return {
        headline: n !== undefined ? `Angel is reviewing #${n}` : "Angel is reviewing",
        status: "Angel",
      }
    case "Finishing":
      return {
        headline: n !== undefined ? `Finishing #${n}` : "Finishing quest",
        status: "Finishing",
      }
    case "Going live":
      return {
        headline: n !== undefined ? `#${n} is going live` : "Going live",
        status: "Going live",
      }
    case "Passed":
      return {
        headline: n !== undefined ? `Angel passed #${n}` : "Angel passed quest",
        status: "Passed",
      }
    case "Broken":
      return {
        headline: n !== undefined ? `#${n} hit a failure` : "Quest hit a failure",
        status: "Failed",
      }
    case "Stuck":
      return {
        headline: n !== undefined ? `#${n} is stuck` : "Quest is stuck",
        status: "Stuck",
      }
    case "Paused":
      return {
        headline: n !== undefined ? `#${n} is paused` : "Quest is paused",
        status: "Paused",
      }
    case "Stopped":
      return {
        headline: n !== undefined ? `#${n} stopped` : "Quest stopped",
        status: "Stopped",
      }
    case "Waiting":
      return {
        headline: n !== undefined ? `#${n} is waiting` : "Quest is waiting",
        status: "Waiting",
      }
    case "Looking":
      return {
        headline: n !== undefined ? `Looking into #${n}` : "Looking into problem",
        status: "Looking",
      }
    case "Joined":
      return {
        headline: n !== undefined ? `#${n} joined` : "Quest joined",
        status: "Joined",
      }
    case "Taken back":
      return {
        headline: n !== undefined ? `#${n} taken back` : "Changes taken back",
        status: "Taken back",
      }
    case "Done":
      return {
        headline: moment === "task"
          ? (n !== undefined ? `All parts done on #${n}` : "All parts done")
          : (n !== undefined ? `Part done on #${n}` : "Part done"),
        status: "Done",
      }
  }

  // Fallback by moment when state label is absent or custom.
  switch (moment) {
    case "posted":
      return {
        headline: n !== undefined ? `Quest #${n} posted` : "Quest posted",
        status: "Posted",
      }
    case "taken":
      return {
        headline: who ? `${who} took ${obj}` : `Working on ${obj}`,
        status: "Working",
      }
    case "judge":
      return {
        headline: n !== undefined ? `Angel is reviewing #${n}` : "Angel is reviewing",
        status: "Angel",
      }
    case "asks":
      return {
        headline: n !== undefined ? `Review #${n}` : "Review quest",
        status: "Review",
      }
    case "passed":
      return {
        headline: n !== undefined ? `Angel passed #${n}` : "Angel passed quest",
        status: "Passed",
      }
    case "stuck":
      return {
        headline: n !== undefined ? `#${n} is stuck` : "Quest is stuck",
        status: "Stuck",
      }
    case "task":
      return {
        headline: n !== undefined ? `All parts done on #${n}` : "All parts done",
        status: "Done",
      }
    case "vein":
      return {
        headline: n !== undefined ? `Part done on #${n}` : "Part done",
        status: "Done",
      }
    default:
      return {
        headline: state ? `${state}${n !== undefined ? ` · ${tag}` : ""}` : `${tag} updated`,
        status: state || "Update",
      }
  }
}
