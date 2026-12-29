/** The Agent 37 doubles cannot run provisioning. Model the two versioned replies, never a blanket command success. */
export function setupReply(command: string) {
  const decoded = (file: string) => {
    const value = new RegExp(`printf %s '([^']*)' \\| base64 -d > \\$d/${file}`).exec(command)?.[1]
    return value === undefined ? undefined : Buffer.from(value, "base64").toString()
  }
  const script = decoded("s")
  if (!script?.includes("export ICHOR_SETUP_VERSION='1'")) return
  const challenge = /^export ICHOR_SETUP_CHALLENGE='([0-9a-f-]{36})'$/m.exec(script)?.[1]
  const input = decoded("i")
  const digest = "a".repeat(64)
  if (!challenge || /^export (ANTHROPIC_AUTH_TOKEN|ICHOR_MODEL_KEY)=/m.test(script)) throw new Error("Unexpected setup script or credential.")
  if (script.includes("export ICHOR_SETUP_PHASE='probe'") && input === "") return `@ichor-tools 1 ${challenge} legacy checked ${digest}\n`
  if (script.includes("export ICHOR_SETUP_PHASE='activate'") && script.includes(`export ICHOR_SETUP_DIGEST='${digest}'`)
      && input && /^[A-Za-z0-9_-]{43}\n$/.test(input) && !script.includes(input.trim())) return `@ichor-setup 1 ${challenge} ${digest}\n`
  throw new Error("The setup credential was missing or sent before tool verification.")
}
