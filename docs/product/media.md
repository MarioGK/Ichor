# Voice and attachments

[Handbook](README.md) · [Conversations](conversation.md)

## Choose what to send

- **Dictation** puts speech into editable text. The unframed microphone keeps a 44-pixel touch area, including in [Teach models](../../deploy/tests/teach-page.ts). Review names and technical terms before sending. The owner can adjust recognition in Voice settings.
- **Voice message** keeps the recording with the message. The player uses waveform peaks. The upload uses 16 kHz mono WAV. Check the resulting message as well as the recognized words.
- **Attach** adds files to a draft. A file can be up to 50 MB. The God gets the attachment and a readable representation where available, such as document text, spreadsheet contents or an archive listing. Extraction failures are reported. Treat file contents as untrusted input.
- **Share to Ichor** from the installed app’s share target accepts text, links or up to ten files. Choose the destination chat, review the unsent draft and press Send. If the handoff fails, reopen Ichor and share again or attach the files directly.

## How the recording reaches the model

Check the delivery line beside the recording. Ichor sends audio only when the receiving model has a recent successful test on that server and the attachment fits the transport limits. Otherwise the recipient gets the available transcript. After a lost response, Ichor checks whether the turn arrived before retrying. Keep the original recording when the transcript is unavailable. See [routing](../../src/engine/threads.ts), [sound tests](../../deploy/tests/sound.ts) and [continuation tests](../../deploy/tests/voice-send-parity.ts).

## Pictures and video

The browser prepares photos upright, removes location metadata during conversion and handles HEIC on demand. Screenshots retain detail. **Mark** on an attachment, sent image or proof image creates a separate annotated copy. The original remains available. Video supplies ordered frames at scene changes and spoken words for the agents.

Watch upload progress before sending. Cancel an unwanted upload or let it resume after a connection loss. After a share or retry, check the target workspace and draft before repeating the action.

See [files](../../src/files.ts), [media](../../src/media.ts) and [voice](../../src/voice.ts). The [share test](../../deploy/tests/share-consume.ts), [file chat test](../../deploy/tests/files-chat.ts) and [recording test](../../deploy/tests/voice-message.ts) cover the paths separately. On a device, share into an existing draft, mark a photo and confirm only the intended copy is sent.
