export class TranscriptUnavailable extends Error {
  constructor(reason?: string) {
    super(reason ?? "Transcript only is on. The transcript could not be delivered. Check the speech proxy and retry. The recording is still saved.")
  }
}

export class AudioUnavailable extends TranscriptUnavailable {
  constructor(why: string) {
    super()
    this.name = "AudioUnavailable"
    this.message = `${why} Your message and recording are saved. Retry or change the model or Voice delivery in Models.`
  }
}

export class SourceUnavailable extends TranscriptUnavailable {
  constructor(why: string) {
    super()
    this.name = "SourceUnavailable"
    this.message = `${why} Your message is saved. Retry or resend with smaller, readable files.`
  }
}
