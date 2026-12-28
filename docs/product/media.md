# Voice and attachments

[Handbook](README.md) · [Conversations](conversation.md)

## Choose what to send

- **Dictation** puts speech into editable text. The unframed microphone keeps a 44-pixel touch area, including in [Teach models](../../deploy/tests/teach-page.ts). Review names and technical terms before sending. If you edit the draft or add a file after tapping **Send** while [dictation](../../src/web/dictation.tsx) finishes, [review the result and tap Send again](../../deploy/tests/dictation-place.ts). Removing a recording during final text cleanup cancels its pending send. Tap **Send** to post the remaining draft. The owner can adjust recognition in Voice settings.
- **Voice message** keeps the recording with the message. The player uses waveform peaks. The upload uses 16 kHz mono WAV. Check the resulting message as well as the recognized words.
- **Attach** adds files to a draft. A file can be up to 50 MB. If the phone stalls while reading a file, [cancel the upload](../../src/web/upload.ts) so [the next file can proceed](../../deploy/tests/upload.ts). The God gets the attachment and a readable representation where available, such as document text, spreadsheet contents or an archive listing. Extraction failures are reported. Treat file contents as untrusted input.
- **Share to Ichor** from the installed app’s share target accepts text, links or up to ten files. Choose the destination chat, review the unsent draft and press Send. If the handoff fails, reopen Ichor and share again or attach the files directly.

## How the recording reaches the model

Check the delivery line beside the recording. The receiving model’s route follows the workspace’s **Settings → Models → Voice delivery** choice (search **Voice delivery**; members with workspace access can change it and each workspace keeps its own choices). There are three choices:

- **Automatic**, the default, sends audio only when that model has a recent successful hearing test on that server and the attachment fits the transport limits; otherwise the recipient gets the available transcript.
- **Transcript only** never sends recording bytes to that model, even when hearing is confirmed: it uses a completed transcript or the owner’s speech-to-text proxy, keeps the original recording in Ichor for playback and keeps typed text.
- **Audio without transcription** preserves the accompanying typed text and sends the original recording directly only when fresh hearing evidence for the actual model and server and all transport format, byte, count and aggregate limits allow it. Ichor skips speech-to-text through capture, upload, resumable upload, browser-split large audio, background transcription, retry and fallback. It never silently transcribes and never sends an incomplete message.

Generated transcripts stay separate from typed text: cached transcript words are never used as typed text or as an audio-mode transcript. Explicit **Dictation** still writes editable text into the composer regardless of the route’s choice; **Audio without transcription** never converts dictation or audio into a transcript on its own.

Direct audio limits are 10 files per message, each at most 50 MB, and at most 8 sound attachments in one message. Route limits are: antigravity accepts AAC, FLAC, MP3, MP4/M4A, OGG, WAV and WebM up to 20 MB each and 30 MB total per message; codex accepts `.aac`, `.flac`, `.mp3`, `.mp4`, `.m4a`, `.ogg`, `.wav` and `.webm` with an audio type up to 50 MB total; other ACP routes accept only WAV and M4A up to 10 MB total. Empty files are not sent. Hearing evidence must be fresh for the actual model and server: evidence older than 30 days, from another model or server, from a different T3 version or still unknown is stale and does not allow direct audio.

The choice belongs to the model route that actually receives the message, including the provider and a rented or proxied server’s mapped model; thinking levels share one choice and reset clears only that route, leaving presets, role selections, hearing checks and the fixed Angel unchanged. It applies to quest audio, voice messages, attached audio, God starts and continuations, quest steering, answers, retries, recovery and model changes. After a model change Ichor reevaluates the actual recipient without discarding the recording or duplicating delivery. A completed transcript is reused without another proxy request. After a lost response, Ichor checks whether the turn arrived before retrying.

When **Audio without transcription** cannot send the recording directly, the delivery line explains why and the message and original recording stay in Ichor for playback and download. Nothing is transcribed silently and no incomplete message is sent. Recover like this:

1. **Unsupported or unverified recipient:** choose a supported route/model with fresh hearing evidence, or deliberately switch that route to **Transcript only** (or **Reset to Automatic**). Only the owner can request a fresh hearing check with **Try again** under **Hears sound** in the model’s **Details**; wait for it to succeed for the receiving server.
2. **Rejected or failed transfer, wrong format or too large:** read the reason, fix the cause by choosing a route whose limits accept the recording or switching the route’s preference, then press **Try again** on the failed message (or **Try again** where the quest stopped). Reduce files or size to fit the limits when needed.
3. **Uncertain delivery:** if Ichor reports **Sound delivery is unknown. Check the T3 thread before trying again.**, open the linked T3 thread and confirm whether the turn arrived before pressing **Try again**. If it arrived, do not resend; if it did not, retry or change the model or preference deliberately.
4. **Transcript unavailable:** in **Transcript only** or **Automatic**, if transcription is unavailable, Ichor reports it, sends no recording and preserves the message and original recording so you can check the speech proxy and try again.

See [voice delivery](../../src/voice-delivery.ts), [routing](../../src/engine/threads.ts), [files](../../src/files.ts), [sound limits](../../src/sound.ts), [hearing evidence](../../src/hearing.ts), [attachment transport](../../src/t3.ts), [capture and upload](../../src/web/attach.ts), [voice message UI](../../src/web/voice-message.tsx), [preference tests](../../deploy/tests/voice-delivery-settings.ts), [control tests](../../deploy/tests/voice-delivery-controls.ts), [routing tests](../../deploy/tests/voice-delivery-routing.ts), [voice message tests](../../deploy/tests/voice-message.ts), [large audio tests](../../deploy/tests/large-audio-hearing.ts), [sound tests](../../deploy/tests/sound.ts), [continuation tests](../../deploy/tests/voice-send-parity.ts) and [hearing tests](../../deploy/tests/model-hearing.ts).

## Pictures and video

The browser prepares photos upright, removes location metadata during conversion and handles HEIC on demand. Screenshots retain detail. **Mark** on an attachment, sent image or proof image creates a separate annotated copy. The original remains available. Video supplies ordered frames at scene changes and spoken words for the agents.

Watch upload progress before sending. Cancel an unwanted [upload](../../src/web/upload.ts) or let it resume after a connection loss. You can still [cancel while waiting for confirmation](../../deploy/tests/upload.ts), even after the server starts replying. After a share or retry, check the target workspace and draft before repeating the action.

See [files](../../src/files.ts), [media](../../src/media.ts) and [voice](../../src/voice.ts). The [share test](../../deploy/tests/share-consume.ts), [file chat test](../../deploy/tests/files-chat.ts) and [recording test](../../deploy/tests/voice-message.ts) cover the paths separately. On a device, share into an existing draft, mark a photo and confirm only the intended copy is sent.
