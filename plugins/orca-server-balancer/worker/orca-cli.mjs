// Runs the Orca command line. It is how a plugin reaches paired servers and the usage that Orca collects.
import { execFile } from 'node:child_process'

// On Linux `orca` is often the GNOME screen reader, so only the unambiguous name is tried there.
const NAMES = process.platform === 'linux' ? ['orca-ide'] : ['orca-ide', 'orca']

const env = { ...process.env }
// These would silently send a command to another server than the one it names.
delete env.ORCA_ENVIRONMENT
delete env.ORCA_PAIRING_CODE

export class OrcaError extends Error {
  constructor(code, message) {
    super(message)
    this.code = code
  }
}

function runOnce(name, args, timeout, signal) {
  return new Promise((resolve, reject) => {
    execFile(name, [...args, '--json'], { env, timeout, signal, maxBuffer: 32 * 1024 * 1024 }, (error, stdout) => {
      if (error?.code === 'ENOENT') return reject(new OrcaError('no_cli', 'The orca-ide command was not found.'))
      if (error?.killed) return reject(new OrcaError('timeout', `No answer within ${Math.round(timeout / 1000)} seconds.`))
      let answer
      try {
        answer = JSON.parse(stdout)
      } catch {
        return reject(new OrcaError('bad_answer', error?.message ?? 'Orca gave an answer that could not be read.'))
      }
      if (answer.ok) resolve(answer.result)
      else reject(new OrcaError(answer.error?.code ?? 'failed', answer.error?.message ?? 'Orca refused the command.'))
    })
  })
}

/** Runs one command and returns its result. `server` is a paired server's id; leave it out for this computer. */
export async function orcaCli(args, { server, timeout = 15_000, signal } = {}) {
  const full = server ? [...args, '--environment', server] : args
  for (const [index, name] of NAMES.entries()) {
    try {
      return await runOnce(name, full, timeout, signal)
    } catch (error) {
      if (error.code !== 'no_cli' || index === NAMES.length - 1) throw error
    }
  }
}
