// Voice capture (1. Model Audio -> 2. Browser STT -> 3. HomeLab STT proxy) and session indicators.
// Imports composer helpers from the leaf noe-composer.js module (zero circular import with noe-ui.js).
import { bindComposer, unbindComposer, clearDraft } from "./noe-composer.js";
export { bindComposer, unbindComposer, clearDraft };

// Tier numbers match VoiceInputTier.
const native = 1, browser = 2, proxy = 3;
const formats = ["audio/webm;codecs=opus", "audio/ogg;codecs=opus", "audio/mp4"];
const extensions = { "audio/webm": "webm", "audio/ogg": "ogg", "audio/mp4": "m4a", "audio/wav": "wav", "audio/mpeg": "mp3" };
const speechApi = () => globalThis.SpeechRecognition || globalThis.webkitSpeechRecognition;
let current;
let voiceSession = null;
const indicatorBuffer = new Uint8Array(1024);

export function getBrowserCapabilities() {
    const recorder = globalThis.MediaRecorder;
    const preferredMimeType = formats.find(type => recorder?.isTypeSupported?.(type)) || "";
    return {
        mediaRecorder: !!(recorder && globalThis.navigator?.mediaDevices?.getUserMedia),
        speechRecognition: !!speechApi(),
        secureContext: !!globalThis.isSecureContext,
        preferredMimeType
    };
}

function notify(s, method, value) {
    if (current === s && !s.cancelled) s.ref?.invokeMethodAsync(method, value).catch(() => {});
}

function meter(s) {
    const Context = globalThis.AudioContext || globalThis.webkitAudioContext;
    if (!Context) return;
    try {
        s.context = new Context();
        const analyser = s.context.createAnalyser();
        s.context.createMediaStreamSource(s.stream).connect(analyser);
        const samples = new Float32Array(analyser.fftSize);
        s.context.resume().catch(() => {});
        s.timer = setInterval(() => {
            analyser.getFloatTimeDomainData(samples);
            let power = 0;
            for (const sample of samples) power += sample * sample;
            const level = Math.min(1, Math.sqrt(power / samples.length));
            if (s.options.onLevel) s.options.onLevel(level);
            else notify(s, "OnVoiceLevel", level);
        }, 50);
    } catch { /* Metering is optional. Keep recording if Web Audio is blocked. */ }
}

function recognize(s) {
    const Recognition = speechApi();
    if (!Recognition) return;
    try {
        const recognition = s.recognition = new Recognition();
        recognition.continuous = true;
        recognition.interimResults = true;
        if (s.language) recognition.lang = s.language;
        s.ended = new Promise(resolve => {
            recognition.onresult = event => {
                const results = Array.from(event.results);
                s.text = results.filter(r => r.isFinal).map(r => r[0].transcript).join(" ").trim();
                notify(s, "OnBrowserSttInterim", results.map(r => r[0].transcript).join(" ").trim());
            };
            recognition.onerror = () => { s.failed = true; resolve(); };
            // An early end can leave part of the clip untranscribed.
            recognition.onend = () => { if (!s.stopping) s.failed = true; resolve(); };
        });
        recognition.start();
    } catch { s.failed = true; }
}

function release(s) {
    clearInterval(s.timer);
    for (const track of s.stream?.getTracks() || []) track.stop();
    s.stream = null;
    s.context?.close().catch(() => {});
    s.context = null;
}

function abortSpeech(s) {
    try { s.recognition?.abort(); } catch { /* Already ended. */ }
    s.recognition = null;
}

