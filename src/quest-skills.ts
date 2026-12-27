import planning from "../.claude/skills/ichor-parallel-plan/SKILL.md" with { type: "text" }
import repair from "../.claude/skills/ichor-repair/SKILL.md" with { type: "text" }

function body(skill: string) {
  return skill.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, "").trim()
}

export const parallelPlan = body(planning)
export const repairFailure = body(repair)
