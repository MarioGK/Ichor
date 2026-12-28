# Full Quest Sigil Plan: 120 Subjects × 16 Acts × 6 Grounds (Handover Split)

**Current status on `art/quests`:**
- **Shipped & verified:** `81` Subjects (`48` core + `33` Artist A in lazy `subjects-a.ts`) × `14` Acts (including `teach`, `grow`) × `6` Grounds = **6,804 combinations**.
- **Omitted by strict 9/10 jury gate (3 from Artist A):** `sundial` (read as sailboat at 20 px), `spur` (read as bug/spider at 20 px), `bellows` (read as paper plane at 20 px).
- **In parallel on `art/quests-b` (Artist B):** `36` Subjects in `subjects-b.ts` + `2` Acts (`weigh`, `seal`). Do not touch Artist B's names here.

Every new piece must follow [`docs/sigils/grammar.md`](grammar.md) verbatim (12..52 box, `<= 8` shapes, `<= 1.2 KB`, `form` + `sockets`, optional `forgePart`, EN/PT/DE `near` words, 20 px silhouette + Chromium matrix check).

Status tags: **(R1)** = Round 1 (upgraded in R2), **(R2)** = Round 2 shipped, **(A)** = Artist A handover (36), **(B)** = Artist B handover (36).

---

## 1. The 120 Subjects (15 Fields × 8 Pieces)

### 1. Pages & Layout (4 shipped, 4 Artist A)
1. `map` **(R1)** — Page with a sidebar for navigation, layouts and routes. The stored ID stays compatible with existing quests.
2. `slate` **(R1)** — Forged obsidian handheld scrying-slate for phone screens, touch ergonomics, and mobile controls.
3. `grid` **(R2)** — Four sharp chamfered tiles for dashboards, tables, galleries, and column layouts.
4. `window` **(R2)** — Divided forged browser pane for web pages, modals, overlays, and desktop views.
5. `panel` **(A)** — Split vertical sidebar frame for drawers, inspectors, and side-by-side detail panes (`flat`).
6. `tab` **(A)** — Stepped folder-tab rail for top/bottom navigation bars, views, and mode switching (`flat`).
7. `card` **(A)** — Beveled single summary plaque for quest cards, previews, tooltips, and glance widgets (`flat`).
8. `cursor` **(A)** — Faceted angled pointer shard for click/tap interactions, drag-and-drop, and focus states (`long`).

### 2. Words & Knowledge (7 shipped, 1 Artist A)
9. `scroll` **(R1)** — Spiked wax-bound forged decree for prompts, text, copy, labels, renaming, and rules.
10. `quill` **(R2)** — Razor forged steel-feather quill for writing, editing, composing wishes, and questions.
11. `book` **(R2)** — Thick clasped iron codex with deep lower page-groove for documentation, guides, and manuals.
12. `tag` **(R2)** — Pierced angular shipping-plate for labels, categories, metadata, and release versions.
13. `tally` **(R2)** — Carved iron oath-tablet with notched bars for to-do lists, checklists, and task steps.
14. `chronicle` **(R2)** — Three upright leaning archive tomes for quest history, audit trails, and retrospectives.
15. `thread` **(R2)** — Twin offset angular speech-shards for chat messages, replies, mentions, and unread state.
16. `sign` **(A)** — Pointed iron signpost for onboarding, empty states, hints, and error copy (`standing`).

### 3. Sound & Voice (3 shipped, 5 Artist A)
17. `voice` **(R1)** — Forged war-horn with chevron sound-blades for speech-to-text, microphones, and voice input.
18. `bell` **(R1)** — Heavy horned war-bell with spear clapper for notifications, alerts, reminders, and wake-ups.
19. `chime` **(R2)** — Hanging triple forged tuning-bars for subtle UI feedback tones, completion sounds, and haptics.
20. `ear` **(A)** — Sharp geometric listening shell for ambient listening, wake-words, and accessibility audio (`round`).
21. `horn` **(A)** — Curved iron war-horn for broadcasts, announcements, and release blasts (`open`).
22. `drum` **(A)** — Faceted war-drum for heartbeats, rhythmic polling, and live activity pulses (`standing`).
23. `mute` **(A)** — Forged closed iron gag/bell-damper for quiet hours and do-not-disturb settings (`standing`).
24. `wave` **(A)** — Three stepped harmonic angular peaks for voice waveforms, audio streams, and playback (`open`).

