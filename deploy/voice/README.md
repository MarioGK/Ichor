# Ichor Voice Benchmark (`deploy/voice/`)

Synthetic speech-to-text benchmark comparing whole-file upload (`--mode before`, pre-Quest 18) against real-page pause-cut streaming and post-stop repair (`--mode after`, Chromium fake microphone through real `src/main.ts`).

## Running the benchmark

1. Generate the 14 synthetic 16 kHz mono WAV recordings outside the repository:
   ```sh
   bun deploy/voice/make.ts --out /tmp/ichor-voice-set
   ```
2. Run against a local fake proxy (dry run):
   ```sh
   bun deploy/voice/bench.ts --mode after --dir /tmp/ichor-voice-set --fake-proxy --out /tmp/fake-after.json
   ```
3. Run against the real STT proxy (`SPEECH_FILE`, default `~/.config/ichor/speech.json`, max 2 concurrent upstream requests, long 3-minute recordings played beside the short ones):
   ```sh
   bun deploy/voice/bench.ts --mode after --dir /tmp/ichor-voice-set --runs 1 --out deploy/voice/after.json
   ```

## Baseline (`before.json`, real proxy, 2 runs)

| Metric | Before (2 runs combined) |
| --- | ---: |
| Wanted WER | 31.3% (mean 34.6%) |
| Literal WER | 28.4% (mean 26.9%) |
| Names right | 24/134 (17.9%) |
| Fillers left | 12 (6 per run) |
| Words added | 114 (57 per run) |
| Made-up words (silence/noise) | 6 (3 per run: `"Thank you."`, `"so"`) |
| Median first / last word after Stop | 490 ms (max 7,977 ms) |

## Tuning applied in Quest 18 Task 5

- **`src/web/voice/cut.ts`**:
  - `ZERO_FRAME_RMS = 0.0004`: skips Chromium/Safari startup digital zeros during noise-floor calibration so initial zero frames never pin `noiseBand` to `1e-8`.
  - `CONT_REL_FLOOR = 0.14` & `MAX_UNVOICED_CONT = 10` (200 ms): keeps unvoiced consonants alive while guaranteeing clean pause cuts over background steady/babble noise (fixes `mixed-3min` merging PT+EN across 2.2 s babble pauses).
  - `MIN_STRONG_VOICED = 4` (periodicity `>= 0.62`): rejects multi-voice babble noise (`only-noise`) to 0 pieces even after browser AGC/NS.
  - `PAUSE_FRAMES = 25` (0.50 s) & `SHORT_SPEECH_FRAMES = 50` (1.0 s): aligns cuts with sentence boundaries without splitting short filler/comma clauses.
- **`src/web/voice/take.ts`**:
  - `EARLY_DELAY_MS = 3_600` & `EARLY_REPEAT_MS = 8_000`: shows live lighter text on opening clauses (>3.6 s) and long uninterrupted clauses (>8 s) while eliminating ~16 redundant `early=1` requests right before pause cuts on 3-minute dictations (~96 total requests per full 14-recording run vs ~112 before).
  - `recovering429` slow-start: probes with 1 in-flight piece after a 429 until a 200 succeeds.
  - Web Locks (`navigator.locks`) per take prevent two open tabs from stealing or deleting each other's active recording; `useVoice(field, person)` scopes in-memory takes by signed-in person.
- **`src/speech.ts`, `src/words.ts` & `src/secret.ts`**:
  - Added general English/Portuguese phonetic variants of `Ichor` (`icore`, `i-core`, `eye core`, `eyecore`, `aikor`, `ico`, `iquo`) to `BUILT_IN`.
  - Added Portuguese hesitation filler handling for `hum` (in PT or standalone between pauses, keeping English `"hum a song"` intact) and `ãh`/`ãhã` in `src/words.ts`.
  - Tightened `inspectWav` to reject deflated/inflated RIFF sizes, invalid chunk IDs, duplicate `data` chunks, and excessive non-audio trailing payloads.
  - Wrapped vocabulary in `<vocabulary>` tags stripped of XML delimiters and added an input-word recall check in `acceptModelOutput` against vocabulary-smuggled prompt injection.
  - Respected `cooldownUntil` in `acquireSlot` and capped server-side 429 retries to 1 to avoid amplifying upstream rate limits.
  - Added Portuguese spoken password redaction (`senha é ...`) in `src/secret.ts`.

## Partial real-proxy measurements before shared proxy `quota_exhausted`

The shared STT proxy is currently in `HTTP 429 quota_exhausted` (`retry-after: 864`). Verified directly: after waiting the full `retry-after: 704` window, exactly 2 requests returned `200` (397 ms, 305 ms) and request 3 returned `429 quota_exhausted` (`retry-after: 864`, ~2 requests per 14.4 min — ~11.5 hours for a ~96-request full 14-recording run). Partial real-proxy numbers collected before exhaustion (rules only, because `MODEL_URL`/`MODEL_KEY` were not set on this machine):

- **10 new held-out sentences (5 recordings, real proxy, rules only)**: **5.2% wanted WER** (10.1% literal), **16/18 names** (`Ichor` 5/5, `TerraScale` 4/4), **0 fillers left**, median **3,315 ms** from first spoken word to first word shown, median **271 ms** Stop-to-firm, median **285 ms** (max **613 ms**) Stop-to-tidied.
- **Completed benchmark recordings on real proxy (tuned code, before `quota_exhausted`)**:
  - `en-short-wish`: 13.0% -> **0.0%** wWER, 3/5 -> **5/5** names, 492 ms -> **33 ms** after Stop
  - `pt-short-wish`: 21.7% -> **21.7%** wWER, 0/5 -> **3/5** names, 486 ms -> **368 ms** after Stop
  - `pt-real-um-e`: 9.4% -> **6.3%** wWER, 0/2 -> **1/2** names, 526 ms -> **1,005 ms** after Stop
  - `en-fillers-correction`: 38.9% -> **27.8%** wWER, 1/3 -> **3/3** names, 1 -> **0** fillers
  - `pt-fillers-correction`: 57.9% -> **26.3%** wWER, 0/3 -> **3/3** names, 1 -> **0** fillers
  - `mixed-between-sentences`: 66.7% -> **3.0%** wWER, 0/5 -> **5/5** names

## What could not be tried here

- Complete 14-recording real-proxy `deploy/voice/after.json` (blocked by shared proxy `quota_exhausted`, `retry-after: 864`, verified refill of 2 requests per 14.4 min).
- Real fast model (`MODEL_URL`/`MODEL_KEY` were not set in this environment; model post-processing and guards were verified against a local fake model proxy).
- Real iPhone Safari, real Android Chrome, real phone call interruption, real OS screen lock, and real human voice with handset microphone/AGC/wind.
