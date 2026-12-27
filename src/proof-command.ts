/** Never run a prefix of a shell command. The last clause can be the check itself. */
export const PROOF_COMMAND_MAX = 8_192
export const proofCommandLimit = `proof commands may use at most ${PROOF_COMMAND_MAX} characters. Shorten the command or move the check into a script.`
export const tooLongCommand = (value: unknown) => typeof value === "string" && value.trim().length > PROOF_COMMAND_MAX

/** Let the worker correct the answer before accepting even one of its edits. */
export function oversizedProofAnswer(proof: unknown, commands: unknown): boolean {
  return (Array.isArray(proof) && proof.some(p => tooLongCommand(p?.run)))
    || (Array.isArray(commands) && commands.some(c => tooLongCommand(c?.was) || tooLongCommand(c?.use)))
}
