import type { BrowserPage } from "./page.ts"

/** Also used for the split tap where the OS drops the selection before release. */
export async function touchPoint(page: BrowserPage, selector: string, label: string) {
  return page.eval<{ x: number; y: number }>(`(async () => {
    const selector = ${JSON.stringify(selector)};
    const end = performance.now() + 3000;
    let previous, scrolled, reason = "no visible match";
    while (performance.now() < end) {
      await new Promise(requestAnimationFrame);
      const targets = [...document.querySelectorAll(selector)].filter(el =>
        el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) && !el.matches(":disabled"));
      let found = false;
      for (const el of targets) {
        const r = el.getBoundingClientRect();
        const left = Math.max(0, r.left), right = Math.min(innerWidth, r.right);
        const top = Math.max(0, r.top), bottom = Math.min(innerHeight, r.bottom);
        if (right <= left || bottom <= top) continue;
        const fractions = [0.5, 0.25, 0.75, 0.1, 0.9];
        for (const fy of fractions) {
          for (const fx of fractions) {
            const x = Math.round(left + fx * (right - left));
            const y = Math.round(top + fy * (bottom - top));
            const hit = document.elementFromPoint(x, y);
            if (!el.contains(hit)) continue;
            const bounds = [r.left, r.top, r.width, r.height, x, y].join();
            if (previous?.el === el && previous.bounds === bounds) return { x, y };
            previous = { el, bounds };
            found = true;
            break;
          }
          if (found) break;
        }
        if (found) break;
      }
      if (found) {
        reason = "geometry did not settle";
      } else {
        previous = undefined;
        reason = targets.length ? "offscreen or covered" : "no visible enabled match";
        if (targets.length && scrolled !== targets[0]) {
          scrolled = targets[0];
          scrolled.scrollIntoView({ behavior: "instant", block: "center", inline: "nearest" });
        }
      }
    }
    throw new Error(${JSON.stringify(label)} + " (" + selector + "): " + reason);
  })()`)
}

export async function tapVisible(page: BrowserPage, selector: string, label: string): Promise<void> {
  const { x, y } = await touchPoint(page, selector, label)
  await page.touchTap(x, y)
}
