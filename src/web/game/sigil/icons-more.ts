/**
 * Extended forged UI icons (82 icons on 24x24 grid) for secondary screens:
 * Settings, History, Servers, Composer controls, Search filters, and Dev stats.
 * Kept separate from ./icons.ts so the initial screen stays light.
 *
 * Quiet action icons are pure cut silver (zero red). Arterial red appears ONLY where
 * something is on, alive, alerting, or actively running—and varies by form (edge, bar,
 * blade, pulse, spark) rather than repeating one diamond everywhere.
 */

import { renderIcon, uiIcon, UI_ICON_NAMES, type Shape, type SigilOpts, type UiIconName } from "./icons.ts"

export type ExtendedUiIconName =
  // Navigation & panels (6)
  | "up" | "home" | "sidebar" | "expand" | "collapse" | "more"
  // Game & destinations (6)
  | "citadel" | "judge" | "history" | "room" | "workspace" | "folder"
  // Composer & media (7)
  | "mention" | "reply" | "quote" | "play" | "waveform-stop" | "upload" | "download"
  // Quest & execution lifecycle (13)
  | "pause" | "resume" | "retry" | "start-anyway" | "decline" | "make-quest"
  | "add-scope" | "change-scope" | "tidy" | "improve" | "launch" | "schedule" | "queue"
  // Editing & data hygiene (13)
  | "edit" | "trash" | "archive" | "restore" | "undo" | "save"
  | "copy" | "forget" | "note" | "pin" | "tag" | "link" | "export"
  // Search & filter (5)
  | "filter" | "sort" | "scope-one" | "scope-all" | "calendar"
  // People, access & audio (12)
  | "person" | "user-add" | "user-remove" | "sign-in" | "sign-out" | "lock"
  | "shield" | "bell" | "bell-off" | "sound-on" | "sound-off" | "mic-off"
  // Dev stats, infra & theme (20)
  | "model" | "cpu" | "rent-cloud" | "sleep" | "cost" | "gauge" | "branch"
  | "commit" | "diff" | "tests" | "round" | "repo" | "store"
  | "offline" | "refresh" | "theme-dark" | "theme-light" | "effects" | "alert" | "rank"