// Supports both a single options object and the original (dotNetRef, options) signature.
export async function startRecording(refOrOptions, options) {
    if (current) throw new Error("recording_in_progress");
    const capabilities = getBrowserCapabilities();
    if (!capabilities.mediaRecorder) throw new Error("recording_unavailable");
    const ref = refOrOptions?.invokeMethodAsync ? refOrOptions : null;
    options ??= ref ? {} : refOrOptions ?? {};
    const maxBytes = options.maxBytes ?? options.maxAudioBytes ?? 25 * 1024 * 1024;
    const s = current = { ref, options, maxBytes, chunks: [], size: 0, controller: new AbortController() };
    const tier = options.tier ?? options.recommendedTier;
    s.native = options.modelSupportsAudio || [native, "ModelAudio", "modelAudio"].includes(tier);
    s.language = options.languageHint || options.language;
    try {
        s.stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        if (s.cancelled) { release(s); return false; }
        const mimeType = capabilities.preferredMimeType;
        const recorder = s.recorder = new MediaRecorder(s.stream, mimeType ? { mimeType } : {});
        s.stopped = new Promise(resolve => {
            const ended = () => {
                release(s);
                resolve();
                // Only spontaneous stops (including size limits and errors) need a callback.
                if (current === s && !s.stopping && options.onEnd) {
                    stopRecording().then(result => {
                        if (!s.cancelled) options.onEnd(result);
                    });
                }
            };
            recorder.ondataavailable = event => {
                if (!event.data.size || s.cancelled) return;
                s.size += event.data.size;
                if (s.size > maxBytes) {
                    s.error = "audio_too_large";
                    if (recorder.state !== "inactive") recorder.stop();
                    release(s);
                    abortSpeech(s);
                } else s.chunks.push(event.data);
            };
            recorder.onerror = () => { s.error = "recording_failed"; abortSpeech(s); ended(); };
            recorder.onstop = ended;
        });
        s.started = performance.now();
        recorder.start(1000);
        meter(s);
        if (!s.native && (options.useBrowserStt ?? ![proxy, "HomeLabSttProxy", "homeLabSttProxy"].includes(tier)))
            recognize(s);
        return true;
    } catch (error) {
        if (current === s) cancelRecording();
        throw error;
    }
}

// Decode only short proxy clips. Keep the original container if the browser cannot decode it.
async function smallWav(blob, limit) {
    const rate = 16000;
    if (!globalThis.OfflineAudioContext || blob.size > limit) return blob;
    try {
        const context = new OfflineAudioContext(1, 1, rate);
        const decoded = await context.decodeAudioData(await blob.arrayBuffer());
        const length = 44 + decoded.length * 2;
        if (length > limit || decoded.sampleRate !== rate || !decoded.length) return blob;
        const samples = decoded.getChannelData(0);
        const view = new DataView(new ArrayBuffer(length));
        const u32 = (at, n) => view.setUint32(at, n, true);
        const u16 = (at, n) => view.setUint16(at, n, true);
        const tag = (at, text) => [...text].forEach((c, i) => view.setUint8(at + i, c.charCodeAt(0)));
        tag(0, "RIFF"); u32(4, length - 8); tag(8, "WAVEfmt "); u32(16, 16);
        u16(20, 1); u16(22, 1); u32(24, rate); u32(28, rate * 2); u16(32, 2); u16(34, 16);
        tag(36, "data"); u32(40, length - 44);
        for (let i = 0; i < samples.length; i++)
            view.setInt16(44 + 2 * i, Math.max(-32768, Math.min(32767, Math.round(samples[i] * 32768))), true);
        return new Blob([view.buffer], { type: "audio/wav" });
    } catch { return blob; }
}

export function stopRecording() {
    const s = current;
    if (!s?.recorder) return Promise.resolve({ tier: 0, snippet: null, text: null, error: "not_recording" });
    return s.completion ??= finishRecording(s);
}

