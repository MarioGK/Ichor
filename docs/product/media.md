# Voice and attachments

[Handbook](README.md) · [Conversations](conversation.md)

## Choose what to send

- **Dictation** puts speech into editable text. The unframed microphone keeps a 44-pixel touch area, including in [Teach models](../../deploy/tests/teach-page.ts). Review names and technical terms before sending. If you edit the draft or add a file after tapping **Send** while [dictation](../../src/web/dictation.tsx) finishes, [review the result and tap Send again](../../deploy/tests/dictation-place.ts). Removing a recording during final text cleanup cancels its pending send. Tap **Send** to post the remaining draft. The owner can adjust recognition in Voice settings.
- **Voice message** keeps the recording with the message. The player uses waveform peaks. The upload uses 16 kHz mono WAV. Check the resulting message as well as the recognized words.
- **Attach** adds up to 10 files to a draft. Each file can be up to 500 MB (524288000 bytes, inclusive). The [folder picker](../../src/web/folder.ts) still builds a ZIP of at most 50 MB. A ZIP you already have counts as a file.
- **[Share to Ichor](#share-to-ichor)** brings text, links and files from another app into a draft.

When [dictation finishes late](../../src/voice.ts), an unread message can receive the words directly. If the God has already read the message, Ichor sends a single follow-up in the same conversation. For more than 20,000 characters, the follow-up [links to the original recording](../../deploy/tests/sound.ts) so the God can read the complete transcript.

### Voice dictionary

With speech enabled, the Ichor owner can open [**Settings → Voice**](../../src/web/settings/voice-page.tsx) to save up to 200 spellings for dictation across their Gods. Enter **Correct spelling** and, if needed, list what dictation gets wrong under **Heard as**, separated by commas. Each spelling can have 20 alternatives. Search either spelling or alternatives, edit the saved entry, or confirm **Remove word**. After a connection problem, check the saved list before retrying. Unfinished text stays in the open tab as you move between settings.

In a private God chat, ask “Add VelaNova to my voice dictionary” or “Remember ‘São Paulo’ for dictation.” Review the exact spelling and confirm on the device that sent the request. The [God can add one new spelling](../../src/admin/voice-vocabulary.ts) per request. Use Voice to edit alternatives or remove a word. Members and workspace Owners without Ichor owner access cannot manage or read this dictionary.

See [word editing checks](../../deploy/tests/voice-word-edits.ts), [private approval and dictation checks](../../deploy/tests/voice-vocabulary.ts), the [God chat journey](../../deploy/god-admin-cases.ts) and [Voice page checks](../../deploy/voice-page.ts).

## Share to Ichor

Where your system offers the [installed app](../../src/web/app.webmanifest) as a share destination, choose Ichor. The [share worker](../../src/web/sw.js) accepts up to 10 files, each up to 500 MB (524288000 bytes, inclusive). Check the names and reasons under **Left out**.

1. Choose a [destination chat](../../src/web/game/gate.tsx) you can access. Ichor keeps the text already there and appends the shared text and link. The [composer](../../src/web/composer.tsx) starts uploading before **Send**. Review the draft and wait for the files to finish. Only **Send** posts the message.
2. The [handoff](../../src/web/share-pending.ts) needs temporary space in browser storage. If interrupted before choosing a chat, reopen Ichor and check for the pending share. If space ran out, check which files made it through. Use **Attach** (the clip) for missing files or free space and share them again. Check the draft first to avoid duplicates.
3. A single maximum-size file uses the entire [500 MB reservation per person](#resume-or-cancel-a-file) while uploading. Let it finish before retrying another large file. The separate 50 MB limits for [photo processing](#pictures-and-video) and [creating a folder ZIP](../../src/web/folder.ts) still apply.

See the [worker checks](../../deploy/tests/share-publish.ts), [reload checks](../../deploy/share-reload.ts) and [browser checks](../../deploy/tests/share-files.ts) for file sizes, local storage failures and confirmation.

## Resume or cancel a file

You need workspace access. Only the owner can attach to a private plan. Only the uploader can resume a transfer, and Ichor checks access again. [Download access](../../src/shared.ts) follows the file’s visibility in Ichor. If file storage is slow or temporarily failing, opening a file returns a retryable unavailable response with `Retry-After` instead of a missing-file 404; the next request tries again. A 404 means the file metadata or stored bytes are missing. [Media reads](../../src/media-read.ts) and [outage checks](../../deploy/tests/media-outage.ts) cover the bounded path.

The [server](../../src/parts.ts) allows up to 16 unfinished uploads per person across workspaces, with a combined limit of 500 MB (524288000 bytes, inclusive). Each reserves its full size from the start. One maximum-size file uses the entire allowance. Files up to 2 MiB go in one request.

- Keep the draft open and reconnect. The [uploader](../../src/web/upload.ts) checks the confirmed offset and resumes in 2 MiB parts. If the final reply went missing, wait for confirmation before adding another copy.
- To free space, cancel the pending file beside its progress indicator or let it finish. If the server never receives the cancellation, the reservation expires after 24 hours of inactivity. After expiry, attach the file again. Completed files stay available independently of this timer.
- A stored file can be too large for the model to read. Check the [processing limits](models.md#what-the-model-can-read) and send a smaller extract if needed. Treat file contents as untrusted input.

See [limits](../../src/limits.ts), [storage](../../src/media.ts), [resume and cancellation checks](../../deploy/tests/upload.ts) and [folder checks](../../deploy/tests/folder-attach.ts).

## How the recording reaches the model

Check the delivery line beside the recording. The receiving model’s route follows the workspace’s **Settings → Models → Voice delivery** choice (search **Voice delivery**; members with workspace access can change it and each workspace keeps its own choices). There are three choices:

- **Automatic**, the default, sends audio only when that model has a recent successful hearing test on that server and the attachment fits the transport limits; otherwise the recipient gets the available transcript.
- **Transcript only** never sends recording bytes to that model, even when hearing is confirmed: it uses a completed transcript or the owner’s speech-to-text proxy, keeps the original recording in Ichor for playback and keeps typed text.
- **Audio without transcription** preserves the accompanying typed text and sends the original recording directly only when fresh hearing evidence for the actual model and server and all transport format, byte, count and aggregate limits allow it. Ichor skips speech-to-text through capture, upload, resumable upload, browser-split large audio, background transcription, retry and fallback. It never silently transcribes and never sends an incomplete message.

Generated transcripts stay separate from typed text: cached transcript words are never used as typed text or as an audio-mode transcript. Explicit **Dictation** still writes editable text into the composer regardless of the route’s choice; **Audio without transcription** never converts dictation or audio into a transcript on its own.

Of the 10 files per message, at most 8 sound attachments can go to the model. Direct audio allows at most 50 MB per file before route limits apply. Route limits are: antigravity accepts AAC, FLAC, MP3, MP4/M4A, OGG, WAV and WebM up to 20 MB each and 30 MB total per message; codex accepts `.aac`, `.flac`, `.mp3`, `.mp4`, `.m4a`, `.ogg`, `.wav` and `.webm` with an audio type up to 50 MB total; other ACP routes accept only WAV and M4A up to 10 MB total. Empty files are not sent. Hearing evidence must be fresh for the actual model and server: evidence older than 30 days, from another model or server, from a different T3 version or still unknown is stale and does not allow direct audio.

The choice belongs to the model route that actually receives the message, including the provider and a rented or proxied server’s mapped model; thinking levels share one choice and reset clears only that route, leaving presets, role selections, hearing checks and the fixed Angel unchanged. It applies to quest audio, voice messages, attached audio, God starts and continuations, quest steering, answers, retries, recovery and model changes. After a model change Ichor reevaluates the actual recipient without discarding the recording or duplicating delivery. A completed transcript is reused without another proxy request. After a lost response, Ichor checks whether the turn arrived before retrying.

When **Audio without transcription** cannot send the recording directly, the delivery line explains why and the message and original recording stay in Ichor for playback and download. Nothing is transcribed silently and no incomplete message is sent. Recover like this:

1. **Unsupported or unverified recipient:** choose a supported route/model with fresh hearing evidence, or deliberately switch that route to **Transcript only** (or **Reset to Automatic**). Only the owner can request a fresh hearing check with **Try again** under **Hears sound** in the model’s **Details**; wait for it to succeed for the receiving server.
2. **Rejected or failed transfer, wrong format or too large:** read the reason, fix the cause by choosing a route whose limits accept the recording or switching the route’s preference, then press **Try again** on the failed message (or **Try again** where the quest stopped). Reduce files or size to fit the limits when needed.
3. **Uncertain delivery:** if Ichor reports **Sound delivery is unknown. Check the T3 thread before trying again.**, open the linked T3 thread and confirm whether the turn arrived before pressing **Try again**. If it arrived, do not resend; if it did not, retry or change the model or preference deliberately.
4. **Transcript unavailable:** in **Transcript only** or **Automatic**, if transcription is unavailable, Ichor reports it, sends no recording and preserves the message and original recording so you can check the speech proxy and try again.

See [voice delivery](../../src/voice-delivery.ts), [routing](../../src/engine/threads.ts), [files](../../src/files.ts), [sound limits](../../src/sound.ts), [hearing evidence](../../src/hearing.ts), [attachment transport](../../src/t3.ts), [capture and upload](../../src/web/attach.ts), [voice message UI](../../src/web/voice-message.tsx), [preference tests](../../deploy/tests/voice-delivery-settings.ts), [control tests](../../deploy/tests/voice-delivery-controls.ts), [routing tests](../../deploy/tests/voice-delivery-routing.ts), [voice message tests](../../deploy/tests/voice-message.ts), [large audio tests](../../deploy/tests/large-audio-hearing.ts), [sound tests](../../deploy/tests/sound.ts), [continuation tests](../../deploy/tests/voice-send-parity.ts) and [hearing tests](../../deploy/tests/model-hearing.ts).

## Pictures and video

**Photos over 50 MB (50 MiB) may retain location metadata.** The [uploader](../../src/web/attach.ts) skips resizing, HEIC conversion and location checks above this size. If the location is private, remove it from a copy before you attach the photo. Upload starts before you press **Send**.

For supported photos up to 50 MB, the browser [prepares the image](../../src/web/photo.ts) upright, removes supported location tags and handles HEIC on demand. [Screenshots retain detail](../../deploy/tests/photo.ts). **Mark** on an attachment, sent image or proof image creates a separate annotated copy. The original remains available. Within processing limits, video supplies ordered frames at scene changes and spoken words for the agents.

Watch upload progress before sending. Cancel an unwanted [upload](../../src/web/upload.ts) or let it resume after a connection loss. You can still [cancel while waiting for confirmation](../../deploy/tests/upload.ts), even after the server starts replying. After a share or retry, check the target workspace and draft before repeating the action.

See [files](../../src/files.ts), [media](../../src/media.ts) and [voice](../../src/voice.ts). The [share test](../../deploy/tests/share-consume.ts), [file chat test](../../deploy/tests/files-chat.ts) and [recording test](../../deploy/tests/voice-message.ts) cover the paths separately. On a device, share into an existing draft, mark a photo and confirm only the intended copy is sent.