### 4. Pictures & Visual Craft (7 shipped, 1 Artist A)
25. `eye` **(R1)** — Razor winged heraldic eye with vertical diamond iris for visibility and watching live work.
26. `mirror` **(R1)** — Horned obsidian scrying blood-glass on altar base for live state truth, previews, and diffs.
27. `canvas` **(R2)** — Framed forged easel-plate with brush-slash for pictures, drawing, and annotation.
28. `mask` **(R2)** — Symmetric forged iron visor-mask for avatars, portraits, personas, and identity sigils.
29. `banner` **(R2)** — Swallowtail hanging war-standard for workspace logos, repository icons, and brand marks.
30. `prism` **(R2)** — Faceted triangular crystal for themes, dark/light palettes, color tokens, and contrast.
31. `film` **(R2)** — Perforated iron cinema frame for video playback, recordings, replays, and animations.
32. `frame` **(A)** — Corner-cropped iron viewfinder for screenshots, capture, cropping, and aspect ratios (`flat`).

### 5. Safety & Access (6 shipped, 2 Artist A)
33. `key` **(R1)** — Gothic skeleton blood-key for login, API keys, tokens, permissions, and access.
34. `blade` **(R1)** — Forged double-edged trial sword for the Judge, unit tests, checks, and quality gates.
35. `seal` **(R2)** — Forged octagonal signet stamp with twin tails for empirical proof of work and attestation.
36. `lock` **(R2)** — Heavy gothic padlock for encryption, private workspaces, and gated actions.
37. `wall` **(R2)** — Crenellated citadel parapet for firewalls, sandboxes, rate limits, and isolation boundaries.
38. `beacon` **(R2)** — Flared watchtower brazier for health monitors, uptime watches, and incident signals.
39. `helm` **(A)** — Angular knight visor-helm for security posture, hardening, and defensive defaults (`standing`).
40. `cloak` **(A)** — Draped angular iron-clasped hood for privacy, redaction, and secret masking (`standing`).

### 6. Time & Flow (4 shipped, 4 Artist A)
41. `hourglass` **(R1)** — Spiked iron sandglass for ETAs, timeouts, latency budgets, and countdowns.
42. `chain` **(R1)** — Two heavy beveled shackle-links for quest dependencies, git merges, and queues.
43. `wheel` **(R2)** — Eight-tooth forged iron gear-wheel for retry rounds, continuous loops, and iteration cycles.
44. `anchor` **(R2)** — Heavy dreadnought anchor for pinned versions, rollbacks, and stable checkpoints.
45. `pendulum` **(A)** — Hanging diamond bob on rod for recurring cron jobs, background ticks, and cadence (`long`).
46. `sundial` **(A)** — Angled gnomon blade on dial for timezones, daily digests, and daylight schedules (`standing`).
47. `calendar` **(A)** — Ring-bound top-bar grid for dates, deadlines, milestones, and release windows (`flat`).
48. `relay` **(A)** — Handed angled baton for handoffs between agents, shifts, and escalation chains (`long`).

### 7. Speed & Power (2 shipped, 6 Artist A)
49. `bolt` **(R2)** — Razor three-segment lightning shard for instant actions, hotpaths, and raw speed.
50. `wing` **(R2)** — Swept three-blade steel pinion for fast startup, lightweight bundles, and lazy loading.
51. `arrow` **(A)** — Barbed straight flight arrow for direct shortcuts, one-tap moves, and fast delivery (`long`).
52. `spur` **(A)** — Starred riding rowel for triggers, eager preloading, and early kickoffs (`round`).
53. `bellows` **(A)** — Hinged triangular forge bellows for concurrency, worker parallelism, and throughput (`standing`).
54. `turbine` **(A)** — Four-blade spinning rotor for caching, worker pools, and high-frequency rendering (`round`).
55. `comet` **(A)** — Faceted diamond head with trailing tail for streaming responses and live progress (`open`).
56. `spark` **(A)** — Crisp diamond flame-ember for micro-effects, feedback bursts, and quick wins (`standing`).

### 8. Data & Storage (1 shipped, 7 Artist A)
57. `vault` **(R1)** — Bound iron reliquary coffer with diamond blood-lock for folders, git repos, and storage.
58. `jar` **(A)** — Stoppered hexagonal vessel for local caches, cookies, offline state, and snapshots (`standing`).
59. `shelf` **(A)** — Stacked twin horizontal ledges for collections, indexes, and organized libraries (`open`).
60. `crate` **(A)** — Cross-braced cube for packages, exports, bundles, and portable archives (`standing`).
61. `crystal` **(A)** — Clustered hexagonal quartz for schemas, structured types, and clean data models (`standing`).
62. `ledger` **(A)** — Wide columned open folio for logs, event streams, metrics, and telemetry records (`flat`).
63. `bucket` **(A)** — Tapered iron pail for object/file storage, uploads, and blob attachments (`standing`).
64. `flask` **(A)** — Tapered alembic bottle for migrations, transforms, parsers, and data pipelines (`standing`).