export const EXTENDED_UI_SHAPES: Record<ExtendedUiIconName, readonly Shape[]> = {
  // --- NAVIGATION & PANELS (pure cut silver) ---

  // Up: forged upward chevron wedge
  up: [
    ["s1", "M3.5 16.5L5 18.5L12 11V6Z"],
    ["s3", "M20.5 16.5L19 18.5L12 11V6Z"],
  ],

  // Home: forged pitched iron roof + beveled keep walls with arch doorway
  home: [
    ["s1", "M2.5 11.5L12 3L21.5 11.5L19.5 13.5L12 6.8L4.5 13.5Z"],
    ["s2", "M5.5 13L12 7.5L18.5 13V20.5H14V14.5H10V20.5H5.5Z"],
    ["s3", "M14 14.5H18.5V20.5H14Z"],
  ],

  // Sidebar: framed window with split left rail column
  sidebar: [
    ["s2", "M2.5 5L4.5 3H19.5L21.5 5V19L19.5 21H4.5L2.5 19ZM5.5 6V18H18.5V6Z", 1],
    ["s1", "M5.5 6H9.5V18H5.5Z"],
  ],

  // Expand: opposing diagonal outward corner spears
  expand: [
    ["s1", "M3 3H10V5.5H7.2L10.5 8.8L8.8 10.5L5.5 7.2V10H3Z"],
    ["s3", "M21 21H14V18.5H16.8L13.5 15.2L15.2 13.5L18.5 16.8V14H21Z"],
    ["s2", "M14 3H21V10H18.5V7.2L15.2 10.5L13.5 8.8L16.8 5.5H14Z M3 14H5.5V16.8L8.8 13.5L10.5 15.2L7.2 18.5H10V21H3Z"],
  ],

  // Collapse: opposing inward corner spears (heavy >=2.5u shafts)
  collapse: [
    ["s1", "M10.5 2.5V10.5H2.5V7.5H5.5L2 4L4 2L7.5 5.5V2.5Z"],
    ["s3", "M13.5 21.5V13.5H21.5V16.5H18.5L22 20L20 22L16.5 18.5V21.5Z"],
    ["s2", "M21.5 7.5H18.5L22 4L20 2L16.5 5.5V2.5H13.5V10.5H21.5Z M2.5 16.5H5.5L2 20L4 22L7.5 18.5V21.5H10.5V13.5H2.5Z"],
  ],

  // More: three hard stacked blocks for menu buttons
  more: [
    ["s1", "M9.5 2.5H14.5V7H9.5Z M9.5 9.5H14.5V14.5H9.5Z"],
    ["s3", "M9.5 17H14.5V21.5H9.5Z"],
  ],

  // --- GAME & DESTINATIONS ---

  // Citadel: mini twin-horned keep silhouette + arterial portal slit
  citadel: [
    ["s1", "M5 20V11L7 7L9 11V13H10V9L12 3V20Z"],
    ["s3", "M12 3L14 9V13H15V11L17 7L19 11V20H12Z"],
    ["s2", "M3 19.5H21L19.5 21.5H4.5Z"],
    ["r1", "M10.5 14.5L12 12.5L13.5 14.5V19.5H10.5Z"],
  ],

  // Judge: compact 24px balance-scales with heavy open pans & pillar
  judge: [
    ["s1", "M12 2L10 5V19L6.5 21.5H17.5L14 19V5Z M2.5 7.5L4.5 5.5H19.5L21.5 7.5L19.5 9.5H4.5Z"],
    ["s2", "M5.5 9.5L1.5 15.5L3 18.5H8L9.5 15.5ZM5.5 13L4.5 15.5H6.5Z", 1],
    ["s3", "M18.5 9.5L14.5 15.5L16 18.5H21L22.5 15.5ZM18.5 13L17.5 15.5H19.5Z", 1],
    ["r1", "M10 5.5H14V9.5H10Z"],
  ],

  // History: clean counterclockwise rewind arrow wrapping forged clock hands (crisp at 16px!)
  history: [
    ["s1", "M2 4.5H5V7L8 4H16.5L21 8.5V15.5L16.5 20H8L4.5 16.5L6.5 14.5L9.2 17.2H15.2L18.2 14.2V9.8L15.2 6.8H9.2L7 9H9.5V11.5H2Z"],
    ["s2", "M11.5 8.5H13.5V12.2L16 14L14.8 15.8L11.5 13.5Z"],
  ],

  // Shared space: arched chamber portal framing twin figures (shared space)
  room: [
    ["s2", "M4 21V9.5L12 3L20 9.5V21H17V10.8L12 6.8L7 10.8V21Z"],
    ["s1", "M9.5 11.5L8 13.5L9.5 15L11 13.5Z M7.5 16H11.5V20.5H7.5Z"],
    ["s3", "M14.5 11.5L13 13.5L14.5 15L16 13.5Z M12.5 16H16.5V20.5H12.5Z"],
  ],

  // Workspace: forged hexagonal tile container (matches frames.ts workspace hexagon!)
  workspace: [
    ["s1", "M12 2L21 7V17L12 22L3 17V7ZM12 5.2L6 8.6V15.4L12 18.8L18 15.4V8.6Z", 1],
    ["s2", "M12 8L16 10.3V14.7L12 17L8 14.7V10.3Z"],
    ["s1", "M12 8L8 10.3V14.7L12 12.5Z"],
  ],

  // Folder: beveled forged folder with top-left tab and recessed lip slot (God's folder)
  folder: [
    ["s1", "M2.5 5.5L4.5 3.5H10.5L13 6H19.5L21.5 8V19L19.5 21H4.5L2.5 19ZM5.5 9.5V12H18.5V9.5Z", 1],
  ],

  // --- COMPOSER & MEDIA ---

  // Mention: crisp open-counter forged '@' glyph (unmistakable at 16px)
  mention: [
    ["s1", "M8 2.5H16L21 7.5V14.5L18.5 17H13.5V15H17L18.5 13.5V8.5L15 5H9L5.5 8.5V15.5L9 19H16V21.5H8L3 16.5V7.5Z"],
    ["s2", "M8.5 8.5H15.5V15.5H8.5ZM10.8 10.8V13.2H13.2V10.8Z", 1],
  ],

  // Reply: forged faceted return arrow pointing left (straight edges only)
  reply: [
    ["s1", "M10 4L3 10.5L10 17V13H15.5L17.5 15V20H21V13.5L17 9.5H10Z"],
    ["s3", "M10 13V17L3 10.5H15.5L19 14V20H17.5V15L15.5 13Z"],
  ],

  // Quote: two heavy forged quotation marks with cut tails
  quote: [
    ["s1", "M3 5H10.5V13L7 19H3.5L5.5 13H3Z"],
    ["s3", "M13.5 5H21V13L17.5 19H14L16 13H13.5Z"],
  ],

  // Play: solid forged right-pointing play wedge with arterial leading edge
  play: [
    ["s1", "M6 4L20 12L6 20V4Z"],
    ["s3", "M6 12H20L6 20Z"],
    ["r1", "M6 4L9 5.7V18.3L6 20Z"],
  ],

  // Waveform-stop: forged soundwave slashed cleanly by diagonal cancel blade (pure silver)
  "waveform-stop": [
    ["s2", "M3.5 9.5H6V14.5H3.5Z M8 6H10.5V11L8 8.5Z M13.5 13L16 15.5V18H13.5Z M18 9.5H20.5V14.5H18Z"],
    ["s1", "M3 5L5 3L21 19L19 21Z"],
  ],

  // Upload: forged upward spear rising from beveled dock tray (pure silver)
  upload: [
    ["s1", "M12 3L6 9.5H10V15.5H14V9.5H18Z"],
    ["s2", "M3 15.5H6V18.5H18V15.5H21V20L19.5 21.5H4.5L3 20Z"],
  ],

  // Download: forged downward spear into beveled tray (pure silver)
  download: [
    ["s1", "M10 3H14V9.5H18L12 16L6 9.5H10Z"],
    ["s2", "M3 15.5H6V18.5H18V15.5H21V20L19.5 21.5H4.5L3 20Z"],
  ],

  // --- QUEST & EXECUTION LIFECYCLE ---

  // Pause: twin chamfered vertical iron halt pillars (pure silver)
  pause: [
    ["s1", "M5.5 4H10V20H5.5Z"],
    ["s3", "M14 4H18.5V20H14Z"],
  ],

  // Resume: forged start bar + drive arrow (active arterial edge)
  resume: [
    ["s1", "M4 4.5H7.5V19.5H4Z"],
    ["s2", "M10 4.5L21 12L10 19.5Z"],
    ["r1", "M10 4.5L21 12H13.5L10 9.5Z"],
  ],

  // Retry: bold forged clockwise loop with unmistakable upper-right arrowhead
  retry: [
    ["s1", "M14 2L21.5 6.5L14 11V8H9L6 11V14L9 17H15.5L18 14.5L20 16.5L16.8 19.8H7.8L3.2 15.2V9.8L7.8 5.2H14Z"],
  ],

  // Start-anyway: bold fast-forward barrier-break spear (clearly separated chevrons)
  "start-anyway": [
    ["s2", "M2 4.5H5.5V19.5H2Z"],
    ["s1", "M7.5 4.5H11L15.5 12L11 19.5H7.5L12 12Z"],
    ["r1", "M14.5 4.5H18L22.5 12L18 19.5H14.5L19 12Z"],
  ],

  // Decline: chamfered octagon crossed by bold diagonal slash (pure silver)
  decline: [
    ["s2", "M7.5 2.5H16.5L21.5 7.5V16.5L16.5 21.5H7.5L2.5 16.5V7.5ZM8.8 5.5L5.5 8.8V15.2L8.8 18.5H15.2L18.5 15.2V8.8L15.2 5.5Z", 1],
    ["s1", "M5.5 7.5L7.5 5.5L18.5 16.5L16.5 18.5Z"],
  ],

  // Make-quest: pennant flag with embedded + spark notch (arterial pennant)
  "make-quest": [
    ["s1", "M4 3H7V21.5H4Z M15.5 13H18V15.5H20.5V18H18V20.5H15.5V18H13V15.5H15.5Z"],
    ["r1", "M8 4H19.5L16 8.5L19.5 13H8Z"],
  ],

  // Add-scope: stepped scope stack + bold plus blade (pure silver)
  "add-scope": [
    ["s2", "M3 4.5H19V7.5H3Z M3 10H14V13H3Z M3 15.5H11V18.5H3Z"],
    ["s1", "M16 11.5H18.5V14.5H21.5V17H18.5V20H16V17H13V14.5H16Z"],
  ],

  // Change-scope: opposing horizontal swap spears (pure silver)
  "change-scope": [
    ["s1", "M3 8.5L7.5 4V7H20.5V10H7.5V13Z"],
    ["s3", "M21 15.5L16.5 20V17H3.5V14H16.5V11Z"],
  ],

  // Tidy: crisp angled sweeping brush-blade with three forged bristles (pure silver)
  tidy: [
    ["s1", "M16 2.5L20 6.5L13 13.5L9 9.5Z"],
    ["s2", "M8 10.5L13.5 16L9.5 21H3L4.5 16.5Z"],
    ["s3", "M6.5 16L9.5 19L7.5 21H5Z"],
  ],

  // Improve: rising stepped forged arrow climbing diagonally up-right (arterial tip)
  improve: [
    ["s2", "M3 18.5L9 12.5L12.5 16L17.5 11L19.5 13L12.5 20L9 16.5L5 20.5Z"],
    ["r1", "M13.5 5.5H21V13L18.5 10.5V8H16Z"],
  ],

  // Launch: solid forged rocket hull with diamond porthole, swept fins & separated exhaust plume
  launch: [
    ["s1", "M12 2L17.5 8.5V16H6.5V8.5ZM12 8.5L10 11L12 13.5L14 11Z", 1],
    ["s2", "M3 16.5L6.5 11.5V16L3.5 19Z M21 16.5L17.5 11.5V16L20.5 19Z"],
    ["r1", "M9 17.5H15L12 22.5Z"],
  ],

  // Schedule: angular clock-frame with recurring top notch (pure silver)
  schedule: [
    ["s1", "M7 2H10V5H7Z M14 2H17V5H14Z M3.5 6.5L5.5 4.5H18.5L20.5 6.5V19.5L18.5 21.5H5.5L3.5 19.5ZM6.5 9V18.5H17.5V9Z", 1],
    ["s2", "M11 10.5H13V14L15.5 15.5L14.5 17L11 15Z"],
  ],

  // Queue: three staggered stepped cards/slabs lined up (pure silver)
  queue: [
    ["s3", "M7 3.5H21V8.5H18.5V6H7Z"],
    ["s2", "M5 8.5H19V13.5H16.5V11H5Z"],
    ["s1", "M3 13.5H17V20.5H3ZM5.5 16V18H14.5V16Z", 1],
  ],

  // --- EDITING & DATA HYGIENE (pure cut silver) ---

  // Edit: forged diagonal chisel-stylus
  edit: [
    ["s1", "M15 3L21 9L10.5 19.5L4.5 13.5Z"],
    ["s3", "M4.5 13.5L10.5 19.5L3 21Z M13 5L19 11L17.5 12.5L11.5 6.5Z"],
  ],

  // Trash: beveled iron bin with split lid and twin vertical slots
  trash: [
    ["s1", "M4 5.5H8.5L10 3.5H14L15.5 5.5H20V8H4Z"],
    ["s2", "M6 9.5H18L17 21H7ZM9.5 12V18.5H11V12ZM13 12V18.5H14.5V12Z", 1],
  ],

  // Archive: heavy beveled vault box with recessed clasp slot
  archive: [
    ["s1", "M2.5 4.5L4.5 3H19.5L21.5 4.5V9H2.5Z"],
    ["s2", "M4 10.5H20V19.5L18.5 21H5.5L4 19.5ZM9 13V15.5H15V13Z", 1],
  ],

  // Restore: vault box with bold upward recovery arrow rising out
  restore: [
    ["s1", "M12 2.5L7 8H10.5V14.5H13.5V8H17Z"],
    ["s2", "M3.5 12H7V18.5H17V12H20.5V19.5L19 21H5L3.5 19.5Z"],
  ],

  // Undo: bold faceted reverse U-turn arrow pointing left (straight edges only)
  undo: [
    ["s1", "M9.5 3.5L2.5 9.5L9.5 15.5V11.5H15.5L17.5 13.5V15.5L15.5 17.5H8.5V21H17L21 17V12L17 8H9.5Z"],
  ],

  // Save: chamfered forged storage plate with top recessed shutter
  save: [
    ["s1", "M4 3H16.5L21 7.5V19.5L19.5 21H4.5L3 19.5V4.5ZM7 5.5V10.5H15V5.5ZM7 13.5V18.5H17V13.5Z", 1],
    ["s3", "M12.5 6.5H14V9.5H12.5Z"],
  ],

  // Copy: twin overlapping chamfered plates
  copy: [
    ["s2", "M3 4.5L4.5 3H15V6H6V15H3Z"],
    ["s1", "M8 9.5L9.5 8H19.5L21 9.5V19.5L19.5 21H9.5L8 19.5ZM10.5 10.5V18.5H18.5V10.5Z", 1],
  ],

  // Forget: struck-through memory slab / broken tag (heavy 2.8u slash & walls)
  forget: [
    ["s2", "M3.5 5H16.5L20.5 9V14.5L17.5 11.5V10L15.5 8H6.5V16H12L15 19H3.5Z"],
    ["s1", "M2.5 4.5L4.5 2.5L21.5 19.5L19.5 21.5Z"],
  ],

  // Note: square memo plate with turned bottom-right flap and engraved line
  note: [
    ["s1", "M4 3H20V14.5L14.5 20H4ZM7 7V9H17V7ZM7 11V13H13V11Z", 1],
    ["s3", "M14.5 14.5H20L14.5 20Z"],
  ],

  // Pin: vertical forged tack / map-stake with faceted cap
  pin: [
    ["s1", "M7 3H17L15.5 6.5V11L18.5 14V16H13.5V21.5L12 22.5L10.5 21.5V16H5.5V14L8.5 11V6.5Z"],
    ["s3", "M12 3H17L15.5 6.5V11L18.5 14V16H13.5V21.5L12 22.5Z"],
  ],

  // Tag: chamfered angled label plate with diamond rivet hole (straight edges only)
  tag: [
    ["s1", "M3 4.5L4.5 3H12L21 12L12.5 20.5L3 11ZM8 6L6 8L8 10L10 8Z", 1],
    ["s3", "M12 11L21 12L12.5 20.5L8.5 16.5Z"],
  ],

  // Link: twin interlocked octagonal chain links
  link: [
    ["s1", "M3 10.5L8.5 5H12.5L14.5 7L12.5 9L11.5 8H9.5L6 11.5V13L9.5 16.5H11.5L13 15L15 17L12.5 19.5H8.5L3 14Z"],
    ["s3", "M21 13.5L15.5 19H11.5L9.5 17L11.5 15L12.5 16H14.5L18 12.5V11L14.5 7.5H12.5L11 9L9 7L11.5 4.5H15.5L21 10Z"],
  ],

  // Export: document tray with crisp arrow leaping right-up
  export: [
    ["s2", "M3.5 6.5L5.5 4.5H11V7.5H6.5V18H17.5V13.5H20.5V19L18.5 21H5.5L3.5 19Z"],
    ["s1", "M12.5 3H21V11.5L18 8.5V6.5H16L11.5 11L9.5 9L14 4.5H12.5Z"],
  ],

  // --- SEARCH & FILTER (pure cut silver) ---

  // Filter: forged funnel with beveled rim and chiseled spout
  filter: [
    ["s1", "M3 4H21L14.5 12V19L9.5 21V12Z"],
    ["s3", "M12 4H21L14.5 12V19L12 20Z"],
  ],

  // Sort: opposing vertical up/down forged arrows
  sort: [
    ["s1", "M7.5 3.5L3 8.5H6V19.5H9V8.5H12Z"],
    ["s3", "M16.5 20.5L21 15.5H18V4.5H15V15.5H12Z"],
  ],

  // Scope-one: single focused hexagonal target cell
  "scope-one": [
    ["s2", "M12 2.5L20 7V17L12 21.5L4 17V7ZM12 5.8L7 8.6V15.4L12 18.2L17 15.4V8.6Z", 1],
    ["s1", "M9.5 9.5H14.5V14.5H9.5Z"],
  ],

  // Scope-all: three tiled forged hexagons / multi-space grid
  "scope-all": [
    ["s1", "M7.5 3L11.5 5.3V9.7L7.5 12L3.5 9.7V5.3Z M16.5 3L20.5 5.3V9.7L16.5 12L12.5 9.7V5.3Z"],
    ["s2", "M12 11.5L16 13.8V18.2L12 20.5L8 18.2V13.8Z"],
  ],

  // Calendar: beveled wall calendar with 4 crisp day cells
  calendar: [
    ["s1", "M6.5 2H9V5H6.5Z M15 2H17.5V5H15Z M3 6.5L5 4.5H19L21 6.5V19.5L19 21.5H5L3 19.5ZM6 9.5V18.5H18V9.5Z", 1],
    ["s2", "M8 11.5H10.5V13.5H8Z M13.5 11.5H16V13.5H13.5Z M8 15H10.5V17H8Z M13.5 15H16V17H13.5Z"],
  ],

  // --- PEOPLE, ACCESS & AUDIO ---

  // Person: single angular bust (distinct from horned `heroes`!)
  person: [
    ["s1", "M12 3L8.5 6.5L10 11H14L15.5 6.5Z M4.5 16L8.5 13H15.5L19.5 16L20.5 21H3.5Z"],
    ["s3", "M12 13H15.5L19.5 16L20.5 21H12Z"],
  ],

  // User-add: person silhouette + crisp plus blade
  "user-add": [
    ["s1", "M9.5 3.5L6.5 6.5L7.5 10.5H11.5L12.5 6.5Z M3 15.5L6.5 12.5H12.5L14 14V20.5H2.5Z"],
    ["s1", "M17 10H19.5V13H22.5V15.5H19.5V18.5H17V15.5H14V13H17Z"],
  ],

  // User-remove: person silhouette + crisp minus slash
  "user-remove": [
    ["s2", "M9.5 3.5L6.5 6.5L7.5 10.5H11.5L12.5 6.5Z M3 15.5L6.5 12.5H12.5L14 14V20.5H2.5Z"],
    ["s1", "M14.5 13H22V15.5H14.5Z"],
  ],

  // Sign-in: open portal frame with arrow entering from left
  "sign-in": [
    ["s2", "M10.5 3H19L21 5V19L19 21H10.5V18H18V6H10.5Z"],
    ["s1", "M2.5 10.5H10.5L7.5 7.5L9.5 5.5L15.5 12L9.5 18.5L7.5 16.5L10.5 13.5H2.5Z"],
  ],

  // Sign-out: open portal frame with arrow leaving right
  "sign-out": [
    ["s2", "M13.5 3H5L3 5V19L5 21H13.5V18H6V6H13.5Z"],
    ["s1", "M9.5 10.5H16.5L13.5 7.5L15.5 5.5L21.5 12L15.5 18.5L13.5 16.5L16.5 13.5H9.5Z"],
  ],

  // Lock: forged chamfered padlock with angular shackle
  lock: [
    ["s2", "M7.5 10V6.5L10 3.5H14L16.5 6.5V10H14V7.5L13 6H11L10 7.5V10Z"],
    ["s1", "M4.5 10H19.5L21 11.5V19.5L19.5 21H4.5L3 19.5V11.5ZM10.5 13.5V18H13.5V13.5Z", 1],
  ],

  // Shield: faceted beveled heater shield (straight edges only; distinct from Warden crest)
  shield: [
    ["s1", "M3.5 5L12 2.5L20.5 5V13.5L16.5 19L12 21.5L7.5 19L3.5 13.5ZM7 7.5V12.5L9.5 16L12 17.5L14.5 16L17 12.5V7.5L12 6Z", 1],
  ],

  // Bell: faceted angular alert bell with arterial clapper glow (live notifications)
  bell: [
    ["s1", "M12 2.5L10.5 4.5V5.5L6.5 8.5L5.5 15L3 17.5V19H21V17.5L18.5 15L17.5 8.5L13.5 5.5V4.5Z"],
    ["s3", "M12 5.5L17.5 8.5L18.5 15L21 17.5V19H12Z"],
    ["r1", "M9.5 19.5H14.5L12 22.5Z"],
  ],

  // Bell-off: muted angular bell crossed by heavy diagonal silence blade
  "bell-off": [
    ["s2", "M12 2.5L17.5 7L18.5 14L21 16.5V18H17L9 10V5Z M5.5 11L5 15L2.5 17.5V19.5H14L11.5 17H6.5Z"],
    ["s1", "M2.5 4.5L4.5 2.5L21.5 19.5L19.5 21.5Z"],
  ],

  // Sound-on: forged speaker cone + twin heavy angular wave chevrons
  "sound-on": [
    ["s1", "M2.5 8.5H7L12.5 4V20L7 15.5H2.5Z"],
    ["s2", "M15 7.5L17.5 10V14L15 16.5L13 14.5L15 12.5V11.5L13 9.5Z"],
    ["r1", "M18.5 4.5L22 8V16L18.5 19.5L16.5 17.5L19.5 14.5V9.5L16.5 6.5Z"],
  ],

  // Sound-off: forged speaker cone + sharp X mute blades (pure silver)
  "sound-off": [
    ["s2", "M3 8.5H7.5L13 4V20L7.5 15.5H3Z"],
    ["s1", "M15 9.5L16.5 8L18.5 10L20.5 8L22 9.5L20 11.5L22 13.5L20.5 15L18.5 13L16.5 15L15 13.5L17 11.5Z"],
  ],

  // Mic-off: heavy microphone capsule & cradle crossed by 2.8u silence blade
  "mic-off": [
    ["s2", "M8.5 4.5L12 2L15.5 4.5V11.5L8.5 4.5Z M4.5 11H7.5V13.5L12 16.5L13.5 15.5L16 17.5L13.5 19V19.5H17V22H7V19.5H10.5V19L4.5 14.5Z"],
    ["s1", "M2.5 4.5L4.5 2.5L21.5 19.5L19.5 21.5Z"],
  ],

  // --- DEV STATS, INFRA & THEME ---

  // Model: faceted isometric cube-mind with glowing arterial top face
  model: [
    ["r1", "M12 2.5L20 7L12 11.5L4 7Z"],
    ["s1", "M4 8.5L11.2 12.5V21.5L4 17.5Z"],
    ["s3", "M20 8.5L12.8 12.5V21.5L20 17.5Z"],
  ],

  // Cpu: armored chip square with 8 forged contact pins & arterial core die
  cpu: [
    ["s2", "M8 2H10.5V5H8Z M13.5 2H16V5H13.5Z M8 19H10.5V22H8Z M13.5 19H16V22H13.5Z M2 8H5V10.5H2Z M2 13.5H5V16H2Z M19 8H22V10.5H19Z M19 13.5H22V16H19Z"],
    ["s1", "M5.5 5.5H18.5V18.5H5.5ZM8.5 8.5V15.5H15.5V8.5Z", 1],
    ["r1", "M9.5 9.5H14.5V14.5H9.5Z"],
  ],

  // Rent-cloud: faceted angular cloud-vault silhouette (zero puffy clipart!)
  "rent-cloud": [
    ["s1", "M6.5 18.5L3 15V12L6.5 9.5L9.5 5.5H15L18.5 9L21 11.5V15.5L18 18.5Z"],
    ["s3", "M12 9H18.5L21 11.5V15.5L18 18.5H12Z"],
  ],

  // Sleep: faceted crescent moon + bold angular Z-mark (straight edges only)
  sleep: [
    ["s1", "M11.5 3L5.5 6.5L3 12.5L6 18.5L12.5 21.5L19.5 19.5L21 16.5L15 17L10.5 13.5L10 8.5Z"],
    ["s2", "M13.5 3H21V5.5L17 9H21V11.5H13V9L17 5.5H13.5Z"],
  ],

  // Cost: bold standalone forged currency glyph (unmistakable at 16px, zero cramped border)
  cost: [
    ["s1", "M10.5 2H13.5V4.5H18V7.5H9.5V10.5H16L18.5 13V17L16 19.5H13.5V22H10.5V19.5H6V16.5H15V13.5H8L5.5 11V7L8 4.5H10.5Z"],
    ["s3", "M13.5 13.5H15V16.5H18.5V13L16 10.5H13.5Z"],
  ],

  // Gauge: forged angular dial arch & needle (Quota)
  gauge: [
    ["s1", "M2.5 19V11L7.5 4.5H16.5L21.5 11V19H18.5V12L15 7.5H9L5.5 12V19Z"],
    ["s2", "M8.5 19L10 16H14L15.5 19Z M10.5 16.5L15 9.5L17.5 11L13 17.5Z"],
  ],

  // Branch: forged git fork trunk splitting to upper-right node (pure silver)
  branch: [
    ["s1", "M5 3H9.5V7.5H8.5V16.5H9.5V21H5V16.5H6V7.5H5Z"],
    ["s2", "M14.5 3H19V7.5H17.5V11L13.5 15H8.5V12.5H12.5L15 10V7.5H14.5Z"],
  ],

  // Commit: horizontal line piercing a heavy chamfered node ring (pure silver)
  commit: [
    ["s2", "M2 10.5H7.5V13.5H2Z M16.5 10.5H22V13.5H16.5Z"],
    ["s1", "M9 6.5H15L17.5 9V15L15 17.5H9L6.5 15V9ZM10.2 9.5L9.5 10.2V13.8L10.2 14.5H13.8L14.5 13.8V10.2L13.8 9.5Z", 1],
  ],

  // Diff: plus over minus forged comparison bars (pure silver)
  diff: [
    ["s1", "M10.5 3.5H13.5V7.5H17.5V10.5H13.5V14.5H10.5V10.5H6.5V7.5H10.5Z"],
    ["s3", "M6.5 17H17.5V20H6.5Z"],
  ],

  // Tests: heavy forged octagonal flask / proof beaker with open upper window & liquid base
  tests: [
    ["s1", "M7.5 2.5H16.5V5.5H15V10L21 18.5L19 21.5H5L3 18.5L9 10V5.5H7.5ZM12 9.5L8.5 15H15.5Z", 1],
    ["r1", "M7.5 16H16.5L18 19H6Z"],
  ],

  // Round: twin sweeping clash-blades orbiting in a Judge round cycle (arterial lead blade)
  round: [
    ["s1", "M4 10L9 4H16.5L19 6.5L14 7.5H10L7 11L9 13H4Z"],
    ["r1", "M20 14L15 20H7.5L5 17.5L10 16.5H14L17 13L15 11H20Z"],
  ],

  // Repo: beveled forged codex/book spine with angular bookmark notch (pure silver)
  repo: [
    ["s1", "M4.5 3H18.5L20 4.5V20L18.5 21.5H6L4.5 20ZM7.5 5.5V16H17V5.5Z", 1],
    ["s2", "M9.5 5.5H13.5V12.5L11.5 10.5L9.5 12.5Z M7.5 17.5H17V19H7.5Z"],
  ],

  // Store: three stacked beveled database vault cylinders (pure silver)
  store: [
    ["s1", "M4 5.5L7.5 3H16.5L20 5.5L16.5 8H7.5Z"],
    ["s2", "M4 8.5L7.5 10.5H16.5L20 8.5V13L16.5 15H7.5L4 13Z"],
    ["s3", "M4 15L7.5 17H16.5L20 15V19L16.5 21.5H7.5L4 19Z"],
  ],

  // Offline: heavy angular signal chevrons cleanly severed by 2.8u slash
  offline: [
    ["s2", "M1.5 8.5L7.5 4H11.5L9.5 7.5H8.5L4 11Z M14 4H16.5L22.5 8.5L20 11.5L15.5 8H14Z M5.5 13.5L9.5 10.5L12 13L8 16Z M12 16.5L9.5 19L12 21.5L14.5 19Z"],
    ["r1", "M2.5 4.5L4.5 2.5L21.5 19.5L19.5 21.5Z"],
  ],

  // Refresh: twin bold forged cycle arrows with unmistakable triangular heads
  refresh: [
    ["s1", "M14 2.5L20.5 7L14 11.5V8.5H9L6 11.5L3.5 9.5L7.8 5.5H14Z"],
    ["s3", "M10 21.5L3.5 17L10 12.5V15.5H15L18 12.5L20.5 14.5L16.2 18.5H10Z"],
  ],

  // Theme-dark: sharp faceted lunar blade crescent (straight edges only)
  "theme-dark": [
    ["s1", "M13.5 2.5L6.5 5.5L3 12L6.5 19L13.5 21.5L20 19.5L21.5 16L15.5 16.5L11 12.5V7.5Z"],
  ],

  // Theme-light: sharp 8-ray forged sun disc (heavy 2.8u diagonal rays)
  "theme-light": [
    ["s1", "M10.5 2H13.5V5.5H10.5Z M10.5 18.5H13.5V22H10.5Z M2 10.5H5.5V13.5H2Z M18.5 10.5H22V13.5H18.5Z M3.5 5.5L5.5 3.5L8.5 6.5L6.5 8.5Z M15.5 17.5L17.5 15.5L20.5 18.5L18.5 20.5Z M18.5 3.5L20.5 5.5L17.5 8.5L15.5 6.5Z M6.5 15.5L8.5 17.5L5.5 20.5L3.5 18.5Z"],
    ["s2", "M9 7.5H15L16.5 9V15L15 16.5H9L7.5 15V9Z"],
  ],

  // Effects: three-point starburst cascade with heavier spark cores
  effects: [
    ["r1", "M9.5 2.5L12.5 8L18 11L12.5 14L9.5 19.5L6.5 14L1 11L6.5 8Z"],
    ["s1", "M18 12.5L19.8 15.2L22.5 17L19.8 18.8L18 21.5L16.2 18.8L13.5 17L16.2 15.2Z M18.5 2.5L19.8 4.7L22 6L19.8 7.3L18.5 9.5L17.2 7.3L15 6L17.2 4.7Z"],
  ],

  // Alert: sharp warning triangle with clear inner void & raised arterial exclamation blade
  alert: [
    ["s1", "M12 2L22.5 20.5H1.5ZM12 7.2L6.2 17.5H17.8Z", 1],
    ["r1", "M10.8 9.2H13.2V13.4H10.8Z M10.8 14.6H13.2V16.6H10.8Z"],
  ],

  // Rank: compact triple-chevron emblem (for XP/level stat row)
  rank: [
    ["s1", "M4 6L12 13L20 6V9.5L12 16.5L4 9.5Z"],
    ["s2", "M4 11.5L12 18.5L20 11.5V15L12 22L4 15Z"],
    ["r1", "M9.5 4.5H14.5L12 8.5Z"],
  ],
}

export const EXTENDED_UI_ICON_NAMES = Object.keys(EXTENDED_UI_SHAPES) as ExtendedUiIconName[]
export type AnyUiIconName = UiIconName | ExtendedUiIconName
export const ALL_UI_ICON_NAMES: readonly AnyUiIconName[] = [...UI_ICON_NAMES, ...EXTENDED_UI_ICON_NAMES]

/** Renders any of the extended 24x24 UI icons. */
export function extendedUiIcon(name: ExtendedUiIconName, opts?: SigilOpts): string {
  return renderIcon("0 0 24 24", EXTENDED_UI_SHAPES[name], opts)
}

/** Unified lookup across all core + extended UI icons (lazy module). */
export function anyUiIcon(name: AnyUiIconName, opts?: SigilOpts): string {
  if (name in EXTENDED_UI_SHAPES) return extendedUiIcon(name as ExtendedUiIconName, opts)
  return uiIcon(name as UiIconName, opts)
}