async function finishRecording(s) {
    const result = { tier: 0, snippet: null, text: null, error: null };
    s.stopping = true;
    const durationMs = performance.now() - s.started;
    result.durationSeconds = durationMs / 1000;
    try {
        if (s.recorder.state !== "inactive") s.recorder.stop();
        try { s.recognition?.stop(); } catch { s.failed = true; }
        release(s);
        await s.stopped;
        if (s.ended && !s.failed && !s.error) {
            let timeout;
            await Promise.race([s.ended, new Promise(resolve => {
                timeout = setTimeout(() => { s.failed = true; resolve(); }, 1500);
            })]);
            clearTimeout(timeout);
        }
        abortSpeech(s);
        if (s.cancelled) return { ...result, error: "cancelled" };
        if (s.error) return { ...result, error: s.error };
        if (!s.failed && s.text) return { ...result, tier: browser, text: s.text };
        if (!s.chunks.length) return { ...result, error: "empty_recording" };
        result.tier = s.native ? native : proxy;
        if (!s.native && s.options.homeLabProxyConfigured === false) return { ...result, error: "proxy_unconfigured" };
        const type = (s.recorder.mimeType || s.chunks[0].type).split(";")[0].toLowerCase();
        let blob = new Blob(s.chunks, { type });
        if (!s.native && durationMs <= 24575 && s.options.preferWav !== false)
            blob = await smallWav(blob, Math.min(768 * 1024, s.maxBytes));
        if (!extensions[blob.type]) return { ...result, error: "unsupported_format" };
        const body = new FormData();
        body.append("file", blob, "voice." + extensions[blob.type]);
        if (s.options.threadId) body.append("threadId", s.options.threadId);
        if (!s.native && s.language) body.append("language", s.language);
        const response = await fetch(s.native ? "/api/voice/snippets" : "/api/voice/transcribe", {
            method: "POST", headers: { "X-Noe-Csrf": "1" }, body, signal: s.controller.signal
        });
        if (!response.ok) return { ...result, error: "voice_http_" + response.status };
        const data = await response.json();
        if (s.native) {
            result.snippet = data;
            result.durationSeconds = data.durationSeconds ?? result.durationSeconds;
        }
        else result.text = data.text;
        return result;
    } catch {
        return { ...result, error: s.cancelled ? "cancelled" : "voice_request_failed" };
    } finally {
        abortSpeech(s);
        release(s);
        if (current === s) current = null;
    }
}

export function cancelRecording() {
    const s = current;
    if (!s) return;
    current = null;
    s.cancelled = true;
    s.controller.abort();
    abortSpeech(s);
    try { if (s.recorder && s.recorder.state !== "inactive") s.recorder.stop(); }
    finally { release(s); }
}

// ---------------------------------------------------------------------------- composer voice session

function formatElapsedSeconds(total) {
    const m = Math.floor(total / 60);
    const s = String(total % 60).padStart(2, "0");
    return `${m}:${s}`;
}

function startIndicators(session, meterEl, timerEl) {
    const started = performance.now();
    let lastSec = -1;
    const tick = () => {
        if (voiceSession !== session) return;
        if (timerEl) {
            const sec = Math.max(0, Math.floor((performance.now() - started) / 1000));
            if (sec !== lastSec) {
                lastSec = sec;
                timerEl.textContent = formatElapsedSeconds(sec);
            }
        }
        if (meterEl && session.analyser) {
            const size = Math.min(indicatorBuffer.length, session.analyser.fftSize || indicatorBuffer.length);
            const data = size === indicatorBuffer.length ? indicatorBuffer : indicatorBuffer.subarray(0, size);
            session.analyser.getByteTimeDomainData(data);
            let sum = 0;
            for (let i = 0; i < data.length; i++) {
                const v = (data[i] - 128) / 128;
                sum += v * v;
            }
            const rms = Math.sqrt(sum / data.length);
            session.level = Math.max(rms, session.level * 0.85);
            const pct = Math.min(100, Math.round(session.level * 260));
            meterEl.style.setProperty("--noe-level", `${pct}%`);
            meterEl.setAttribute("aria-valuenow", String(pct));
        } else if (meterEl && typeof session.level === "number") {
            meterEl.style.setProperty("--noe-level", `${Math.min(100, Math.round(session.level * 100))}%`);
        }
        session.raf = requestAnimationFrame(tick);
    };
    session.raf = requestAnimationFrame(tick);
    session.started = started;
}