### 9. Servers & Infrastructure (5 shipped, 3 Artist A → Artist A total = 36!)
65. `anvil` **(R1)** — Horned ritual forge-anvil for the core engine, builds, deploys, and self-healing ops.
66. `server` **(R2)** — Three-tier armored monolith rack for fleet hosts, CPU/RAM state, and node health.
67. `crucible` **(R2)** — Heavy twin-horned smelting cauldron for parallel trials, isolated sandboxes, and CI runners.
68. `bridge` **(R2)** — Arched iron truss span for APIs, RPC links, tunnels, and cross-service bridges.
69. `dock` **(R2)** — Fortified C-berth enclosing a hex slot for containers, worktrees, and environment recipes.
70. `tower` **(A)** — Tall citadel spire for cloud regions, primary instances, and central coordinators (`standing`).
71. `pipe` **(A)** — Elbowed flanged conduit for streams, webhooks, stdout/stderr logs, and data flow (`open`).
72. `antenna` **(A)** — Tall mast with opposing signal arcs for WebSockets, live sync, and reconnects (`open`).

### 10. Routing & Boundaries (2 shipped, 6 Artist B)
73. `gate` **(R1)** — Spiked gothic pillars and arch for portals, proxies, external links, and boundaries.
74. `tray` **(R2)** — Heavy beveled iron inbox-basin for waiting questions, triage queues, and incoming requests.
75. `compass` **(B)** — Four-point needle inside steel ring for orientation, discovery, and smart defaults (`round`).
76. `road` **(B)** — Perspective converging highway for user journeys, onboarding paths, and URL routing (`flat`).
77. `port` **(B)** — Squared harbor notch for plugins, MCP integrations, and third-party connectors (`open`).
78. `funnel` **(B)** — Tapered wide-mouth hopper for filtering, triage, intake forms, and narrowing noise (`standing`).
79. `sieve` **(B)** — Perforated forged grate for deduplication, spam filtering, and validation rules (`flat`).
80. `rail` **(B)** — Parallel twin tracks for guardrails, strict workflows, and guided step sequences (`open`).

### 11. Search & Decisions (3 shipped, 5 Artist B)
81. `lens` **(R1)** — Forged blood-glass oculus loupe for search, inspection, diagnostics, and debugging.
82. `dial` **(R2)** — Notched selector-wheel with pointer fang for model selectors, settings, and strength dials.
83. `scale` **(R2)** — Forged balance beam with twin iron pans for comparisons, fairness, and trade-offs.
84. `astrolabe` **(B)** — Nested sighting rings for deep architecture analysis, dependency graphs, and planning (`round`).
85. `target` **(B)** — Concentric pierced rings for goals, "done means" criteria, and KPIs (`round`).
86. `plumb` **(B)** — Hanging diamond plumb-bob for alignment, precision checks, and calibration (`long`).
87. `lantern` **(B)** — Caged forged hand-lamp for explainability, clear summaries, and illuminating bugs (`standing`).
88. `oracle` **(B)** — Diamond crystal sphere on tripod for predictions, estimates, suggestions, and routing (`standing`).

### 12. People & Authority (2 shipped, 6 Artist B)
89. `crown` **(R1)** — Three-spire iron sovereign crown for Gods, Leaders, authority, and resetting the God.
90. `hand` **(R2)** — Geometric forged gauntlet palm for owner-required actions, approvals, and manual moves.
91. `hearth` **(B)** — Forged flames inside stone arch for team rooms, shared spaces, and welcoming defaults (`standing`).
92. `ring` **(B)** — Beveled signet band for membership, roles, accounts, and user profiles (`round`).
93. `flag` **(B)** — Pennant on angled lance for feature flags, ownership claims, and milestones (`long`).
94. `podium` **(B)** — Stepped three-tier dais for leaderboards, Hero levels, and priority ranking (`standing`).
95. `clasp` **(B)** — Interlocked double-hook buckle for collaboration, pairing, and shared sessions (`open`).
96. `badge` **(B)** — Faceted pentagonal crest for permissions, verified roles, and status indicators (`flat`).

