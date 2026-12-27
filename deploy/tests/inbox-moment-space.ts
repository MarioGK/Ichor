/** Deterministic geometry and placement tests for offscreen Inbox moments.
 * Covers phone (360, 390), desktop (1440 with sidebar and free gutters),
 * keyboard / visualViewport offsets, long unbroken titles, constrained
 * text-only fallback, fully occupied deferral (never overlapping), restored
 * space after reservation, and strength scaling (none, calm, strong, wild). */
import assert from "node:assert/strict"
import type { InboxLayoutInput, InboxPlacementMode, InboxRect } from "../../src/web/effects/inbox-moment.ts"
import type { Strength } from "../../src/web/effects/types.ts"

// The pre-change Inbox module only illustrates a caption. Load it without
// requiring named exports so the first case can check for a placement.
const {
  estimateCaptionSize,
  planInboxPlacement,
  rectGap,
  rectInside,
  rectsOverlap,
} = await import("../../src/web/effects/inbox-moment.ts")

const NO_SAFE = { top: 0, right: 0, bottom: 0, left: 0 }

type Case = {
  name: string
  state: string
  caption: string
  input: Omit<InboxLayoutInput, "measureText">
  expectMode?: InboxPlacementMode
  expectArt: boolean
  expectCaption: boolean
}

const SHORT_STATE = "Wound found"
const SHORT_CAPTION = 'The Angel found a problem in quest #1 "Beacon".'
const LONG_STATE = "Sent back"
const LONG_CAPTION =
  'The Angel sent quest #10 "River ' +
  "long unbroken ".repeat(6) +
  "x".repeat(100) +
  '" back to Leader Ash for repairs.'

