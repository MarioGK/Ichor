/** Preload that speeds up Date.now by CLOCK_RATE (default 10) without touching performance.now or timers. */
const parsed = Number(process.env.CLOCK_RATE)
const rate = Number.isFinite(parsed) && parsed > 0 ? parsed : 10
const real = Date.now
const t0 = real()
Date.now = () => Math.round(t0 + (real() - t0) * rate)

export {}
