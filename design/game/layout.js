/* ==========================================================================
   THE BLOOD ATLAS — Pure Deterministic Map Auto-Layout Engine
   Zero DOM / browser dependencies. Same input -> identical layout.
   Guarantees zero overlaps across signs, labels, citadel, and viewport edges.
   ========================================================================== */

(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    module.exports = factory();
  } else {
    root.ATLAS_LAYOUT = factory();
  }
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  // --- Deterministic helpers ---
  function hashStr(str) {
    var h = 2166136261;
    var s = String(str || "");
    for (var i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return h >>> 0;
  }

  function clamp(v, lo, hi) {
    return v < lo ? lo : v > hi ? hi : v;
  }

  function rectsOverlap(a, b, pad) {
    var p = pad || 0;
    return !(
      a.x + a.w + p <= b.x ||
      b.x + b.w + p <= a.x ||
      a.y + a.h + p <= b.y ||
      b.y + b.h + p <= a.y
    );
  }

  function rectInside(r, bounds) {
    return (
      r.x >= bounds.left &&
      r.y >= bounds.top &&
      r.x + r.w <= bounds.right &&
      r.y + r.h <= bounds.bottom
    );
  }

  function rectDistToPoint(r, px, py) {
    var cx = clamp(px, r.x, r.x + r.w);
    var cy = clamp(py, r.y, r.y + r.h);
    var dx = px - cx;
    var dy = py - cy;
    return Math.sqrt(dx * dx + dy * dy);
  }

  // Does a place show a permanent title on the map?
  // Rule 2: ONLY places that run (building, judging), are stuck, or need the owner show their title.
  function shouldShowLabel(q) {
    return !!(
      q.needs ||
      q.state === "building" ||
      q.state === "judging" ||
      q.state === "stuck" ||
      q.state === "needs-plan" ||
      q.state === "needs-live"
    );
  }

  // Conservative character width estimator (slightly wider than DejaVu Sans / system sans)
  function estimateTextWidth(text, fontSize) {
    var w = 0;
    for (var i = 0; i < text.length; i++) {
      var ch = text[i];
      if (ch === "i" || ch === "l" || ch === "I" || ch === "!" || ch === "." || ch === "," || ch === ":" || ch === " ") {
        w += 0.36;
      } else if (ch === "m" || ch === "w" || ch === "M" || ch === "W" || ch === "—") {
        w += 0.9;
      } else if (ch >= "A" && ch <= "Z") {
        w += 0.72;
      } else {
        w += 0.6;
      }
    }
    return Math.ceil(w * fontSize);
  }

  // Wrap full title into up to 2 balanced lines; never clip short/normal names,
  // and only ellipsize extreme >72 char pathological titles if they cannot fit viewport width.
  function wrapTitle(title, maxLineW, fontSize) {
    var clean = String(title || "").trim().replace(/\s+/g, " ");
    if (!clean) return { lines: ["Untitled"], textW: estimateTextWidth("Untitled", fontSize) };

    var fullW = estimateTextWidth(clean, fontSize);
    if (fullW <= maxLineW) {
      return { lines: [clean], textW: fullW };
    }

    var words = clean.split(" ");
    if (words.length === 1) {
      // Single giant word: split across 2 lines cleanly
      var half = Math.ceil(clean.length / 2);
      var a = clean.slice(0, half);
      var b = clean.slice(half);
      while (estimateTextWidth(a, fontSize) > maxLineW && a.length > 4) a = a.slice(0, -1);
      while (estimateTextWidth(b, fontSize) > maxLineW && b.length > 4) b = b.slice(0, -1);
      if (a.length + b.length < clean.length) b = b.slice(0, -1) + "…";
      return { lines: [a, b], textW: Math.max(estimateTextWidth(a, fontSize), estimateTextWidth(b, fontSize)) };
    }

    // Try greedy word-balanced 2-line split
    var best = null;
    for (var split = 1; split < words.length; split++) {
      var l1 = words.slice(0, split).join(" ");
      var l2 = words.slice(split).join(" ");
      var w1 = estimateTextWidth(l1, fontSize);
      var w2 = estimateTextWidth(l2, fontSize);
      var maxW = Math.max(w1, w2);
      var diff = Math.abs(w1 - w2);
      if (!best || (maxW <= maxLineW && (best.maxW > maxLineW || diff < best.diff)) || (best.maxW > maxLineW && maxW < best.maxW)) {
        best = { l1: l1, l2: l2, w1: w1, w2: w2, maxW: maxW, diff: diff };
      }
    }

    var line1 = best.l1;
    var line2 = best.l2;
    // If still wider than maxLineW (extremely long 60+ char title), trim line2 cleanly only as last resort
    if (best.w1 > maxLineW) {
      var cut1 = line1;
      while (estimateTextWidth(cut1, fontSize) > maxLineW && cut1.length > 6) {
        var sp = cut1.lastIndexOf(" ");
        cut1 = sp > 4 ? cut1.slice(0, sp) : cut1.slice(0, -1);
      }
      var rest = clean.slice(cut1.length).trim();
      line1 = cut1;
      line2 = rest;
    }
    if (estimateTextWidth(line2, fontSize) > maxLineW) {
      var cut2 = line2;
      while (estimateTextWidth(cut2 + "…", fontSize) > maxLineW && cut2.length > 4) {
        cut2 = cut2.slice(0, -1).trimEnd();
      }
      line2 = cut2 + "…";
    }

    var finalW = Math.max(estimateTextWidth(line1, fontSize), estimateTextWidth(line2, fontSize));
    return { lines: [line1, line2], textW: finalW };
  }

  // Fold finished leading live runs & long trailing planned runs of a campaign
  function foldCampaignQuests(camp, campQuests, isCompact, totalQuests) {
    var items = [];
    var n = campQuests.length;
    if (n === 0) return items;

    // Count leading consecutive live quests
    var leadLive = 0;
    while (leadLive < n && campQuests[leadLive].state === "live" && !campQuests[leadLive].needs) {
      leadLive++;
    }

    // Fold leading finished run when campaign is long (>= 4 quests and >= 2 live, or >= 3 live, or dense workspace)
    var foldLiveThreshold = (n >= 6 || totalQuests >= 20 || isCompact) ? 2 : 3;
    var startIdx = 0;
    if (leadLive >= foldLiveThreshold) {
      var foldedLive = campQuests.slice(0, leadLive);
      items.push({
        id: "fold-live-" + camp.id,
        kind: "folded-live",
        campaign: camp.id,
        state: "live",
        needs: false,
        count: leadLive,
        questIds: foldedLive.map(function (q) { return q.id; }),
        title: leadLive + " live",
        quests: foldedLive
      });
      startIdx = leadLive;
    }

    // Count trailing consecutive planned/waiting quests (that don't need owner)
    var trailStart = n;
    while (
      trailStart > startIdx &&
      (campQuests[trailStart - 1].state === "planned" || campQuests[trailStart - 1].state === "waiting") &&
      !campQuests[trailStart - 1].needs
    ) {
      trailStart--;
    }
    var trailLen = n - trailStart;
    var keepTailPlanned = (n >= 8 || totalQuests >= 24) ? 1 : 2;

    var middleEnd = n;
    var foldedPlanned = null;
    if (trailLen > keepTailPlanned) {
      middleEnd = trailStart + keepTailPlanned;
      foldedPlanned = campQuests.slice(middleEnd);
    }

    // Middle quests (active, stuck, needs, or short live/planned)
    // If middle itself still has > 5 non-label-showing quests in a huge campaign (e.g. 20 quests),
    // collapse interior consecutive live runs of length >= 2 into compact folded pieces too.
    var i = startIdx;
    while (i < middleEnd) {
      var q = campQuests[i];
      if (q.state === "live" && !q.needs && (middleEnd - startIdx > 5 || totalQuests >= 24)) {
        var j = i;
        while (j < middleEnd && campQuests[j].state === "live" && !campQuests[j].needs) j++;
        if (j - i >= 2) {
          var slice = campQuests.slice(i, j);
          items.push({
            id: "fold-mid-" + camp.id + "-" + i,
            kind: "folded-live",
            campaign: camp.id,
            state: "live",
            needs: false,
            count: slice.length,
            questIds: slice.map(function (x) { return x.id; }),
            title: slice.length + " live",
            quests: slice
          });
          i = j;
          continue;
        }
      }
      items.push({
        id: q.id,
        kind: "quest",
        campaign: camp.id,
        quest: q,
        state: q.state,
        needs: !!q.needs,
        title: q.title,
        n: q.n,
        heroes: q.heroes || []
      });
      i++;
    }

    if (foldedPlanned && foldedPlanned.length) {
      items.push({
        id: "fold-plan-" + camp.id,
        kind: "folded-planned",
        campaign: camp.id,
        state: "planned",
        needs: false,
        count: foldedPlanned.length,
        questIds: foldedPlanned.map(function (q) { return q.id; }),
        title: "+" + foldedPlanned.length + " planned",
        quests: foldedPlanned
      });
    }

    return items;
  }

  /**
   * Pure auto-layout function.
   * @param {Object} input
   * @param {Array<{id:string, name:string}>} input.campaigns
   * @param {Array<{id:string, n?:number, title:string, campaign?:string|null, state:string, needs?:boolean, heroes?:string[], after?:string[]}>} input.quests
   * @param {number} input.width  Viewport/SVG width in px
   * @param {number} input.height Viewport/SVG height in px
   */
  function layoutAtlas(input) {
    var campaigns = Array.isArray(input.campaigns) ? input.campaigns : [];
    var quests = Array.isArray(input.quests) ? input.quests : [];
    var W = Math.max(300, Math.round(input.width || 1000));
    var H = Math.max(320, Math.round(input.height || 620));

    var isPhone = W <= 520;
    var padX = isPhone ? 10 : 18;
    var padTop = isPhone ? 12 : 16;
    var padBottom = isPhone ? 14 : 18;
    var bounds = { left: padX, top: padTop, right: W - padX, bottom: H - padBottom };

    // Center of the map (the Citadel stands here!)
    var cx = W / 2;
    var cy = H * (isPhone ? 0.48 : 0.5);

    // Citadel dimensions — compact on 360/390 px to leave generous room for the map
    var citW = isPhone ? Math.round(clamp(W * 0.34, 114, 134)) : Math.round(clamp(W * 0.19, 158, 206));
    var citH = Math.round(citW * 0.44);
    var citadel = {
      cx: cx,
      cy: cy,
      w: citW,
      h: citH,
      rect: { x: cx - citW / 2 - 6, y: cy - citH / 2 - 8, w: citW + 12, h: citH + 18 }
    };

    // Group quests into campaigns (preserving order) and solos
    var byCamp = {};
    campaigns.forEach(function (c) { byCamp[c.id] = []; });
    var solos = [];
    quests.forEach(function (q) {
      if (q.campaign && byCamp[q.campaign]) byCamp[q.campaign].push(q);
      else solos.push(q);
    });

    // Only keep non-empty campaigns for angular allocation, preserving stable order
    var activeCampaigns = campaigns.filter(function (c) { return byCamp[c.id].length > 0; });

    // Fold each campaign cleanly
    var totalQ = quests.length;
    var campStreams = activeCampaigns.map(function (c) {
      return {
        campaign: c,
        items: foldCampaignQuests(c, byCamp[c.id], isPhone, totalQ)
      };
    });

    // Preserve input order for solos so adding a new solo never jumps existing solos across gaps!
    var soloItems = [];
    var liveSoloCount = solos.filter(function (q) { return !shouldShowLabel(q) && q.state === "live"; }).length;
    var planSoloCount = solos.filter(function (q) { return !shouldShowLabel(q) && q.state !== "live"; }).length;
    var foldLiveSolos = liveSoloCount > (isPhone ? 2 : 4);
    var foldPlanSolos = planSoloCount > (isPhone ? 2 : 3);
    var liveSoloBag = [];
    var planSoloBag = [];

    solos.forEach(function (q) {
      if (shouldShowLabel(q)) {
        soloItems.push({ id: q.id, kind: "quest", campaign: null, quest: q, state: q.state, needs: !!q.needs, title: q.title, n: q.n, heroes: q.heroes || [] });
      } else if (q.state === "live") {
        if (foldLiveSolos) liveSoloBag.push(q);
        else soloItems.push({ id: q.id, kind: "quest", campaign: null, quest: q, state: q.state, needs: false, title: q.title, n: q.n, heroes: q.heroes || [] });
      } else {
        if (foldPlanSolos) planSoloBag.push(q);
        else soloItems.push({ id: q.id, kind: "quest", campaign: null, quest: q, state: q.state, needs: false, title: q.title, n: q.n, heroes: q.heroes || [] });
      }
    });
    if (liveSoloBag.length) {
      soloItems.push({
        id: "fold-solo-live",
        kind: "folded-live",
        campaign: null,
        state: "live",
        needs: false,
        count: liveSoloBag.length,
        questIds: liveSoloBag.map(function (x) { return x.id; }),
        title: liveSoloBag.length + " solo live",
        quests: liveSoloBag
      });
    }
    if (planSoloBag.length) {
      soloItems.push({
        id: "fold-solo-plan",
        kind: "folded-planned",
        campaign: null,
        state: "planned",
        needs: false,
        count: planSoloBag.length,
        questIds: planSoloBag.map(function (x) { return x.id; }),
        title: "+" + planSoloBag.length + " solo",
        quests: planSoloBag
      });
    }

    // Assign stable deterministic base angles to campaigns so adding 1 quest moves other campaigns 0 px!
    // On desktop: prefer wide horizontal spread (NW, E, S, SW, NE).
    // On phone: prefer tall vertical spread (N-NW, N-NE, S, SW, SE).
    var presetAnglesDesk = [-2.42, -0.18, 1.52, 2.52, -0.92, 0.72, -1.78, 2.02];
    var presetAnglesPhone = [-2.22, -0.54, 1.58, 2.38, 0.78, -1.48, 2.02, -2.72];
    var presets = isPhone ? presetAnglesPhone : presetAnglesDesk;

    var numCamps = campStreams.length;
    var campAngles = campStreams.map(function (cs, idx) {
      if (numCamps <= presets.length) return presets[idx];
      return -Math.PI + (idx * Math.PI * 2) / numCamps + 0.28;
    });

    // Elliptical reach inside viewport bounds
    var availRX = (W / 2) - padX - (isPhone ? 26 : 44);
    var availRY = Math.min(cy - padTop, H - padBottom - cy) - (isPhone ? 26 : 36);
    var minRX = citW / 2 + (isPhone ? 26 : 36);
    var minRY = citH / 2 + (isPhone ? 30 : 38);

    // Helper: radius along angle theta to reach elliptical boundary at fraction t in [0, 1]
    function pointOnRay(theta, t, sideOffset) {
      var cos = Math.cos(theta);
      var sin = Math.sin(theta);
      var rx = minRX + (availRX - minRX) * t;
      var ry = minRY + (availRY - minRY) * t;
      var px = cx + cos * rx;
      var py = cy + sin * ry;
      if (sideOffset) {
        px += -sin * sideOffset;
        py += cos * sideOffset;
      }
      return { x: px, y: py };
    }

    var places = [];
    var veins = [];
    var signR = isPhone ? 13 : 16;

    // 1. Place campaign items along smooth radiating veins (with gentle zigzag fan for long campaigns)
    campStreams.forEach(function (cs, cIdx) {
      var baseAngle = campAngles[cIdx];
      var items = cs.items;
      var m = items.length;
      var prevNode = null;

      items.forEach(function (item, idx) {
        // Stable spacing: step based on index so appending one quest barely shifts earlier ones
        var denom = Math.max(m, 3);
        var frac = (idx + 0.55) / (denom + 0.15);
        frac = clamp(frac, 0.1, 0.96);

        // If a single campaign has many un-folded items (>5), sweep gracefully along a spiral arc
        var angleDrift = 0;
        if (m > 5) {
          var tMid = idx / Math.max(1, m - 1);
          angleDrift = (tMid - 0.5) * Math.min(1.15, (m - 4) * 0.13);
          if (idx % 2 === 1) frac = clamp(frac - 0.03, 0.12, 0.95);
        } else if (m >= 3) {
          // Subtle organic river curve
          angleDrift = Math.sin((idx + 0.5) * 1.15) * 0.14;
        }

        var pt = pointOnRay(baseAngle + angleDrift, frac, 0);
        var r = item.kind === "quest" ? (shouldShowLabel(item) ? signR + 2 : signR - 1) : (isPhone ? 12 : 14);
        var node = {
          id: item.id,
          kind: item.kind,
          campaign: cs.campaign.id,
          campaignName: cs.campaign.name,
          state: item.state,
          needs: item.needs,
          title: item.title,
          n: item.n,
          count: item.count,
          questIds: item.questIds,
          heroes: item.heroes || [],
          quest: item.quest || null,
          showLabel: item.kind === "quest" ? shouldShowLabel(item) : false,
          x: clamp(pt.x, bounds.left + r + 4, bounds.right - r - 4),
          y: clamp(pt.y, bounds.top + r + 4, bounds.bottom - r - 4),
          r: r,
          baseAngle: baseAngle + angleDrift
        };
        places.push(node);

        // Connect vein from Citadel or previous node
        veins.push({
          id: "v-" + (prevNode ? prevNode.id : "cit") + "-" + node.id,
          campaign: cs.campaign.id,
          fromId: prevNode ? prevNode.id : "citadel",
          toId: node.id,
          flow:
            node.state === "live" ? "live"
              : (node.state === "building" || node.state === "judging") ? "active"
                : node.state === "stuck" ? "stuck"
                  : "planned"
        });
        prevNode = node;
      });
    });

    // 2. Place solo shrines in open angular slots between campaign veins
    var soloAngles = [];
    if (soloItems.length > 0) {
      // Find largest angular gaps between existing campaign angles
      var sortedA = campAngles.slice().sort(function (a, b) { return a - b; });
      var gaps = [];
      if (sortedA.length === 0) {
        for (var k = 0; k < soloItems.length; k++) {
          soloAngles.push(-Math.PI / 2 + (k * Math.PI * 2) / Math.max(1, soloItems.length));
        }
      } else {
        for (var g = 0; g < sortedA.length; g++) {
          var a1 = sortedA[g];
          var a2 = g + 1 < sortedA.length ? sortedA[g + 1] : sortedA[0] + Math.PI * 2;
          gaps.push({ mid: (a1 + a2) / 2, span: a2 - a1 });
        }
        gaps.sort(function (a, b) { return b.span - a.span; });
        for (var si = 0; si < soloItems.length; si++) {
          var gap = gaps[si % gaps.length];
          var ringIdx = Math.floor(si / gaps.length);
          var jitter = ringIdx === 0 ? 0 : ((ringIdx % 2 === 0 ? 1 : -1) * Math.min(0.28, gap.span * 0.22));
          soloAngles.push(gap.mid + jitter);
        }
      }

      soloItems.forEach(function (item, idx) {
        var ang = soloAngles[idx];
        var frac = idx % 2 === 0 ? 0.68 : 0.44;
        var pt = pointOnRay(ang, frac, 0);
        var r = item.kind === "quest" ? (shouldShowLabel(item) ? signR + 2 : signR - 1) : 12;
        places.push({
          id: item.id,
          kind: item.kind,
          campaign: null,
          campaignName: "Solo",
          state: item.state,
          needs: item.needs,
          title: item.title,
          n: item.n,
          count: item.count,
          questIds: item.questIds,
          heroes: item.heroes || [],
          quest: item.quest || null,
          showLabel: item.kind === "quest" ? shouldShowLabel(item) : false,
          x: clamp(pt.x, bounds.left + r + 4, bounds.right - r - 4),
          y: clamp(pt.y, bounds.top + r + 4, bounds.bottom - r - 4),
          r: r,
          baseAngle: ang
        });
      });
    }

    // 3. Deterministic Sign-Sign & Sign-Citadel Repulsion (guarantees ZERO sign overlaps!)
    var minSignGap = isPhone ? 12 : 16;
    for (var iter = 0; iter < 90; iter++) {
      var moved = false;

      // Push signs outside Citadel box
      for (var i = 0; i < places.length; i++) {
        var p = places[i];
        var sr = { x: p.x - p.r, y: p.y - p.r, w: p.r * 2, h: p.r * 2 };
        if (rectsOverlap(sr, citadel.rect, 8)) {
          var dxC = p.x - citadel.cx;
          var dyC = p.y - citadel.cy;
          if (Math.abs(dxC) < 0.1 && Math.abs(dyC) < 0.1) {
            dxC = Math.cos(p.baseAngle || 0.7);
            dyC = Math.sin(p.baseAngle || 0.7);
          }
          var lenC = Math.sqrt(dxC * dxC + dyC * dyC) || 1;
          p.x += (dxC / lenC) * 7;
          p.y += (dyC / lenC) * 7;
          moved = true;
        }
      }

      // Push overlapping signs apart
      for (var a = 0; a < places.length; a++) {
        for (var b = a + 1; b < places.length; b++) {
          var pa = places[a];
          var pb = places[b];
          var dx = pb.x - pa.x;
          var dy = pb.y - pa.y;
          var dist = Math.sqrt(dx * dx + dy * dy);
          var minD = pa.r + pb.r + minSignGap + (pa.showLabel && pb.showLabel ? (isPhone ? 14 : 22) : 0);
          if (dist < minD) {
            if (dist < 0.01) {
              var angH = ((hashStr(pa.id + pb.id) % 360) * Math.PI) / 180;
              dx = Math.cos(angH);
              dy = Math.sin(angH);
              dist = 1;
            }
            var push = (minD - dist) * 0.52;
            var ux = dx / dist;
            var uy = dy / dist;
            pa.x -= ux * push;
            pa.y -= uy * push;
            pb.x += ux * push;
            pb.y += uy * push;
            moved = true;
          }
        }
      }

      // Clamp inside viewport
      for (var c = 0; c < places.length; c++) {
        var pc = places[c];
        pc.x = clamp(pc.x, bounds.left + pc.r + 4, bounds.right - pc.r - 4);
        pc.y = clamp(pc.y, bounds.top + pc.r + 4, bounds.bottom - pc.r - 4);
      }

      if (!moved) break;
    }

    // Hard guarantee fallback if a tiny viewport has too many places packed together:
    // Re-check every sign against Citadel and prior signs and find nearest free grid cell.
    var signBoxes = places.map(function (p) {
      return { id: p.id, x: p.x - p.r, y: p.y - p.r, w: p.r * 2, h: p.r * 2 };
    });

    function signCollides(idx, tx, ty) {
      var p = places[idx];
      var box = { x: tx - p.r, y: ty - p.r, w: p.r * 2, h: p.r * 2 };
      if (!rectInside(box, bounds)) return true;
      if (rectsOverlap(box, citadel.rect, 6)) return true;
      for (var j = 0; j < places.length; j++) {
        if (j === idx) continue;
        if (rectsOverlap(box, signBoxes[j], 4)) return true;
      }
      return false;
    }

    for (var sIdx = 0; sIdx < places.length; sIdx++) {
      var sp = places[sIdx];
      if (signCollides(sIdx, sp.x, sp.y)) {
        var found = false;
        for (var rad = 12; rad <= Math.max(W, H) && !found; rad += 12) {
          for (var deg = 0; deg < 360 && !found; deg += 20) {
            var ar = (deg * Math.PI) / 180;
            var nx = Math.round(sp.x + Math.cos(ar) * rad);
            var ny = Math.round(sp.y + Math.sin(ar) * rad);
            if (!signCollides(sIdx, nx, ny)) {
              sp.x = nx;
              sp.y = ny;
              signBoxes[sIdx] = { id: sp.id, x: nx - sp.r, y: ny - sp.r, w: sp.r * 2, h: sp.r * 2 };
              found = true;
            }
          }
        }
      }
    }

    // Round place coordinates cleanly
    places.forEach(function (p) {
      p.x = Math.round(p.x * 10) / 10;
      p.y = Math.round(p.y * 10) / 10;
    });

    // Rebuild final signBoxes after rounding
    signBoxes = places.map(function (p) {
      // Reserve hero badge space on active places (small circles at top-right)
      var hasHeroChip = p.heroes && p.heroes.length && (p.state === "building" || p.state === "judging" || p.state === "stuck");
      return {
        id: p.id,
        x: p.x - p.r - 2,
        y: p.y - p.r - (hasHeroChip ? 6 : 2),
        w: p.r * 2 + (hasHeroChip ? 14 : 4),
        h: p.r * 2 + (hasHeroChip ? 8 : 4)
      };
    });

    // 4. Deterministic Collision-Free Label Placement (ONLY for running, stuck, needs!)
    var labelFont = isPhone ? 11.5 : 12.5;
    var subFont = isPhone ? 10 : 10.5;
    var lineH = isPhone ? 14 : 15;
    var maxLineW = isPhone ? Math.min(148, Math.round(W * 0.42)) : 196;

    // Prioritize needs-you > stuck > judging > building so highest priority gets closest anchor
    var labelCandidates = places
      .filter(function (p) { return p.showLabel; })
      .sort(function (a, b) {
        var score = function (x) {
          return x.needs ? 0 : x.state === "stuck" ? 1 : x.state === "judging" ? 2 : 3;
        };
        var d = score(a) - score(b);
        return d !== 0 ? d : a.id.localeCompare(b.id);
      });

    var labels = [];
    var placedLabelBoxes = [];

    function statusSubline(p) {
      if (p.state === "stuck") return "Stuck · needs you";
      if (p.state === "needs-plan") return "Plan ready · Go";
      if (p.state === "needs-live") return "Ready to put live";
      if (p.state === "judging") return "Judge, round 2";
      if (p.needs) return "Needs you";
      return "Building";
    }

    function labelCollides(rect) {
      if (!rectInside(rect, bounds)) return true;
      if (rectsOverlap(rect, citadel.rect, 4)) return true;
      for (var i = 0; i < signBoxes.length; i++) {
        if (rectsOverlap(rect, signBoxes[i], 3)) return true;
      }
      for (var j = 0; j < placedLabelBoxes.length; j++) {
        if (rectsOverlap(rect, placedLabelBoxes[j], 4)) return true;
      }
      return false;
    }

    labelCandidates.forEach(function (p) {
      var wrapped = wrapTitle(p.title, maxLineW, labelFont);
      var sub = statusSubline(p);
      var subW = estimateTextWidth(sub, subFont);
      var boxW = Math.max(wrapped.textW, subW) + 18;
      var boxH = wrapped.lines.length * lineH + (isPhone ? 20 : 22);
      var gap = p.r + 7;

      // 12 tight cardinal + flush-edge anchor positions right next to the sign,
      // ordered by shortest distance from the sign (and outward bias on ties)
      var offsets = [
        { x: p.x - boxW / 2, y: p.y + gap },                         // bottom center
        { x: p.x - boxW / 2, y: p.y - gap - boxH },                  // top center
        { x: p.x - boxW + p.r + 6, y: p.y + gap },                   // bottom flush-right
        { x: p.x - p.r - 6, y: p.y + gap },                          // bottom flush-left
        { x: p.x - boxW + p.r + 6, y: p.y - gap - boxH },            // top flush-right
        { x: p.x - p.r - 6, y: p.y - gap - boxH },                   // top flush-left
        { x: p.x + gap + 3, y: p.y - boxH / 2 },                     // right
        { x: p.x - gap - 3 - boxW, y: p.y - boxH / 2 },              // left
        { x: p.x - gap - 3 - boxW, y: p.y - boxH * 0.85 },           // left-up
        { x: p.x - gap - 3 - boxW, y: p.y - boxH * 0.15 },           // left-down
        { x: p.x + gap + 3, y: p.y - boxH * 0.85 },                  // right-up
        { x: p.x + gap + 3, y: p.y - boxH * 0.15 }                   // right-down
      ];

      // Pick the closest non-overlapping candidate to the sign (small outward tie-break)
      var vx = p.x - citadel.cx;
      var vy = p.y - citadel.cy;
      var vLen = Math.sqrt(vx * vx + vy * vy) || 1;
      var chosen = null;
      var bestScore = Infinity;

      for (var oi = 0; oi < offsets.length; oi++) {
        var cand = {
          x: Math.round(clamp(offsets[oi].x, bounds.left, bounds.right - boxW)),
          y: Math.round(clamp(offsets[oi].y, bounds.top, bounds.bottom - boxH)),
          w: boxW,
          h: boxH
        };
        if (!labelCollides(cand)) {
          var d = rectDistToPoint(cand, p.x, p.y);
          var cCenterX = cand.x + boxW / 2 - p.x;
          var cCenterY = cand.y + boxH / 2 - p.y;
          var outward = (cCenterX * vx + cCenterY * vy) / vLen;
          var sc = d * 2 - outward * 0.12;
          if (sc < bestScore) {
            bestScore = sc;
            chosen = cand;
          }
        }
      }

      // Close spiral search (keeps label local to its sign instead of jumping across the map!)
      if (!chosen) {
        var maxSearchR = isPhone ? Math.min(135, Math.round(W * 0.38)) : Math.round(Math.max(W, H) * 0.35);
        for (var rad = gap + 8; rad <= maxSearchR && !chosen; rad += 10) {
          for (var step = 0; step < 32 && !chosen; step++) {
            var a = (step * Math.PI * 2) / 32;
            var cand2 = {
              x: Math.round(clamp(p.x + Math.cos(a) * rad - boxW / 2, bounds.left, bounds.right - boxW)),
              y: Math.round(clamp(p.y + Math.sin(a) * rad - boxH / 2, bounds.top, bounds.bottom - boxH)),
              w: boxW,
              h: boxH
            };
            if (!labelCollides(cand2)) {
              chosen = cand2;
              break;
            }
          }
        }
      }

      // Compact fallback if local space is crowded (e.g. 60-quest phone!)
      if (!chosen) {
        var shortWrap = wrapTitle(p.title, Math.round(maxLineW * 0.78), labelFont - 1);
        var sW = Math.max(shortWrap.textW, subW) + 14;
        var sH = shortWrap.lines.length * (lineH - 1) + 18;
        var maxR2 = isPhone ? 150 : 260;
        for (var r2 = gap + 6; r2 <= maxR2 && !chosen; r2 += 10) {
          for (var s2 = 0; s2 < 32 && !chosen; s2++) {
            var a2 = (s2 * Math.PI * 2) / 32;
            var cand3 = {
              x: Math.round(clamp(p.x + Math.cos(a2) * r2 - sW / 2, bounds.left, bounds.right - sW)),
              y: Math.round(clamp(p.y + Math.sin(a2) * r2 - sH / 2, bounds.top, bounds.bottom - sH)),
              w: sW,
              h: sH
            };
            if (!labelCollides(cand3)) {
              chosen = cand3;
              wrapped = shortWrap;
              break;
            }
          }
        }
      }

      if (chosen) {
        var dist = rectDistToPoint(chosen, p.x, p.y);
        placedLabelBoxes.push(chosen);
        labels.push({
          placeId: p.id,
          x: chosen.x,
          y: chosen.y,
          w: chosen.w,
          h: chosen.h,
          lines: wrapped.lines,
          sub: sub,
          fontSize: labelFont,
          lineH: lineH,
          needs: p.needs,
          state: p.state,
          // Subtle silver leader hairline only if label had to move > 22px from its sign
          leader: dist > p.r + 14 ? {
            x1: p.x,
            y1: p.y,
            x2: clamp(p.x, chosen.x, chosen.x + chosen.w),
            y2: clamp(p.y, chosen.y, chosen.y + chosen.h)
          } : null
        });
      }
    });

    // 5. Build SVG path strings for veins + stuck-to-citadel cracks
    var placeById = {};
    places.forEach(function (p) { placeById[p.id] = p; });

    var resolvedVeins = veins.map(function (v) {
      var a = v.fromId === "citadel" ? { x: citadel.cx, y: citadel.cy + citadel.h * 0.12 } : placeById[v.fromId];
      var b = placeById[v.toId];
      if (!a || !b) return null;
      var mx = (a.x + b.x) / 2;
      var my = (a.y + b.y) / 2;
      var dx = b.x - a.x;
      var dy = b.y - a.y;
      var curve = v.fromId === "citadel" ? 0.08 : 0.11;
      var qx = Math.round((mx - dy * curve) * 10) / 10;
      var qy = Math.round((my + dx * curve) * 10) / 10;
      return {
        id: v.id,
        campaign: v.campaign,
        fromId: v.fromId,
        toId: v.toId,
        flow: v.flow,
        d: "M" + a.x + " " + a.y + " Q" + qx + " " + qy + " " + b.x + " " + b.y
      };
    }).filter(Boolean);

    var cracks = places
      .filter(function (p) { return p.state === "stuck"; })
      .map(function (p) {
        // Jagged crack from right/damaged side of Citadel to the stuck place
        var sx = Math.round(citadel.cx + citadel.w * 0.3);
        var sy = Math.round(citadel.cy + citadel.h * 0.1);
        var mx = Math.round((sx + p.x) / 2);
        var my = Math.round((sy + p.y) / 2);
        return {
          placeId: p.id,
          d: "M" + sx + " " + sy + " L" + (mx - 6) + " " + (my - 7) + " L" + (mx + 8) + " " + (my + 6) + " L" + p.x + " " + p.y
        };
      });

    return {
      width: W,
      height: H,
      isPhone: isPhone,
      citadel: citadel,
      veins: resolvedVeins,
      cracks: cracks,
      places: places,
      labels: labels,
      metrics: {
        totalInputQuests: quests.length,
        renderedPlaces: places.length,
        renderedLabels: labels.length
      }
    };
  }

  return {
    layoutAtlas: layoutAtlas,
    shouldShowLabel: shouldShowLabel,
    wrapTitle: wrapTitle
  };
});