const cases: Case[] = [
  {
    name: "phone-360",
    state: SHORT_STATE,
    caption: SHORT_CAPTION,
    input: {
      viewport: { x: 0, y: 0, width: 360, height: 844 },
      safe: { top: 0, right: 0, bottom: 16, left: 0 },
      occupied: [
        { x: 0, y: 0, width: 360, height: 48 }, // .ib-head
        { x: 0, y: 48, width: 360, height: 42 }, // .effect-captions
        { x: 0, y: 780, width: 360, height: 64 }, // .tabbar
      ],
      content: { x: 12, y: 0, width: 336, height: 780 },
      strength: "strong",
    },
    expectMode: "band-bottom",
    expectArt: true,
    expectCaption: true,
  },
  {
    name: "phone-390-safe-areas",
    state: "Stuck",
    caption: 'Quest #3 "Juniper" is stuck. The worker stopped responding.',
    input: {
      viewport: { x: 0, y: 0, width: 390, height: 844 },
      safe: { top: 47, right: 0, bottom: 34, left: 0 },
      occupied: [
        { x: 0, y: 47, width: 390, height: 52 }, // .ib-head
        { x: 0, y: 750, width: 390, height: 60 }, // .tabbar above home indicator
      ],
      content: { x: 12, y: 47, width: 366, height: 703 },
      strength: "strong",
    },
    expectMode: "band-bottom",
    expectArt: true,
    expectCaption: true,
  },
  {
    name: "phone-390-keyboard-open",
    state: SHORT_STATE,
    caption: SHORT_CAPTION,
    input: {
      viewport: { x: 0, y: 0, width: 390, height: 540 },
      safe: NO_SAFE,
      occupied: [
        { x: 0, y: 0, width: 390, height: 48 }, // .ib-head
        { x: 12, y: 120, width: 366, height: 148 }, // active editor
      ],
      content: { x: 12, y: 0, width: 366, height: 540 },
      strength: "strong",
    },
    expectMode: "band-bottom",
    expectArt: true,
    expectCaption: true,
  },
  {
    name: "phone-390-visual-viewport-offset",
    state: LONG_STATE,
    caption: 'The Angel sent quest #2 "Harbour" back to Leader Ash for repairs.',
    input: {
      viewport: { x: 0, y: 120, width: 390, height: 420 },
      safe: NO_SAFE,
      occupied: [
        { x: 0, y: 120, width: 390, height: 44 }, // sticky header pinned at viewport top
        { x: 12, y: 176, width: 366, height: 132 }, // focused textarea
      ],
      content: { x: 12, y: 120, width: 366, height: 420 },
      strength: "strong",
    },
    expectArt: true,
    expectCaption: true,
  },
  {
    name: "desktop-1440-sidebar-band",
    state: LONG_STATE,
    caption: 'The Angel sent quest #8 "Pine" back to Leader Ash for repairs.',
    input: {
      viewport: { x: 0, y: 0, width: 1440, height: 844 },
      safe: NO_SAFE,
      occupied: [
        { x: 0, y: 0, width: 220, height: 844 }, // desktop sidebar menu
        { x: 220, y: 0, width: 1220, height: 56 }, // .ib-head
      ],
      content: { x: 290, y: 56, width: 1080, height: 788 },
      strength: "strong",
    },
    expectMode: "band-bottom",
    expectArt: true,
    expectCaption: true,
  },
  {
    name: "desktop-1440-free-gutter",
    state: SHORT_STATE,
    caption: SHORT_CAPTION,
    input: {
      viewport: { x: 0, y: 0, width: 1440, height: 844 },
      safe: NO_SAFE,
      occupied: [
        { x: 0, y: 0, width: 1440, height: 56 }, // .ib-head
      ],
      content: { x: 290, y: 56, width: 860, height: 788 }, // leaves 290px free gutter on each side
      strength: "strong",
    },
    expectMode: "beside",
    expectArt: true,
    expectCaption: true,
  },
  {
    name: "desktop-1440-left-gutter-only",
    state: SHORT_STATE,
    caption: SHORT_CAPTION,
    input: {
      viewport: { x: 0, y: 0, width: 1440, height: 844 },
      safe: NO_SAFE,
      occupied: [
        { x: 0, y: 0, width: 1440, height: 56 }, // .ib-head
        { x: 1220, y: 56, width: 220, height: 788 }, // occupied right rail
      ],
      content: { x: 290, y: 56, width: 920, height: 788 }, // only left gutter (270px) is free
      strength: "strong",
    },
    expectMode: "beside",
    expectArt: true,
    expectCaption: true,
  },
  {
    name: "desktop-1440-long-title",
    state: LONG_STATE,
    caption: LONG_CAPTION,
    input: {
      viewport: { x: 0, y: 0, width: 1440, height: 844 },
      safe: NO_SAFE,
      occupied: [
        { x: 0, y: 0, width: 220, height: 844 },
        { x: 220, y: 0, width: 1220, height: 56 },
        { x: 220, y: 56, width: 1220, height: 48 }, // .effect-captions
      ],
      content: { x: 290, y: 104, width: 1080, height: 740 },
      strength: "strong",
    },
    expectArt: true,
    expectCaption: true,
  },
  {
    name: "phone-360-long-title",
    state: LONG_STATE,
    caption: LONG_CAPTION,
    input: {
      viewport: { x: 0, y: 0, width: 360, height: 844 },
      safe: NO_SAFE,
      occupied: [
        { x: 0, y: 0, width: 360, height: 48 },
        { x: 0, y: 780, width: 360, height: 64 },
      ],
      content: { x: 12, y: 48, width: 336, height: 732 },
      strength: "strong",
    },
    expectArt: true,
    expectCaption: true,
  },
  {
    name: "constrained-keyboard-defers-art",
    state: SHORT_STATE,
    caption: SHORT_CAPTION,
    input: {
      viewport: { x: 0, y: 0, width: 390, height: 240 },
      safe: NO_SAFE,
      occupied: [
        { x: 0, y: 0, width: 390, height: 48 },
        { x: 12, y: 56, width: 366, height: 112 }, // focused editor leaves 64px free below
      ],
      content: { x: 12, y: 48, width: 366, height: 192 },
      strength: "strong",
    },
    expectMode: "text-only",
    expectArt: false,
    expectCaption: true,
  },
  {
    name: "fully-occupied-defers",
    state: SHORT_STATE,
    caption: SHORT_CAPTION,
    input: {
      viewport: { x: 0, y: 0, width: 390, height: 844 },
      safe: NO_SAFE,
      occupied: [
        { x: 0, y: 0, width: 390, height: 48 }, // .ib-head
        { x: 12, y: 48, width: 366, height: 244 }, // .ib-item #1
        { x: 12, y: 292, width: 366, height: 244 }, // .ib-item #2
        { x: 12, y: 536, width: 366, height: 244 }, // .ib-item #3
        { x: 0, y: 780, width: 390, height: 64 }, // .tabbar
      ],
      content: { x: 12, y: 48, width: 366, height: 732 },
      strength: "strong",
    },
    expectMode: "deferred",
    expectArt: false,
    expectCaption: false,
  },
  {
    name: "occupied-text-only-rejected",
    state: SHORT_STATE,
    caption: SHORT_CAPTION,
    input: {
      viewport: { x: 0, y: 0, width: 390, height: 200 },
      safe: NO_SAFE,
      occupied: [
        { x: 0, y: 0, width: 390, height: 48 }, // .ib-head
        { x: 12, y: 52, width: 366, height: 100 }, // focused editor
        { x: 12, y: 156, width: 366, height: 40 }, // footer controls
      ],
      content: { x: 12, y: 48, width: 366, height: 148 },
      strength: "strong",
    },
    expectMode: "deferred",
    expectArt: false,
    expectCaption: false,
  },
  {
    name: "restored-space-after-reservation",
    state: SHORT_STATE,
    caption: SHORT_CAPTION,
    input: {
      viewport: { x: 0, y: 0, width: 390, height: 844 },
      safe: NO_SAFE,
      occupied: [
        { x: 0, y: 196, width: 390, height: 48 }, // .ib-head shifted down by reservation
        { x: 12, y: 244, width: 366, height: 268 }, // .ib-item #1
        { x: 12, y: 512, width: 366, height: 268 }, // .ib-item #2
        { x: 0, y: 780, width: 390, height: 64 }, // .tabbar
      ],
      content: { x: 12, y: 196, width: 366, height: 584 },
      strength: "strong",
    },
    expectMode: "band-top",
    expectArt: true,
    expectCaption: true,
  },
  {
    name: "strength-none",
    state: SHORT_STATE,
    caption: SHORT_CAPTION,
    input: {
      viewport: { x: 0, y: 0, width: 390, height: 844 },
      safe: NO_SAFE,
      occupied: [],
      strength: "none",
    },
    expectMode: "text-only",
    expectArt: false,
    expectCaption: false,
  },
]

