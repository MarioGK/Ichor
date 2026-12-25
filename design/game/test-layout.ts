#!/usr/bin/env bun
/**
 * Stress-tests layoutAtlas() over explicit edge cases (0, 1, 3, 14, 60 quests,
 * 1 campaign of 20, very long names) + 250 random workspaces across 360, 390, and 1440 px.
 * Checks: zero overlaps (sign-sign, sign-citadel, label-label, label-sign, label-citadel, out-of-bounds),
 * determinism, and incremental stability when adding one quest.
 */

const { layoutAtlas } = require("/home/mariogk/ichor/design/game/layout.js");

function rectsOverlap(a: any, b: any) {
  return !(
    a.x + a.w <= b.x ||
    b.x + b.w <= a.x ||
    a.y + a.h <= b.y ||
    b.y + b.h <= a.y
  );
}

function checkLayout(res: any, label: string) {
  const issues: string[] = [];
  const { width: W, height: H, citadel, places, labels } = res;

  const signBoxes = places.map((p: any) => ({
    id: p.id,
    x: p.x - p.r,
    y: p.y - p.r,
    w: p.r * 2,
    h: p.r * 2,
  }));

  // 1. Out of bounds & citadel overlap for signs
  for (const s of signBoxes) {
    if (s.x < 0 || s.y < 0 || s.x + s.w > W || s.y + s.h > H) {
      issues.push(`${label}: sign ${s.id} out of bounds`);
    }
    if (rectsOverlap(s, citadel.rect)) {
      issues.push(`${label}: sign ${s.id} overlaps citadel`);
    }
  }

  // 2. Sign-sign overlaps
  for (let i = 0; i < signBoxes.length; i++) {
    for (let j = i + 1; j < signBoxes.length; j++) {
      if (rectsOverlap(signBoxes[i], signBoxes[j])) {
        issues.push(`${label}: signs ${signBoxes[i].id} & ${signBoxes[j].id} overlap`);
      }
    }
  }

  // 3. Label checks (bounds, citadel, signs, other labels)
  for (let i = 0; i < labels.length; i++) {
    const l = labels[i];
    if (l.x < 0 || l.y < 0 || l.x + l.w > W || l.y + l.h > H) {
      issues.push(`${label}: label ${l.placeId} out of bounds`);
    }
    if (rectsOverlap(l, citadel.rect)) {
      issues.push(`${label}: label ${l.placeId} overlaps citadel`);
    }
    for (const s of signBoxes) {
      if (rectsOverlap(l, s)) {
        issues.push(`${label}: label ${l.placeId} overlaps sign ${s.id}`);
      }
    }
    for (let j = i + 1; j < labels.length; j++) {
      if (rectsOverlap(l, labels[j])) {
        issues.push(`${label}: labels ${l.placeId} & ${labels[j].placeId} overlap`);
      }
    }
  }

  return issues;
}

