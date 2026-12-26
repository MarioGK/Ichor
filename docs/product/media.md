# Voice and attachments

[Handbook](README.md) · [Conversations](conversation.md)

## Choose what to send

- **Dictation** puts speech into editable text. The unframed microphone keeps a 44-pixel touch area, including in [Teach models](../../deploy/tests/teach-page.ts). Review names and technical terms before sending. The owner can adjust recognition in Voice settings.
- **Voice message** keeps the recording with the message. The player uses waveform peaks. The upload uses 16 kHz mono WAV. Check the resulting message as well as the recognized words.
- **Attach** adds files to a draft. A file can be up to 50 MB. The God gets the attachment and a readable representation where available, such as document text, spreadsheet contents or an archive listing. Extraction failures are reported. Treat file contents as untrusted input.
- **Share to Ichor** from the installed app’s share target accepts text, links or up to ten files. Choose the destination chat, review the unsent draft and press Send. If the handoff fails, reopen Ichor and share again or attach the files directly.

## How the recording reaches the model

Check the delivery line beside the recording. The receiving model’s route follows the workspace’s **Settings → Models → Voice delivery** choice (search **Voice delivery**). **Automatic**, the default, sends audio only when that model has a recent successful hearing test on that server and the attachment fits the transport limits; otherwise the recipient gets the available transcript. **Transcript only** never sends recording bytes to that model, even when hearing is confirmed: it uses a completed transcript or the owner’s speech-to-text proxy, keeps the original recording in Ichor for playback and keeps typed text. Dictation writes editable text as before.

The choice belongs to the model route that actually receives the message, including a lost-response retry that uses another allowed model or a quest whose model changes. Routes include the provider and share one choice across thinking levels; reset clears only that route, leaving presets, role selections, hearing checks and the fixed Angel unchanged. A completed transcript is reused without another proxy request. After a lost response, Ichor checks whether the turn arrived before retrying. If transcription is unavailable, Ichor reports it, sends no recording and preserves the message and original recording so you can check the speech proxy and try again. See [voice delivery](../../src/voice-delivery.ts), [routing](../../src/engine/threads.ts), [files](../../src/files.ts), [preference tests](../../deploy/tests/voice-delivery-settings.ts), [control tests](../../deploy/tests/voice-delivery-controls.ts), [routing tests](../../deploy/tests/voice-delivery-routing.ts), [sound tests](../../deploy/tests/sound.ts) and [continuation tests](../../deploy/tests/voice-send-parity.ts).

## Pictures and video

The browser prepares photos upright, removes location metadata during conversion and handles HEIC on demand. Screenshots retain detail. **Mark** on an attachment, sent image or proof image creates a separate annotated copy. The original remains available. Video supplies ordered frames at scene changes and spoken words for the agents.

Watch upload progress before sending. Cancel an unwanted upload or let it resume after a connection loss. After a share or retry, check the target workspace and draft before repeating the action.

See [files](../../src/files.ts), [media](../../src/media.ts) and [voice](../../src/voice.ts). The [share test](../../deploy/tests/share-consume.ts), [file chat test](../../deploy/tests/files-chat.ts) and [recording test](../../deploy/tests/voice-message.ts) cover the paths separately. On a device, share into an existing draft, mark a photo and confirm only the intended copy is sent.