const area = (r: InboxRect | null) => (r ? r.width * r.height : 0)

for (const c of cases) {
  const result = planInboxPlacement?.({
    ...c.input,
    measureText: maxW => estimateCaptionSize(c.state, c.caption, maxW),
  })
  assert.ok(result, `${c.name}: expected a viewport placement for the offscreen Inbox moment`)
  console.log(
    JSON.stringify({
      case: c.name,
      mode: result.mode,
      axis: result.axis,
      scale: Number(result.scale.toFixed(3)),
      gap: result.gap,
      art: result.art,
      caption: result.caption,
      region: result.region,
    }),
  )

  if (c.expectMode) assert.equal(result.mode, c.expectMode, `${c.name}: mode`)
  assert.equal(result.art !== null, c.expectArt, `${c.name}: art presence`)
  assert.equal(result.caption !== null, c.expectCaption, `${c.name}: caption presence`)

  if (result.art) {
    assert.ok(rectInside(result.art, result.container), `${c.name}: art inside safe container`)
    assert.ok(result.art.width >= 148 && result.art.height >= 74, `${c.name}: art minimum size`)
    for (const o of c.input.occupied) {
      assert.equal(rectsOverlap(result.art, o), false, `${c.name}: art overlaps occupied ${JSON.stringify(o)}`)
    }
  }
  if (result.caption) {
    assert.ok(rectInside(result.caption, result.container), `${c.name}: caption inside safe container`)
    for (const o of c.input.occupied) {
      assert.equal(rectsOverlap(result.caption, o), false, `${c.name}: caption overlaps occupied ${JSON.stringify(o)}`)
    }
  }
  if (result.art && result.caption) {
    assert.equal(rectsOverlap(result.art, result.caption), false, `${c.name}: art overlaps caption`)
    assert.ok(rectGap(result.art, result.caption) <= 64, `${c.name}: art and caption gap <= 64`)
  }
}

// Strength scaling: calm < strong <= wild (all bounded inside the viewport).
const byStrength = (["calm", "strong", "wild"] as Strength[]).map(strength =>
  planInboxPlacement({
    viewport: { x: 0, y: 0, width: 1440, height: 844 },
    safe: NO_SAFE,
    occupied: [
      { x: 0, y: 0, width: 220, height: 844 },
      { x: 220, y: 0, width: 1220, height: 56 },
    ],
    content: { x: 290, y: 56, width: 1080, height: 788 },
    measureText: maxW => estimateCaptionSize(SHORT_STATE, SHORT_CAPTION, maxW),
    strength,
  }),
)
assert.ok(byStrength.every(r => r.art !== null), "all active strengths produce artwork")
assert.ok(area(byStrength[0]!.art) < area(byStrength[1]!.art), "calm artwork is smaller than strong")
assert.ok(area(byStrength[1]!.art) <= area(byStrength[2]!.art), "strong artwork is <= wild")
console.log(
  JSON.stringify({
    case: "strength-scaling",
    calm: byStrength[0]!.art,
    strong: byStrength[1]!.art,
    wild: byStrength[2]!.art,
  }),
)
console.log("Inbox moment space: all geometry, wrapping, keyboard, gutter and strength assertions passed")
