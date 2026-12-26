/** A failure before dispatch. Retrying is safe once the transcript is available. */
export class TranscriptUnavailable extends Error {
  constructor() {
    super("Transcript only is on. The transcript could not be delivered. Check the speech proxy and retry. The recording is still saved.")
  }
}