// Seeded PRNG for reproducible random stress runs
function mulberry32(seed: number) {
  let a = seed >>> 0;
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const SAMPLE_WORDS = [
  "Sync", "offline", "reading", "bookmarks", "across", "multiple", "browser", "tabs",
  "printable", "margin", "notes", "keyboard", "shortcut", "overlay", "font", "picker",
  "touch", "targets", "dark", "contrast", "audit", "weekly", "progress", "chart",
  "export", "highlights", "archive", "search", "index", "cache", "migration"
];

function randomWorkspace(seed: number) {
  const rng = mulberry32(seed);
  const numCamps = Math.floor(rng() * 6); // 0 to 5 campaigns
  const campaigns = Array.from({ length: numCamps }, (_, i) => ({
    id: `c${i + 1}`,
    name: `Campaign ${i + 1}`,
  }));
  const totalQ = Math.floor(rng() * 65); // 0 to 64 quests
  const quests: any[] = [];
  const states = ["live", "live", "live", "building", "judging", "stuck", "needs-plan", "waiting", "planned", "planned"];
  for (let i = 0; i < totalQ; i++) {
    const camp = numCamps > 0 && rng() < 0.85 ? campaigns[Math.floor(rng() * numCamps)].id : null;
    const state = states[Math.floor(rng() * states.length)];
    const needs = state === "stuck" || state === "needs-plan";
    const wordCount = 2 + Math.floor(rng() * 7);
    const title = Array.from({ length: wordCount }, () => SAMPLE_WORDS[Math.floor(rng() * SAMPLE_WORDS.length)]).join(" ");
    quests.push({ id: `q${i + 1}`, n: i + 1, title, campaign: camp, state, needs, heroes: state === "building" ? ["sable"] : [] });
  }
  return { campaigns, quests };
}

const VIEWPORTS = [
  { name: "360x480", width: 360, height: 480 },
  { name: "390x520", width: 390, height: 520 },
  { name: "1440x700", width: 1440, height: 700 },
];

// Explicit required edge cases
const explicitCases: { name: string; campaigns: any[]; quests: any[] }[] = [
  { name: "0-quests", campaigns: [], quests: [] },
  {
    name: "1-quest",
    campaigns: [{ id: "c1", name: "Start" }],
    quests: [{ id: "q1", n: 1, title: "First wish", campaign: "c1", state: "building", needs: false, heroes: ["sable"] }],
  },
  {
    name: "3-quests",
    campaigns: [{ id: "c1", name: "Print" }, { id: "c2", name: "Sync" }],
    quests: [
      { id: "q1", n: 1, title: "Clean typography", campaign: "c1", state: "live" },
      { id: "q2", n: 2, title: "Weekly reading progress", campaign: "c2", state: "building", heroes: ["sable"] },
      { id: "q3", n: 3, title: "Cross-tab bookmark sync", campaign: "c2", state: "stuck", needs: true, heroes: ["kestrel"] },
    ],
  },
  {
    name: "14-quests",
    campaigns: [{ id: "c1", name: "Reading & Print" }, { id: "c2", name: "Sync & Offline" }, { id: "c3", name: "Mobile Touch" }],
    quests: [
      { id: "q1", n: 1, title: "Clean reading typography", campaign: "c1", state: "live" },
      { id: "q5", n: 5, title: "Saved highlights export", campaign: "c1", state: "live" },
      { id: "q12", n: 12, title: "Print-ready shared notes", campaign: "c1", state: "live" },
      { id: "q15", n: 15, title: "Long essay table of contents", campaign: "c1", state: "judging", heroes: ["bramble", "sable"] },
      { id: "q18", n: 18, title: "Margin notes for PDF", campaign: "c1", state: "planned" },
      { id: "q3", n: 3, title: "Local cache index", campaign: "c2", state: "live" },
      { id: "q14", n: 14, title: "Weekly reading progress", campaign: "c2", state: "building", heroes: ["sable", "cinder"] },
      { id: "q9", n: 9, title: "Cross-tab bookmark sync", campaign: "c2", state: "stuck", needs: true, heroes: ["kestrel"] },
      { id: "q16", n: 16, title: "Conflict-free offline queue", campaign: "c2", state: "waiting" },
      { id: "q19", n: 19, title: "Background delta sync", campaign: "c2", state: "planned" },
      { id: "q7", n: 7, title: "Bottom thumb bar", campaign: "c3", state: "live" },
      { id: "q17", n: 17, title: "One-hand font size dial", campaign: "c3", state: "needs-plan", needs: true },
      { id: "q4", n: 4, title: "Dark contrast audit", campaign: null, state: "live" },
      { id: "q11", n: 11, title: "Keyboard shortcut hints", campaign: null, state: "building", heroes: ["marrow"] },
    ],
  },
  {
    name: "60-quests",
    campaigns: [
      { id: "c1", name: "Reading" }, { id: "c2", name: "Sync" }, { id: "c3", name: "Touch" },
      { id: "c4", name: "Search" }, { id: "c5", name: "Export" },
    ],
    quests: Array.from({ length: 60 }, (_, i) => {
      const c = i < 54 ? `c${(i % 5) + 1}` : null;
      const inCampIdx = Math.floor(i / 5);
      const st = inCampIdx < 6 ? "live" : inCampIdx === 6 ? (i % 2 === 0 ? "building" : "judging") : inCampIdx === 7 ? (i === 36 ? "stuck" : "needs-plan") : "planned";
      return {
        id: `q${i + 1}`,
        n: i + 1,
        title: `Quest ${i + 1} ${SAMPLE_WORDS[i % SAMPLE_WORDS.length]} ${SAMPLE_WORDS[(i * 3) % SAMPLE_WORDS.length]}`,
        campaign: c,
        state: st,
        needs: st === "stuck" || st === "needs-plan",
        heroes: st === "building" ? ["sable"] : [],
      };
    }),
  },
  {
    name: "one-campaign-of-20",
    campaigns: [{ id: "c1", name: "Long Campaign" }],
    quests: Array.from({ length: 20 }, (_, i) => ({
      id: `q${i + 1}`,
      n: i + 1,
      title: `Step ${i + 1} ${SAMPLE_WORDS[i % SAMPLE_WORDS.length]} flow`,
      campaign: "c1",
      state: i < 11 ? "live" : i < 14 ? "building" : i === 14 ? "stuck" : "planned",
      needs: i === 14,
      heroes: i >= 11 && i <= 14 ? ["sable"] : [],
    })),
  },
  {
    name: "very-long-names",
    campaigns: [{ id: "c1", name: "Long Names" }, { id: "c2", name: "More Long Names" }],
    quests: [
      { id: "q1", n: 1, title: "Automatically preserve offline highlight annotations across disconnected multi-device editing sessions", campaign: "c1", state: "building", heroes: ["sable"] },
      { id: "q2", n: 2, title: "Resolve simultaneous cross-tab bookmark edits without silently dropping unsaved margin comments", campaign: "c1", state: "stuck", needs: true, heroes: ["kestrel"] },
      { id: "q3", n: 3, title: "Render full-bleed printable A4 and Letter reading packets with automatic table header repetition", campaign: "c2", state: "judging", heroes: ["bramble"] },
      { id: "q4", n: 4, title: "One-handed thumb-reachable typography and contrast calibration controls for narrow phones", campaign: "c2", state: "needs-plan", needs: true },
    ],
  },
];

let totalRuns = 0;
let totalOverlaps = 0;
const sampleFailures: string[] = [];

// 1. Run explicit cases
for (const tc of explicitCases) {
  for (const vp of VIEWPORTS) {
    totalRuns++;
    const res1 = layoutAtlas({ campaigns: tc.campaigns, quests: tc.quests, width: vp.width, height: vp.height });
    const res2 = layoutAtlas({ campaigns: tc.campaigns, quests: tc.quests, width: vp.width, height: vp.height });
    if (JSON.stringify(res1) !== JSON.stringify(res2)) {
      sampleFailures.push(`NON-DETERMINISTIC on ${tc.name} @ ${vp.name}`);
      totalOverlaps++;
    }
    const issues = checkLayout(res1, `${tc.name}@${vp.name}`);
    if (issues.length) {
      totalOverlaps += issues.length;
      if (sampleFailures.length < 12) sampleFailures.push(...issues.slice(0, 3));
    }
  }
}

// 2. Run 250 random workspaces x 3 viewports = 750 random layouts!
for (let seed = 1; seed <= 250; seed++) {
  const ws = randomWorkspace(seed * 7919);
  for (const vp of VIEWPORTS) {
    totalRuns++;
    const res = layoutAtlas({ campaigns: ws.campaigns, quests: ws.quests, width: vp.width, height: vp.height });
    const issues = checkLayout(res, `rand#${seed}@${vp.name}`);
    if (issues.length) {
      totalOverlaps += issues.length;
      if (sampleFailures.length < 12) sampleFailures.push(...issues.slice(0, 2));
    }
  }
}

// 3. Measure incremental stability ("one more quest moves little")
const base14 = explicitCases.find((c) => c.name === "14-quests")!;
const before = layoutAtlas({ campaigns: base14.campaigns, quests: base14.quests, width: 1000, height: 620 });
const after = layoutAtlas({
  campaigns: base14.campaigns,
  quests: [...base14.quests, { id: "q20", n: 20, title: "Add RSS feed import", campaign: null, state: "building", heroes: ["sable"] }],
  width: 1000,
  height: 620,
});
let maxShift = 0;
let avgShift = 0;
let matched = 0;
for (const p of before.places) {
  const p2 = after.places.find((x: any) => x.id === p.id);
  if (p2) {
    const d = Math.hypot(p2.x - p.x, p2.y - p.y);
    maxShift = Math.max(maxShift, d);
    avgShift += d;
    matched++;
  }
}
avgShift = matched ? avgShift / matched : 0;

// 4. Measure pure JS layout speed on 60 quests
const case60 = explicitCases.find((c) => c.name === "60-quests")!;
const t0 = performance.now();
for (let i = 0; i < 100; i++) {
  layoutAtlas({ campaigns: case60.campaigns, quests: case60.quests, width: 390, height: 520 });
}
const avgLayoutMs = (performance.now() - t0) / 100;

console.log(`Layout runs tested: ${totalRuns} (21 explicit edge cases + 750 random workspace layouts)`);
console.log(`Total overlaps / out-of-bounds: ${totalOverlaps}`);
console.log(`Incremental stability (+1 quest to 14): avg shift ${avgShift.toFixed(1)} px, max shift ${maxShift.toFixed(1)} px across ${matched} existing places`);
console.log(`Pure layout speed (60 quests @ 390px): ${avgLayoutMs.toFixed(2)} ms/call`);
if (sampleFailures.length) {
  console.log("Failures:", sampleFailures.join("\n"));
  process.exit(1);
}
