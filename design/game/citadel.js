/* ==========================================================================
   THE BLOOD ATLAS — Keep-Style Architectural Citadel for the Center of the Map
   Grows with real deliveries (young -> rising -> grown) and cracks when any
   quest is stuck. Theme-aware (dark obsidian & light paper), zero blur filters.
   ========================================================================== */

(function () {
  "use strict";

  /**
   * Returns an SVG group (<g>) centered at (box.cx, box.cy) fitted to (box.w, box.h).
   * @param {Object} box { cx, cy, w, h }
   * @param {number} liveCount Real number of delivered quests
   * @param {number} stuckCount Real number of currently stuck quests
   * @param {boolean} isSelected Whether Citadel sheet is currently open
   */
  function renderMapCitadel(box, liveCount, stuckCount, isSelected) {
    var live = Math.max(0, liveCount || 0);
    var stuck = Math.max(0, stuckCount || 0);
    var damaged = stuck > 0;
    var stage = live <= 3 ? "young" : live < 10 ? "rising" : "grown";

    // Native architectural viewBox: 0 0 360 150
    var x = Math.round((box.cx - box.w / 2) * 10) / 10;
    var y = Math.round((box.cy - box.h / 2) * 10) / 10;

    var inner = [];

    // Subtle ground plinth / bedrock halo under the fortress (no expensive blur)
    inner.push(
      '<ellipse cx="180" cy="128" rx="164" ry="18" fill="var(--cit-plinth)" stroke="' +
        (damaged ? "var(--gold-border)" : isSelected ? "var(--silver-bright)" : "var(--seam-2)") +
        '" stroke-width="' + (isSelected ? "2.4" : "1.4") + '"/>'
    );

    // Bedrock ridge crust
    inner.push(
      '<path d="M18 128 L70 123 L126 119 L234 119 L290 123 L342 128 L342 136 L18 136 Z" fill="var(--cit-rock)"/>' +
      '<path d="M18 128 L70 123 L126 119 L234 119 L290 123 L342 128" fill="none" stroke="var(--silver-mid)" stroke-width="1.8"/>'
    );

    if (stage === "young") {
      // Young Citadel: compact keep + central lantern spire + future wing chalk lines
      inner.push(
        '<path d="M106 122 V98 H120 V104 H134 V98 H148 V122 Z" fill="var(--cit-stone)" stroke="var(--silver-mid)" stroke-width="1.6"/>' +
        '<path d="M212 122 V98 H226 V104 H240 V98 H254 V122 Z" fill="var(--cit-stone)" stroke="var(--silver-mid)" stroke-width="1.6"/>' +
        '<path d="M144 122 V68 H158 V58 H202 V68 H216 V122 Z" fill="var(--cit-stone)" stroke="var(--cit-silver)" stroke-width="2"/>' +
        '<path d="M164 58 V34 L180 12 L196 34 V58 Z" fill="var(--cit-spire)" stroke="var(--cit-silver)" stroke-width="2"/>' +
        '<polygon points="180,4 185,10 180,16 175,10" fill="var(--blood)"/>'
      );
      // Future wing dashed outlines
      inner.push(
        '<path d="M62 124 V86 L82 70 L106 86" fill="none" stroke="var(--seam-2)" stroke-width="1.4" stroke-dasharray="4 4"/>' +
        '<path d="M254 86 L278 70 L298 86 V124" fill="none" stroke="var(--seam-2)" stroke-width="1.4" stroke-dasharray="4 4"/>'
      );
      // Lit windows proportional to liveCount (0..3)
      if (live >= 1) inner.push('<path d="M174 39 C174 35 176.5 32 180 32 C183.5 32 186 35 186 39 V51 H174 Z" fill="var(--blood-bright)"/>');
      if (live >= 2) inner.push('<rect x="152" y="80" width="9" height="16" fill="var(--blood-bright)"/>');
      if (live >= 3) inner.push('<rect x="199" y="80" width="9" height="16" fill="var(--blood-bright)"/>');
    } else {
      // Rising (4-9 live) & Grown (10+ live) Citadel with Keep's horned silver wings!
      // Left wing
      if (stage === "grown") {
        inner.push(
          '<path d="M36 125 V72 L54 50 L72 72 V123 Z" fill="var(--cit-stone)" stroke="var(--cit-silver)" stroke-width="1.8"/>' +
          '<path d="M72 123 V82 H118 V121 Z" fill="var(--cit-stone)" stroke="var(--silver-mid)" stroke-width="1.6"/>' +
          '<path d="M72 88 Q98 76 122 62" fill="none" stroke="var(--cit-silver)" stroke-width="2"/>'
        );
      }
      // Left inner bastion tower
      inner.push(
        '<path d="M96 121 V56 L111 36 L126 56 V121 Z" fill="var(--cit-stone)" stroke="var(--cit-silver)" stroke-width="1.9"/>'
      );

      // Central Grand Keep body + horned forged-silver blade wings
      inner.push(
        '<path d="M122 121 V62 H146 V46 H214 V62 H238 V121 Z" fill="var(--cit-stone)" stroke="var(--cit-silver)" stroke-width="2"/>' +
        '<path d="M154 62 V38 H166 V24 L180 8 L194 24 V38 H206 V62 Z" fill="var(--cit-spire)" stroke="var(--cit-silver)" stroke-width="2.2"/>' +
        '<path d="M161 57 C145 50 140 37 146 24 C150 36 156 45 165 49 Z" fill="var(--silver-bright)"/>' +
        '<path d="M199 57 C215 50 220 37 214 24 C210 36 204 45 195 49 Z" fill="var(--silver)"/>'
      );

      // Right wing — whole if healthy, shattered & cracked in crimson + gold if damaged!
      if (damaged) {
        inner.push(
          '<path d="M238 121 V60 L252 44 L261 58 L268 52 V121 Z" fill="var(--cit-damaged)" stroke="var(--blood)" stroke-width="2"/>' +
          '<path d="M268 121 V86 L292 92 L302 82 H322 V125 Z" fill="var(--cit-damaged)" stroke="var(--gold)" stroke-width="1.8"/>' +
          // Jagged cracks
          '<path d="M251 46 L244 68 L256 82 L246 102 L256 120" fill="none" stroke="var(--blood-bright)" stroke-width="2.6" stroke-linejoin="miter"/>' +
          '<path d="M298 82 L290 98 L302 109 L295 123" fill="none" stroke="var(--gold)" stroke-width="2.3" stroke-linejoin="miter"/>' +
          // Rubble shards
          '<polygon points="274,72 282,68 280,77" fill="var(--silver-mid)"/>' +
          '<polygon points="308,66 316,70 309,75" fill="var(--blood)"/>' +
          // Gold warning diamond above cracked wing
          '<polygon points="292,46 302,56 292,66 282,56" fill="var(--gold)" stroke="var(--gold-ink)" stroke-width="1.5"/>' +
          '<rect x="290.5" y="51" width="3" height="6" fill="var(--gold-ink)"/>' +
          '<rect x="290.5" y="58.6" width="3" height="2.6" fill="var(--gold-ink)"/>'
        );
      } else {
        inner.push(
          '<path d="M234 121 V56 L249 36 L264 56 V121 Z" fill="var(--cit-stone)" stroke="var(--cit-silver)" stroke-width="1.9"/>'
        );
        if (stage === "grown") {
          inner.push(
            '<path d="M288 88 Q262 76 238 62" fill="none" stroke="var(--cit-silver)" stroke-width="2"/>' +
            '<path d="M242 121 V82 H288 V123 Z" fill="var(--cit-stone)" stroke="var(--silver-mid)" stroke-width="1.6"/>' +
            '<path d="M288 123 V72 L306 50 L324 72 V125 Z" fill="var(--cit-stone)" stroke="var(--cit-silver)" stroke-width="1.8"/>'
          );
        }
      }

      // Lit arterial windows (real deliveries)
      inner.push('<path d="M174 36 C174 31 176.5 28 180 28 C183.5 28 186 31 186 36 V50 H174 Z" fill="var(--blood-bright)"/>');
      var winCoords = [
        [107, 68], [134, 76], [150, 76], [202, 76], [218, 76],
        [49, 80], [88, 94], [244, 68], [268, 94], [301, 80]
      ];
      for (var wi = 0; wi < winCoords.length; wi++) {
        var wc = winCoords[wi];
        if (stage !== "grown" && (wc[0] < 95 || wc[0] > 265)) continue;
        if (damaged && wc[0] >= 238) {
          inner.push('<rect x="' + wc[0] + '" y="' + wc[1] + '" width="8" height="14" fill="var(--ground)" stroke="var(--seam-2)" stroke-width="1"/>');
        } else if (wi < live) {
          inner.push('<rect x="' + wc[0] + '" y="' + wc[1] + '" width="8" height="14" fill="var(--blood-bright)"/>');
        }
      }
      if (damaged) {
        inner.push('<rect x="306" y="96" width="8" height="14" fill="var(--gold)"/>');
      }
    }

    // Central Citadel Gate (always grounded at center-bottom)
    inner.push(
      '<path d="M167 121 V92 C167 83 173 78 180 78 C187 78 193 83 193 92 V121 Z" fill="var(--ground)" stroke="var(--cit-silver)" stroke-width="2"/>' +
      '<path d="M173 121 V95 C173 90 176 87 180 87 C184 87 187 90 187 95 V121 Z" fill="var(--blood)" opacity="0.4"/>' +
      '<line x1="180" y1="78" x2="180" y2="121" stroke="var(--silver-mid)" stroke-width="1.2"/>'
    );

    // Compact status tag pill tucked into the base rim
    var statusLabel = damaged ? ("Citadel · " + stuck + " cracked") : (live + " live");
    var pillW = damaged ? 114 : 68;
    inner.push(
      '<rect x="' + (180 - pillW / 2) + '" y="128" width="' + pillW + '" height="20" rx="3" fill="var(--plate)" stroke="' + (damaged ? "var(--gold)" : "var(--seam-2)") + '" stroke-width="1.3"/>' +
      '<text x="180" y="141.5" text-anchor="middle" fill="' + (damaged ? "var(--gold)" : "var(--text)") + '" font-size="11.5" font-weight="700">' + statusLabel + "</text>"
    );

    return (
      '<g class="atlas-citadel" tabindex="0" role="button" data-citadel="true" ' +
      'aria-label="Lantern Citadel: ' + live + " quests live" + (damaged ? ", cracked by " + stuck + " stuck quest. Tap to repair." : ", whole.") + '">' +
      '<svg x="' + x + '" y="' + y + '" width="' + box.w + '" height="' + box.h + '" viewBox="0 0 360 150">' +
      inner.join("") +
      "</svg></g>"
    );
  }

  window.ATLAS_CITADEL = {
    renderMapCitadel: renderMapCitadel
  };
})();
