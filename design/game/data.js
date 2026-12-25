/* ==========================================================================
   THE BLOOD ATLAS — Lantern Workspace Data & Sharp SVG Sigils
   Plain language, real state, zero fake percentages or manual hero dispatch.
   ========================================================================== */

(function () {
  "use strict";

  function ichorMarkSvg(size) {
    var s = size || 26;
    return (
      '<svg class="brand-mark" width="' + s + '" height="' + s + '" viewBox="0 0 64 64" aria-hidden="true">' +
      '<path d="M32 9C35.5 18 39 24 39 31C39 37.5 36 42.5 32 45.8C28 42.5 25 37.5 25 31C25 24 28.5 18 32 9Z" fill="var(--blood)"/>' +
      '<path d="M18 19C17.2 27.5 20.5 36.2 27.5 42L32 45.8C30.4 38 27.7 30.2 23 24Z" fill="var(--blood-bright)"/>' +
      '<path d="M46 19C46.8 27.5 43.5 36.2 36.5 42L32 45.8C33.6 38 36.3 30.2 41 24Z" fill="var(--blood-bright)"/>' +
      '<path d="M20.5 8C12.8 13.5 8.8 22 8.8 30.5C8.8 38.2 12.2 44.8 18.5 48.8C23.2 47 28 50.2 31.1 56.5V50.8C31.1 48.5 30 46.5 28 45C22.2 41 19.8 37 22 33.8C17.2 29 15.5 23 16.5 16.8C17.1 13 18.5 10.2 20.5 8Z" fill="var(--silver-bright)"/>' +
      '<path d="M43.5 8C51.2 13.5 55.2 22 55.2 30.5C55.2 38.2 51.8 44.8 45.5 48.8C40.8 47 36 50.2 32.9 56.5V50.8C32.9 48.5 34 46.5 36 45C41.8 41 44.2 37 42 33.8C46.8 29 48.5 23 47.5 16.8C46.9 13 45.5 10.2 43.5 8Z" fill="var(--silver)"/>' +
      "</svg>"
    );
  }

  // Six lasting heroes of Lantern — real results only, no invented percentages
  var HEROES = [
    {
      id: "sable",
      name: "Sable",
      cls: "Smith",
      role: "Leader",
      level: 5,
      xpNote: "Level 5 reached — 1 skill choice open",
      model: "atelier/quill:high",
      delivered: 11,
      passRate: "10 of 11 first round",
      avgTime: "19 min",
      strengths: ["UI state & layout", "Keyboard focus", "Print styles"],
      where: "Building Weekly reading progress",
      whereHref: "quest.html?q=q14",
      choiceOpen: true,
      sigil:
        '<path d="M32 10L44 26L38 47L32 54L26 47L20 26Z" fill="#d41328"/>' +
        '<path d="M32 10L39 26L34 46L32 54Z" fill="#ff5b6c"/>' +
        '<path d="M16 25L32 18L48 25L44 29L32 24L20 29Z" fill="#e6eaf2"/>',
      tree: {
        root: { id: "r1", name: "Check 360 px and 390 px before Judge", desc: "Measures phone width and thumb reach before handing a quest to the Judge.", state: "learned" },
        tier2: [
          { id: "t2a", name: "Guard keyboard focus", desc: "Checks Tab order and Escape return across sheets and drawers.", state: "learned" },
          { id: "t2b", name: "Split state and styling tasks", desc: "Separates logic and CSS files so builders can work in parallel.", state: "learned" }
        ],
        tier3: [
          {
            id: "t3a",
            name: "Rebase before Judge",
            desc: "Takes in the latest main branch right before the Judge runs, so overlapping sync quests merge cleanly.",
            state: "open"
          },
          {
            id: "t3b",
            name: "Check 44 px tap targets",
            desc: "Verifies every interactive button and map sign meets 44 px height before tasks pass check.",
            state: "open"
          }
        ],
        tier4: [
          { id: "t4a", name: "Short-check on clean merge", desc: "Unlocks at Level 6 — runs a focused verification after a clean merge from main.", state: "locked" }
        ]
      }
    },
    {
      id: "kestrel",
      name: "Kestrel",
      cls: "Scout",
      role: "Builder",
      level: 4,
      xpNote: "40 pts to Level 5",
      model: "foundry/anvil:high",
      delivered: 9,
      passRate: "8 of 9 first round",
      avgTime: "14 min",
      strengths: ["Offline storage", "Sync merges", "Fast isolation"],
      where: "Waiting on your answer for Cross-tab bookmark sync",
      whereHref: "quest.html?q=q09",
      choiceOpen: false,
      sigil:
        '<path d="M12 20L32 13L52 20L37 32L46 52L32 42L18 52L27 32Z" fill="#d41328"/>' +
        '<path d="M32 13L52 20L37 32L32 26Z" fill="#ff5b6c"/>' +
        '<path d="M22 25H42L32 34Z" fill="#dde2eb"/>',
      tree: {
        root: { id: "kr1", name: "Read storage diffs first", desc: "Inspects saved state logs before editing sync code.", state: "learned" },
        tier2: [
          { id: "kt2a", name: "Conflict snapshot", desc: "Saves before/after timestamps whenever repairing sync.", state: "learned" },
          { id: "kt2b", name: "Offline test pass", desc: "Runs disconnected browser checks on every cache task.", state: "learned" }
        ],
        tier3: [
          { id: "kt3a", name: "Multi-tab replay test", desc: "Unlocks at Level 5 — tests two open tabs writing offline together.", state: "locked" }
        ],
        tier4: []
      }
    },
    {
      id: "bramble",
      name: "Bramble",
      cls: "Healer",
      role: "Builder",
      level: 4,
      xpNote: "25 pts to Level 5",
      model: "atelier/quill:high",
      delivered: 8,
      passRate: "8 of 8 first round",
      avgTime: "16 min",
      strengths: ["Judge repairs", "Zero-regression patches", "Accessibility"],
      where: "With Judge, round 2 on Long essay table of contents",
      whereHref: "quest.html?q=q15",
      choiceOpen: false,
      sigil:
        '<path d="M26 11H38V24H51V36H38V53H26V36H13V24H26Z" fill="#d41328"/>' +
        '<path d="M32 15L36 27L47 30L36 33L32 47L28 33L17 30L28 27Z" fill="#e6eaf2"/>',
      tree: {
        root: { id: "br1", name: "Minimal repair patch", desc: "Fixes Judge problems without touching unrelated files.", state: "learned" },
        tier2: [
          { id: "bt2a", name: "Regression test per repair", desc: "Adds a direct automated check for every repaired problem.", state: "learned" }
        ],
        tier3: [
          { id: "bt3a", name: "Batch independent repairs", desc: "Unlocks at Level 5 — fixes independent Judge problems in one pass.", state: "locked" }
        ],
        tier4: []
      }
    },
    {
      id: "vesper",
      name: "Vesper",
      cls: "Mason",
      role: "Builder",
      level: 3,
      xpNote: "Free for the next quest",
      model: "atelier/spark:medium",
      delivered: 6,
      passRate: "5 of 6 first round",
      avgTime: "21 min",
      strengths: ["Responsive grids", "Touch controls", "Light & dark parity"],
      where: "Free — starts One-hand font size dial on Go",
      whereHref: "index.html",
      choiceOpen: false,
      sigil:
        '<path d="M15 47L32 11L49 47H15Z" fill="#d41328"/>' +
        '<path d="M32 11L49 47H32Z" fill="#ff5b6c"/>' +
        '<path d="M22 39H42L38 47H26Z" fill="#dde2eb"/>' +
        '<path d="M32 21L36 31H28Z" fill="#08090c"/>',
      tree: {
        root: { id: "vr1", name: "Check light and dark contrast", desc: "Verifies 4.5:1 text contrast on both themes.", state: "learned" },
        tier2: [
          { id: "vt2a", name: "Thumb-zone layout", desc: "Places primary controls inside lower mobile reach.", state: "learned" }
        ],
        tier3: [
          { id: "vt3a", name: "Reduced-motion check", desc: "Unlocks at Level 4 — confirms zero motion when reduced motion is on.", state: "locked" }
        ],
        tier4: []
      }
    },
    {
      id: "cinder",
      name: "Cinder",
      cls: "Smith",
      role: "Builder",
      level: 2,
      xpNote: "55 pts to Level 3",
      model: "atelier/spark:medium",
      delivered: 4,
      passRate: "4 of 4 first round",
      avgTime: "18 min",
      strengths: ["SVG charts", "Print pagination", "Small diffs"],
      where: "Building Weekly reading progress",
      whereHref: "quest.html?q=q14",
      choiceOpen: false,
      sigil:
        '<path d="M32 9C41 20 47 28 47 37C47 46 40 53 32 53C24 53 17 46 17 37C17 28 23 20 32 9Z" fill="#d41328"/>' +
        '<path d="M32 23L39 37L32 48L25 37Z" fill="#e6eaf2"/>',
      tree: {
        root: { id: "cr1", name: "Pure-code SVG graphics", desc: "Draws sharp maps and charts without image files.", state: "learned" },
        tier2: [
          { id: "ct2a", name: "Print table pagination", desc: "Unlocks at Level 3 — keeps table headers intact across pages.", state: "locked" }
        ],
        tier3: [],
        tier4: []
      }
    },
    {
      id: "marrow",
      name: "Marrow",
      cls: "Scout",
      role: "Helper",
      level: 2,
      xpNote: "30 pts to Level 3",
      model: "atelier/reed:low",
      delivered: 5,
      passRate: "5 of 5 first round",
      avgTime: "9 min",
      strengths: ["Quick checks", "Plain copy", "Keyboard smoke tests"],
      where: "Building Keyboard shortcut hints",
      whereHref: "quest.html?q=q11",
      choiceOpen: false,
      sigil:
        '<path d="M16 14H48L38 32L48 50H16L26 32Z" fill="#d41328"/>' +
        '<path d="M32 14L40 32L32 50L24 32Z" fill="#e6eaf2"/>',
      tree: {
        root: { id: "mr1", name: "Fast smoke sweep", desc: "Runs type and route checks before the Judge starts.", state: "learned" },
        tier2: [
          { id: "mt2a", name: "Broken-link sweep", desc: "Unlocks at Level 3 — checks every link and anchor target.", state: "locked" }
        ],
        tier3: [],
        tier4: []
      }
    }
  ];

  function heroSigilSvg(heroId, size) {
    var h = HEROES.find(function (x) { return x.id === heroId; }) || HEROES[0];
    var s = size || 38;
    return (
      '<svg class="sigil-svg" width="' + s + '" height="' + s + '" viewBox="0 0 64 64" aria-hidden="true">' +
      '<path d="M7 5H57V34C57 47 45.5 55.5 32 61C18.5 55.5 7 47 7 34Z" fill="#08090c" stroke="#9aa3b2" stroke-width="2.4" stroke-linejoin="round"/>' +
      '<g transform="translate(8,6) scale(0.75)">' + h.sigil + "</g>" +
      "</svg>"
    );
  }

  var CAMPAIGNS = [
    { id: "print", name: "Reading & Print" },
    { id: "sync", name: "Sync & Offline" },
    { id: "touch", name: "Mobile Touch" }
  ];

  // Default 14-quest Lantern workspace
  // Note: Quests go live by themselves after the Judge passes (Q12 is already live — Moment of Victory!).
  // Only if workspace sets askBeforeLive=true (?askLive=1) does Q12 ask for "Put live".
  function makeDefaultQuests(askBeforeLive) {
    return [
      // Campaign 1: Reading & Print (5 quests)
      {
        id: "q01", n: 1, campaign: "print", title: "Clean reading typography", state: "live", needs: false,
        heroes: ["sable"],
        now: "Live on Lantern since Jun 10.",
        next: "Delivered — part of Reading & Print.",
        you: "Nothing to do.",
        brought: "Long essays hold a 66-character measure with clear headings across phone and desktop.",
        tryUrl: "https://lantern.example.invalid"
      },
      {
        id: "q05", n: 5, campaign: "print", title: "Saved highlights export", state: "live", needs: false,
        heroes: ["cinder"],
        now: "Live on Lantern since Jun 12.",
        next: "Delivered — feeds clean print export.",
        you: "Nothing to do.",
        brought: "Export any book's highlights as Markdown or printable HTML in one tap.",
        tryUrl: "https://lantern.example.invalid/export"
      },
      {
        id: "q12", n: 12, campaign: "print", title: "Print-ready shared notes",
        state: askBeforeLive ? "needs-live" : "live",
        needs: !!askBeforeLive,
        justWentLive: !askBeforeLive,
        heroes: ["bramble", "kestrel", "sable"],
        now: askBeforeLive
          ? "Judge passed. Waiting on you because this workspace asks before going live."
          : "It is live on lantern.example.invalid — went live automatically after Judge passed.",
        next: askBeforeLive
          ? "Goes live in about 20 seconds once you tap Put live."
          : "Relic saved in Trophy Hall. Next planned quest on this campaign is Margin notes for PDF.",
        you: askBeforeLive ? "Tap Put live to ship it now." : "Tap Try it to see the live print view.",
        brought: "Shared reading notes now print cleanly on A4 and Letter without clipping wide tables or losing headings.",
        tryUrl: "https://lantern.example.invalid/notes",
        commit: "9b4d12e"
      },
      {
        id: "q15", n: 15, campaign: "print", title: "Long essay table of contents", state: "judging", needs: false,
        heroes: ["bramble", "sable"],
        now: "Judge, round 2: 3 problems found, 1 repaired.",
        next: "Goes live automatically once the last 2 problems are repaired and re-tested.",
        you: "Optional: open the quest to answer problem 3.",
        round: 2,
        problems: [
          {
            id: "w1", n: 1, status: "repaired",
            title: "Print layout clipped wide tables past page 1",
            detail: "A 6-column reading table lost rows 19–24 off the right margin.",
            who: "kestrel",
            note: "Repaired by Kestrel (commit 8f31a2) and verified in print preview."
          },
          {
            id: "w2", n: 2, status: "repairing",
            title: "Focus ring vanished after closing the drawer on mobile",
            detail: "Pressing Escape inside the table of contents drawer dropped focus to the page body.",
            who: "sable",
            note: "Sable is repairing this automatically now (2 min)."
          },
          {
            id: "w3", n: 3, status: "needs",
            title: "Shared links strip custom headings",
            detail: "Copied links drop H1 and H2 formatting when pasted. Pick what Lantern should do:",
            who: "bramble",
            choices: ["Keep H1/H2 headings", "Use plain text"]
          }
        ]
      },
      {
        id: "q18", n: 18, campaign: "print", title: "Margin notes for PDF", state: "planned", needs: false,
        heroes: [],
        now: "Planned on Reading & Print.",
        next: "Starts automatically after Long essay table of contents goes live.",
        you: "Nothing to do."
      },

      // Campaign 2: Sync & Offline (5 quests)
      {
        id: "q03", n: 3, campaign: "sync", title: "Local cache index", state: "live", needs: false,
        heroes: ["kestrel"],
        now: "Live on Lantern since Jun 11.",
        next: "Delivered — powers offline page opens.",
        you: "Nothing to do.",
        brought: "Saved articles open in under 40 ms offline.",
        tryUrl: "https://lantern.example.invalid"
      },
      {
        id: "q14", n: 14, campaign: "sync", title: "Weekly reading progress", state: "building", needs: false,
        heroes: ["sable", "cinder"],
        now: "3 of 5 tasks are done; Sable and Cinder are building the last 2.",
        next: "Then the Judge tries the whole build, and it goes live by itself.",
        you: "Nothing to do.",
        tasks: [
          {
            n: 1, title: "Compute daily and weekly reading minutes from saved logs",
            state: "done", hero: "kestrel", time: "7 min",
            plain: "Totals group by local calendar week with offline entries included.",
            details: "Branch: ichor/q14-logs · src/stats.ts · Commit 31a8f0c"
          },
          {
            n: 2, title: "Render the seven-day bar chart in dark and light themes",
            state: "done", hero: "sable", time: "9 min",
            plain: "Bars and day markers clear 4.5:1 contrast at 360 px, 390 px and 1440 px.",
            details: "Branch: ichor/q14-chart · src/reading-chart.ts, src/style.css · Commit 7d2c11e"
          },
          {
            n: 3, title: "Verify reduced-motion transitions and empty first-week state",
            state: "done", hero: "marrow", time: "5 min",
            plain: "Empty weeks show a clear prompt and reduced motion stops all bar transitions.",
            details: "Branch: ichor/q14-empty · tests/progress-empty.test.ts · Commit 4c9011a"
          },
          {
            n: 4, title: "Allow stepping across days with keyboard arrow keys",
            state: "building", hero: "sable", time: "Running · 6 min",
            plain: "Sable is wiring Left/Right arrow focus and spoken minute totals.",
            details: "Branch: ichor/q14-keys · src/reading-chart.ts · Server north · atelier/quill:high"
          },
          {
            n: 5, title: "Fit weekly goal summary above the chart on narrow phones",
            state: "building", hero: "cinder", time: "Running · 4 min",
            plain: "Cinder is testing 360 px and 390 px widths with long numbers.",
            details: "Branch: ichor/q14-mobile · src/progress-card.ts · Server west · atelier/spark:medium"
          }
        ]
      },
      {
        id: "q09", n: 9, campaign: "sync", title: "Cross-tab bookmark sync", state: "stuck", needs: true,
        heroes: ["kestrel"],
        now: "Stuck: two tabs edited the same bookmark while offline.",
        next: "Kestrel resumes right away once you pick the rule, and Quest 16 unblocks.",
        you: "Choose which edit wins.",
        choices: [
          { label: "Keep newest edit", reply: "Newest edit wins. Kestrel resumed sync repair." },
          { label: "Keep both copies", reply: "Both bookmarks kept. Kestrel resumed sync repair." }
        ]
      },
      {
        id: "q16", n: 16, campaign: "sync", title: "Conflict-free offline queue", state: "waiting", needs: false,
        blockedBy: "q09",
        heroes: [],
        now: "Waiting for Cross-tab bookmark sync (shares sync.ts).",
        next: "Starts from main automatically once Quest 9 clears.",
        you: "Answer Quest 9 to unblock this."
      },
      {
        id: "q19", n: 19, campaign: "sync", title: "Background delta sync", state: "planned", needs: false,
        heroes: [],
        now: "Planned on Sync & Offline.",
        next: "Starts after Conflict-free offline queue goes live.",
        you: "Nothing to do."
      },

      // Campaign 3: Mobile Touch (2 quests)
      {
        id: "q07", n: 7, campaign: "touch", title: "Bottom thumb bar", state: "live", needs: false,
        heroes: ["vesper"],
        now: "Live on Lantern since Jun 13.",
        next: "Delivered — all main phone moves sit in thumb reach.",
        you: "Nothing to do.",
        brought: "Every main mobile control sits within natural thumb reach at 48 px height.",
        tryUrl: "https://lantern.example.invalid"
      },
      {
        id: "q17", n: 17, campaign: "touch", title: "One-hand font size dial", state: "needs-plan", needs: true,
        heroes: ["vesper"],
        now: "Plan ready from Sable: 3 tasks (~16 min). Touches reader.css and controls.ts.",
        next: "Builders start right away when you press Go.",
        you: "Press Go to start."
      },

      // Solo quests (no campaign)
      {
        id: "q04", n: 4, campaign: null, title: "Dark contrast audit", state: "live", needs: false,
        heroes: ["vesper"],
        now: "Live on Lantern since Jun 9.",
        next: "Delivered.",
        you: "Nothing to do.",
        brought: "Raised every caption and badge past 4.5:1 contrast in dark and light modes.",
        tryUrl: "https://lantern.example.invalid"
      },
      {
        id: "q11", n: 11, campaign: null, title: "Keyboard shortcut hints", state: "building", needs: false,
        heroes: ["marrow"],
        now: "Marrow is finishing the shortcut overlay check.",
        next: "Judge checks it (~2 min), then it goes live by itself.",
        you: "Nothing to do."
      }
    ];
  }

  // Hidden test-mode dataset builder (?test=1&preset=0|1|3|14|60|camp20|long)
  function buildPreset(preset, askBeforeLive) {
    if (preset === "0") return { campaigns: [], quests: [] };
    if (preset === "1") {
      return {
        campaigns: [{ id: "print", name: "Reading & Print" }],
        quests: [makeDefaultQuests(false)[6]] // Weekly reading progress
      };
    }
    if (preset === "3") {
      var d = makeDefaultQuests(askBeforeLive);
      return {
        campaigns: CAMPAIGNS.slice(0, 2),
        quests: [d[0], d[6], d[7]] // 1 live, 1 building, 1 stuck
      };
    }
    if (preset === "camp20") {
      var list20 = [];
      for (var i = 1; i <= 20; i++) {
        var st = i <= 11 ? "live" : i <= 14 ? "building" : i === 15 ? "stuck" : "planned";
        list20.push({
          id: "c20-" + i, n: i, campaign: "print",
          title: i === 15 ? "Cross-tab bookmark sync conflict" : i <= 14 ? "Print pagination step " + i : "Planned step " + i,
          state: st, needs: i === 15,
          heroes: st === "building" || st === "stuck" ? ["sable"] : [],
          now: st === "live" ? "Live on Lantern." : st === "stuck" ? "Stuck on offline merge rule." : st === "building" ? "Building step " + i + "." : "Planned.",
          next: "Next step in campaign.",
          you: st === "stuck" ? "Choose which edit wins." : "Nothing to do.",
          choices: st === "stuck" ? [{ label: "Keep newest edit", reply: "Resumed." }, { label: "Keep both", reply: "Resumed." }] : undefined
        });
      }
      return { campaigns: [{ id: "print", name: "Reading & Print (20 quests)" }], quests: list20 };
    }
    if (preset === "long") {
      return {
        campaigns: CAMPAIGNS.slice(0, 2),
        quests: [
          {
            id: "ql1", n: 1, campaign: "print", state: "building", needs: false, heroes: ["sable"],
            title: "Automatically preserve offline highlight annotations across disconnected editing sessions",
            now: "2 of 3 tasks done.", next: "Judge checks next.", you: "Nothing to do."
          },
          {
            id: "ql2", n: 2, campaign: "print", state: "stuck", needs: true, heroes: ["kestrel"],
            title: "Resolve simultaneous cross-tab bookmark edits without silently dropping margin comments",
            now: "Stuck on conflict rule.", next: "Resumes after choice.", you: "Choose which edit wins.",
            choices: [{ label: "Keep newest edit", reply: "Resumed." }, { label: "Keep both copies", reply: "Resumed." }]
          },
          {
            id: "ql3", n: 3, campaign: "sync", state: "judging", needs: false, heroes: ["bramble"],
            title: "Render printable A4 and Letter reading packets with repeating table headers",
            now: "Judge, round 2: 3 problems found, 1 repaired.", next: "Goes live automatically once repaired.", you: "Nothing to do."
          },
          {
            id: "ql4", n: 4, campaign: "sync", state: "needs-plan", needs: true, heroes: ["vesper"],
            title: "One-handed thumb-reachable typography and contrast controls for narrow phones",
            now: "Plan ready: 3 tasks.", next: "Starts on Go.", you: "Press Go to start."
          }
        ]
      };
    }
    if (preset === "60") {
      var camps60 = [
        { id: "print", name: "Reading & Print" },
        { id: "sync", name: "Sync & Offline" },
        { id: "touch", name: "Mobile Touch" },
        { id: "search", name: "Search & Index" },
        { id: "share", name: "Export & Share" }
      ];
      var base = makeDefaultQuests(askBeforeLive);
      var q60 = base.slice();
      var extraTitles = [
        "Compress highlight thumbnails", "Pin books above archive", "Restore scroll position",
        "Fast jump to last page", "Deduplicate imported notes", "Keep footnotes in margins",
        "Tag cleanup for shelves", "Warn before empty delete", "Weekly JSON backup",
        "Search inside single book", "Trim pasted whitespace", "Right-to-left quote layout",
        "Remember shelf sort order", "Compact reading summary", "Offline queue badge",
        "Preserve unsent note draft", "Skip blank lines on paste", "Focus ring on shelf cards",
        "Print page-count footer", "Export shelf as markdown", "Undo after archiving",
        "Sort highlights by chapter", "Restore folded folders", "Merge duplicate authors"
      ];
      for (var k = 0; k < 46; k++) {
        var num = 20 + k;
        var cid = k < 40 ? camps60[k % 5].id : null;
        var st60 = k < 28 ? "live" : k < 31 ? "building" : "planned";
        q60.push({
          id: "q" + num, n: num, campaign: cid,
          title: extraTitles[k % extraTitles.length],
          state: st60, needs: false,
          heroes: st60 === "building" ? ["cinder"] : [],
          now: st60 === "live" ? "Live on Lantern." : st60 === "building" ? "Builder working on task 2 of 3." : "Planned.",
          next: st60 === "live" ? "Delivered." : "Judge tries the whole once built.",
          you: "Nothing to do."
        });
      }
      // Put live ones earlier in each campaign so leading live folding activates naturally
      q60.sort(function (a, b) {
        var ord = function (s) { return s === "live" ? 0 : s === "building" || s === "judging" ? 1 : s === "stuck" || s === "needs-plan" || s === "needs-live" ? 2 : 3; };
        return ord(a.state) - ord(b.state);
      });
      return { campaigns: camps60, quests: q60 };
    }
    return { campaigns: CAMPAIGNS, quests: makeDefaultQuests(askBeforeLive) };
  }

  var RELICS = [
    {
      id: "rel-12", qn: 12, title: "Print-ready shared notes", campaign: "Reading & Print",
      brought: "Shared reading notes print cleanly on A4 and Letter without clipping wide tables or losing headings.",
      builders: ["bramble", "kestrel", "sable"], when: "Just now", commit: "9b4d12e", liveUrl: "lantern.example.invalid/notes",
      fresh: true,
      glyph:
        '<polygon points="32,8 54,24 46,54 18,54 10,24" fill="#d41328"/>' +
        '<polygon points="32,16 44,28 32,46 20,28" fill="#f0f2f7"/>' +
        '<circle cx="32" cy="29" r="4" fill="#d41328"/>'
    },
    {
      id: "rel-07", qn: 7, title: "Bottom thumb bar", campaign: "Mobile Touch",
      brought: "Every main mobile control sits within natural thumb reach at 48 px height.",
      builders: ["vesper", "sable"], when: "Yesterday", commit: "d84e19c", liveUrl: "lantern.example.invalid",
      glyph:
        '<path d="M12 40H52V50H12Z" fill="#d41328"/>' +
        '<path d="M18 14L32 8L46 14L32 34Z" fill="#e6eaf2"/>' +
        '<path d="M24 44H40" stroke="#ffffff" stroke-width="2.2"/>'
    },
    {
      id: "rel-05", qn: 5, title: "Saved highlights export", campaign: "Reading & Print",
      brought: "Export any book's highlights as Markdown or printable HTML in one tap.",
      builders: ["cinder", "kestrel"], when: "2 days ago", commit: "a91c04b", liveUrl: "lantern.example.invalid/export",
      glyph:
        '<path d="M18 10H46V48L32 56L18 48Z" fill="#d41328"/>' +
        '<path d="M25 22H39M25 30H39M25 38H34" stroke="#f0f2f7" stroke-width="2.4" stroke-linecap="square"/>'
    },
    {
      id: "rel-03", qn: 3, title: "Local cache index", campaign: "Sync & Offline",
      brought: "Saved articles open in under 40 ms offline with zero spinner flicker.",
      builders: ["kestrel"], when: "3 days ago", commit: "7c2f81a", liveUrl: "lantern.example.invalid",
      glyph:
        '<path d="M32 8L54 20V44L32 56L10 44V20Z" fill="none" stroke="#a7b0c2" stroke-width="2.4"/>' +
        '<path d="M32 16L46 24V40L32 48L18 40V24Z" fill="#d41328"/>' +
        '<path d="M32 24L38 32L32 40L26 32Z" fill="#f0f2f7"/>'
    },
    {
      id: "rel-01", qn: 1, title: "Clean reading typography", campaign: "Reading & Print",
      brought: "Long essays hold a 66-character measure with clear headings across phone and desktop.",
      builders: ["sable", "marrow"], when: "5 days ago", commit: "4e0a31d", liveUrl: "lantern.example.invalid",
      glyph:
        '<path d="M14 14H50V22H36V52H28V22H14Z" fill="#e6eaf2"/>' +
        '<path d="M32 34L44 46L32 56L20 46Z" fill="#d41328"/>'
    },
    {
      id: "rel-04", qn: 4, title: "Dark contrast audit", campaign: "Solo",
      brought: "Raised every caption and badge past 4.5:1 contrast in dark and light modes.",
      builders: ["vesper", "bramble"], when: "6 days ago", commit: "2b8d55e", liveUrl: "lantern.example.invalid",
      glyph:
        '<circle cx="32" cy="32" r="20" fill="none" stroke="#a7b0c2" stroke-width="2.2"/>' +
        '<path d="M32 12A20 20 0 0 1 32 52Z" fill="#d41328"/>' +
        '<path d="M32 22L38 32L32 42L26 32Z" fill="#f0f2f7"/>'
    }
  ];

  var STORE_KEY = "ichor-game-final-v1";

  function loadState() {
    var params = new URLSearchParams(location.search);
    var preset = params.get("preset");
    var askLive = params.get("askLive") === "1";

    if (preset && preset !== "14") {
      var built = buildPreset(preset, askLive);
      return {
        campaigns: built.campaigns,
        quests: built.quests,
        askBeforeLive: askLive,
        sableSkill: null,
        q15Answer: null,
        chat: [
          { from: "god", who: "Lantern", time: "09:12", text: "Print-ready shared notes passed the Judge and went live on lantern.example.invalid." },
          { from: "god", who: "Lantern", time: "09:34", text: "Cross-tab bookmark sync hit an offline two-tab edit conflict. Tap Answer to pick the rule." }
        ]
      };
    }

    try {
      var raw = sessionStorage.getItem(STORE_KEY);
      if (raw && !askLive) return JSON.parse(raw);
    } catch (e) {}

    return {
      campaigns: JSON.parse(JSON.stringify(CAMPAIGNS)),
      quests: makeDefaultQuests(askLive),
      askBeforeLive: askLive,
      sableSkill: null,
      q15Answer: null,
      chat: [
        { from: "god", who: "Lantern", time: "09:12", text: "Print-ready shared notes passed the Judge and went live on lantern.example.invalid." },
        { from: "me", who: "You", time: "09:18", text: "Keep weekly reading progress moving, and ask me if bookmark sync conflicts." },
        { from: "god", who: "Lantern", time: "09:34", text: "Cross-tab bookmark sync hit an offline edit conflict in sync.ts. Pick which edit wins and Kestrel will finish." }
      ]
    };
  }

  function saveState(st) {
    var params = new URLSearchParams(location.search);
    if (params.get("preset") && params.get("preset") !== "14") return;
    try { sessionStorage.setItem(STORE_KEY, JSON.stringify(st)); } catch (e) {}
  }

  function resetState() {
    try { sessionStorage.removeItem(STORE_KEY); } catch (e) {}
    return loadState();
  }

  window.GAME_DATA = {
    HEROES: HEROES,
    CAMPAIGNS: CAMPAIGNS,
    RELICS: RELICS,
    ichorMarkSvg: ichorMarkSvg,
    heroSigilSvg: heroSigilSvg,
    buildPreset: buildPreset,
    loadState: loadState,
    saveState: saveState,
    resetState: resetState
  };
})();