### 13. Money & Value (1 shipped, 7 Artist B)
97. `coin` **(R2)** — Octagonal forged medallion with central diamond for payments, billing, and token costs.
98. `purse` **(B)** — Cinched hexagonal pouch for budgets, spending caps, and cost cleanup (`standing`).
99. `mint` **(B)** — Stamped die block for pricing tiers, plans, and monetization features (`standing`).
100. `receipt` **(B)** — Zig-zag edged slip for invoices, usage reports, and token cost breakdowns (`flat`).
101. `gem` **(B)** — Cut emerald-facet stone for high-value assets, premium polish, and rare rewards (`standing`).
102. `abacus` **(B)** — Three-rail bead frame for quotas, usage accounting, and resource limits (`flat`).
103. `deed` **(B)** — Ribbon-notched charter sheet for terms, licenses, contracts, and billing rules (`flat`).
104. `bar` **(B)** — Trapezoidal bullion ingot for reserves, savings, and infrastructure cost reductions (`standing`).

### 14. Learning & Play (0 shipped, 8 Artist B)
105. `dice` **(B)** — Isometric beveled six-sided die for experiments, randomness, and game mechanics (`standing`).
106. `pawn` **(B)** — Classic faceted chess piece for strategy agents, tactical moves, and board units (`standing`).
107. `trophy` **(B)** — Two-handled forged chalice for achievements, shipped milestones, and Hall of Trophies (`standing`).
108. `owl` **(B)** — Sharp geometric owl brow for learning from history, skills, and persistent memory (`round`).
109. `maze` **(B)** — Square labyrinth channels for complex problem-solving, puzzles, and exploration (`flat`).
110. `kite` **(B)** — Diamond glider with twin tails for playful experiments and quick prototypes (`flat`).
111. `harp` **(B)** — Triangular stringed frame for music, ambience, and creative craft (`open`).
112. `deck` **(B)** — Fanned triple card silhouettes for collections, skill packs, and prompt templates (`flat`).

### 15. Home & Life (1 shipped, 7 Artist B)

113. `heart` **(R2)** — Sharp angular faceted gothic heart for health, fitness, vitality, and human care.
114. `roof` **(B)** — Sharp gabled house peak for personal home projects, local setup, and shelter (`standing`).
115. `bed` **(B)** — Simple geometric frame for sleep, overnight autonomous runs, and rest schedules (`flat`).
116. `bowl` **(B)** — Wide tapered vessel for food, cooking, groceries, and daily nourishment (`standing`).
117. `leaf` **(B)** — Split pointed blade-leaf for habits, growth, sustainability, and calm routines (`long`).
118. `drop` **(B)** — Sharp faceted single drop for hydration, blood veins, and elemental life (`standing`).
119. `sun` **(B)** — Eight-ray sharp starburst for morning briefings, daily resets, and light mode (`round`).
120. `pill` **(B)** — Split angled capsule for medicine, recovery, self-care, and stability fixes (`long`).

*(Exact handover split: **Artist A** owns the 33 remaining subjects in Fields 1–9 plus `compass`, `road`, `port` in Field 10 = **36 subjects** + Acts `teach`, `grow`. **Artist B** owns `funnel`, `sieve`, `rail` plus the 33 remaining subjects in Fields 11–15 = **36 subjects** + Acts `weigh`, `seal`.)*

---

## 2. The 16 Acts (12 Shipped + 4 Handover)

- **Shipped (12):** `forge`, `mend`, `surge`, `ward`, `bind`, `sever` *(take away only)*, `seek`, `shift`, `polish`, `split`, `merge`, `wake`.
- **Handover (4):**
  13. `teach` **(A)** — Explain / guide / document: three short radiant arterial crown-rays rising cleanly above upper shoulders (`standing`/`flat`/`round`) or flanking the top (`open`/`long`).
  14. `grow` **(A)** — Scale / expand / multiply: stepped outward crimson expansion chevrons growing upward/outward from the subject's upper contour.
  15. `weigh` **(B)** — Measure / benchmark / compare: forged crimson fulcrum bar + twin balanced diamond tips suspended beneath `base`.
  16. `seal` **(B)** — Lock / freeze / archive: heavy hexagonal arterial wax-clasp stamped across the lower seam (`base`).

---

## 3. All 6 Grounds (100% Shipped)

1. `tile` **(R1)** — Compact chamfered square for small single-task quests.
2. `hex` **(R1)** — Pointy-top hexagon for system, engine, infra, or multi-part quests.
3. `shield` **(R1)** — Forged heater shield for core user features, UX, and safety guarantees.
4. `crest` **(R2)** — Winged sovereign citadel honour-crest for flagship and identity milestones.
5. `diamond` **(R2)** — Lozenge for research spikes, audits, and investigative reviews.
6. `arch` **(R2)** — Forged gothic archway for shared rooms, team spaces, and guest access.
