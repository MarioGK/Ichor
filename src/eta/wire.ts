/** Compact JSON wire codec for EtaModel so trimmed clients match server ETA calculations exactly. */
import type { EtaModel } from "./types.ts"

const FLOAT_FIELDS = [
  "taskDurs",
  "repairDurs",
  "judgeRoundDurs",
  "shortCheckDurs",
  "fromJudgeDurs",
  "fromJudgeAnyDurs",
  "fromRepairDurs",
  "fromRepairFaultDurs",
  "fromRepairJoinDurs",
  "planDurs",
  "postPlanDurs",
  "totalWorkDurs",
  "checkDurs",
  "liveDurs",
] as const

export type WireEtaModel = Omit<EtaModel, (typeof FLOAT_FIELDS)[number] | "roleTables"> & {
  [K in (typeof FLOAT_FIELDS)[number]]: number[]
} & {
  roleTables: Record<string, number[]>
}

export function serializeEtaModel(model: EtaModel): WireEtaModel {
  const out: Record<string, unknown> = { ...model }
  for (const k of FLOAT_FIELDS) out[k] = Array.from(model[k])
  const roleTables: Record<string, number[]> = {}
  for (const [role, arr] of Object.entries(model.roleTables)) roleTables[role] = Array.from(arr)
  out.roleTables = roleTables
  return out as WireEtaModel
}

export function deserializeEtaModel(wire: WireEtaModel): EtaModel {
  const out: Record<string, unknown> = { ...wire }
  for (const k of FLOAT_FIELDS) out[k] = Float64Array.from(wire[k])
  const roleTables: Record<string, Float64Array> = {}
  for (const [role, arr] of Object.entries(wire.roleTables)) roleTables[role] = Float64Array.from(arr)
  out.roleTables = roleTables
  return out as EtaModel
}
