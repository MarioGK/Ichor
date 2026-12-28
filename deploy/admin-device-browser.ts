// Test-only entry point for an isolated browser profile without a live server.
import { device } from "../src/web/device.ts"
import { prefs } from "../src/web/effects/prefs.ts"
import { handleAdminDevice } from "../src/web/admin-device.ts"
import { useLiveStore } from "../src/web/live.ts"

const me = { id: "isolated", name: "Test", email: "test@example.invalid", role: "owner" as const, at: 1 }
const snap = { ...useLiveStore.getState().snap, state: "open" as const, me }
useLiveStore.setState({ ...snap, snap })
Object.assign(window, { handleAdminDevice, device, prefs })
