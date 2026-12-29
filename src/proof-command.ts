export const PROOF_COMMAND_MAX = 8_192
export const proofCommandLimit = `proof commands may use at most ${PROOF_COMMAND_MAX} characters. Shorten the command or move the check into a script.`
export const tooLongCommand = (value: unknown) => typeof value === "string" && value.trim().length > PROOF_COMMAND_MAX

export function oversizedProofAnswer(proof: unknown, commands: unknown): boolean {
  return (Array.isArray(proof) && proof.some(p => tooLongCommand(p?.run)))
    || (Array.isArray(commands) && commands.some(c => tooLongCommand(c?.was) || tooLongCommand(c?.use)))
}