function stopIndicators(session) {
    if (session.raf) cancelAnimationFrame(session.raf);
    session.meter?.style.removeProperty("--noe-level");
    if (session.timer) session.timer.textContent = "";
}

function normalizeResult(raw, tier, session) {
    if (!raw) return { kind: "none", tier, error: "No audio was captured." };
    if (raw.error) return { kind: "none", tier, error: String(raw.error) };
    const text = raw.text ?? raw.transcript ?? null;
    const snippet = raw.snippet ?? null;
    let playbackUrl = raw.playbackUrl ?? snippet?.playbackUrl ?? null;
    if (!playbackUrl && raw.blob instanceof Blob) playbackUrl = URL.createObjectURL(raw.blob);
    const kind = raw.kind ?? (tier === 1 && playbackUrl ? "audio" : text ? "text" : "none");
    return {
        kind,
        tier: Number(raw.tier ?? tier),
        text,
        playbackUrl,
        snippetId: raw.snippetId ?? snippet?.snippetId ?? null,
        mediaType: raw.mediaType ?? snippet?.mediaType ?? raw.blob?.type ?? null,
        sizeBytes: Number(raw.sizeBytes ?? snippet?.sizeBytes ?? raw.blob?.size ?? 0),
        durationSeconds: raw.durationSeconds ?? snippet?.durationSeconds ?? (session ? (performance.now() - session.started) / 1000 : null),
        error: null,
    };
}

export async function voiceProbe() {
    const caps = getBrowserCapabilities();
    return {
        speechRecognition: Boolean(caps.speechRecognition),
        mediaRecorder: Boolean(caps.mediaRecorder),
        secureContext: Boolean(caps.secureContext),
    };
}

export async function voiceStart(dotnetRef, options) {
    if (voiceSession) await voiceCancel();
    const opts = options ?? {};
    const tier = Number(opts.tier ?? 0);
    if (tier < 1 || tier > 3) return false;
    const maxAudioBytes = opts.maxAudioBytes ?? opts.maxBytes;
    const session = {
        tier, dotnetRef, meter: opts.meter, timer: opts.timer, level: 0,
        maxBytes: maxAudioBytes, proxyAvailable: opts.proxyAvailable, threadId: opts.threadId, owner: opts.owner
    };
    voiceSession = session;
    try {
        const started = await startRecording({
            tier,
            threadId: opts.threadId,
            maxAudioBytes,
            proxyAvailable: opts.proxyAvailable,
            homeLabProxyConfigured: opts.proxyAvailable,
            onLevel: (rms) => {
                session.level = Number(rms) || 0;
            },
            onEnd: (raw) => {
                if (voiceSession !== session) return;
                stopIndicators(session);
                voiceSession = null;
                dotnetRef?.invokeMethodAsync("OnVoiceEnded", normalizeResult(raw, tier, session)).catch(() => {});
            },
        });
        if (!started || voiceSession !== session) {
            if (voiceSession === session) voiceSession = null;
            return false;
        }
        startIndicators(session, session.meter, session.timer);
        return true;
    } catch {
        if (voiceSession === session) voiceSession = null;
        return false;
    }
}

export async function voiceStop() {
    const session = voiceSession;
    if (!session) return null;
    voiceSession = null;
    stopIndicators(session);
    try {
        return normalizeResult(await stopRecording(), session.tier, session);
    } catch (error) {
        return { kind: "none", tier: session.tier, error: String(error?.message ?? error ?? "Voice input failed") };
    }
}

export async function voiceCancel(owner) {
    const session = voiceSession;
    if (owner && session?.owner !== owner) return;
    voiceSession = null;
    if (!session) return;
    stopIndicators(session);
    try {
        cancelRecording();
    } catch {
        // Cancellation is best effort.
    }
}

if (typeof window !== "undefined") {
    window.noeVoice = {
        getBrowserCapabilities, startRecording, stopRecording, cancelRecording,
        bindComposer, unbindComposer, clearDraft, voiceProbe, voiceStart, voiceStop, voiceCancel
    };
}
