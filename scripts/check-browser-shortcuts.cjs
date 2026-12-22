#!/usr/bin/env node
// Usage: node scripts/check-browser-shortcuts.cjs <demo-url> <playwright-dir> <chromium-executable>
const assert = require("node:assert/strict");
const { chromium } = require(require("node:path").resolve(process.argv[3]));

async function check() {
  const browser = await chromium.launch({ executablePath: process.argv[4] });
  try {
    const page = await browser.newPage();
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));

    const ready = () => page.locator("body[data-noe-interactive][data-noe-shortcuts-ready]").waitFor();
    const palette = page.locator(".noe-palette");
    const settings = page.getByRole("heading", { name: "Settings", exact: true });
    await page.goto(new URL("/", process.argv[2]).href);
    await ready();
    await page.keyboard.press("Control+k");
    await palette.waitFor();
    await page.keyboard.press("Escape");
    await palette.waitFor({ state: "hidden" });
    await page.keyboard.press("g");
    await page.keyboard.press("s");
    await page.waitForURL("**/settings");
    await settings.waitFor();

    const shortcutsDialog = page.getByRole("dialog", { name: "Keyboard shortcuts" });
    await page.keyboard.press("Control+/");
    await shortcutsDialog.waitFor();
    const shortcutSearch = shortcutsDialog.getByRole("searchbox", { name: "Find a shortcut" });
    assert.equal(await shortcutSearch.evaluate(input => input === document.activeElement), true);
    const desktop = page.viewportSize();
    await page.setViewportSize({ width: 390, height: 844 });
    const nextBot = shortcutsDialog.getByRole("textbox", { name: "Next Project Bot", exact: false });
    await nextBot.waitFor();
    assert.ok(await nextBot.evaluate(input => input.scrollWidth <= input.clientWidth + 1),
      "Next Project Bot key binding should fit on a phone");
    await page.setViewportSize(desktop);
    await shortcutSearch.fill("toggle sidebar");
    await shortcutsDialog.getByRole("textbox", { name: "Toggle sidebar", exact: false }).waitFor();
    await shortcutsDialog.getByRole("textbox", { name: "Go back", exact: false }).waitFor({ state: "hidden" });
    await page.keyboard.press("Escape");
    await shortcutsDialog.waitFor({ state: "hidden" });

    await page.keyboard.press("Control+k");
    await palette.waitFor();
    await palette.getByRole("combobox").fill(">keyboard shortcuts");
    await palette.getByRole("option").filter({ hasText: "Keyboard shortcuts" }).click();
    await shortcutsDialog.waitFor();
    await shortcutsDialog.getByRole("button", { name: "Close keyboard shortcuts" }).click();
    await shortcutsDialog.waitFor({ state: "hidden" });


    await page.keyboard.press("Alt+1");
    await page.waitForURL("**/p/noe");
    await ready();
    const draft = page.locator("textarea[data-composer-ready]");
    await draft.waitFor();
    for (const width of [320, 360, 390]) {
      await page.setViewportSize({ width, height: 844 });
      const name = page.locator(".noe-vcomposer__modelbtn .noe-vcomposer__modelname");
      assert.ok(await name.evaluate(el => el.clientWidth > 0 && el.scrollWidth <= el.clientWidth + 1 &&
        el.scrollHeight <= el.clientHeight + 1), "Show the selected model at " + width);
    }
    await page.setViewportSize(desktop);
    const copy = page.locator(".noe-mdcode__text button[data-noe-copy]").first();
    await page.locator(".noe-mdcode__text code:has(+ button[data-noe-copy])").first().hover();
    await copy.click();
    const snippet = await copy.evaluate(button => button.previousElementSibling.textContent);
    await page.waitForFunction(value => navigator.clipboard.readText().then(text => text === value), snippet);
    const model = page.getByRole("dialog", { name: "Model and reasoning effort" });
    await draft.press("Control+Shift+m");
    await model.waitFor();
    const firstModel = model.locator(".noe-model-row:visible").first();
    const modelId = await firstModel.locator("[data-model]").getAttribute("data-model");
    await firstModel.locator("[data-model-favorite]").click();
    await model.getByRole("button", { name: "Favorites", exact: true }).click();
    assert.equal(await model.locator(".noe-model-row:visible").count(), 1);
    assert.equal(await model.locator(".noe-model-row:visible [data-model]").getAttribute("data-model"), modelId);
    const search = model.getByRole("searchbox", { name: "Find a model" });
    await search.press("Escape");
    await model.waitFor({ state: "hidden" });
    await draft.press("Control+Shift+m");
    await model.waitFor();
    const favorites = model.getByRole("button", { name: "Favorites", exact: true });
    assert.equal(await favorites.getAttribute("aria-pressed"), "true");
    await search.press("ArrowLeft");
    assert.ok(await favorites.evaluate(button => document.activeElement === button));
    await page.keyboard.press("ArrowDown");
    assert.ok(await favorites.evaluate(button => document.activeElement !== button));
    await page.keyboard.press("ArrowRight");
    assert.ok(await search.evaluate(input => document.activeElement === input));
    await search.fill("no-such-model-qa");
    await model.getByText("No matching models", { exact: true }).waitFor();
    await search.press("Escape");
    assert.equal(await search.inputValue(), "");
    assert.ok(await model.isVisible());
    await model.locator(".noe-model-row:visible [data-model-favorite]").click();
    await model.getByText("No matching models", { exact: true }).waitFor();
    await page.keyboard.press("Escape");
    await model.waitFor({ state: "hidden" });

    await page.evaluate(async () => {
      const shortcuts = await import("/js/noe-shortcuts.js");
      shortcuts.setShortcutScope("browser-regression");
      const error = shortcuts.saveShortcut("browser-regression", "bot.model", "z u");
      if (error) throw Error(error);
    });
    await draft.evaluate(input => input.blur());
    await page.keyboard.press("z");
    await draft.focus();
    await draft.fill("");
    await page.keyboard.press("u");
    assert.equal(await draft.inputValue(), "u");
    assert.equal(await model.isVisible(), false);
    await draft.evaluate(input => input.blur());
    await page.keyboard.press("z");
    await page.keyboard.press("u");
    await model.waitFor();
    await page.keyboard.press("Escape");
    await page.getByRole("link", { name: "Demo project, read only" }).click();
    await page.waitForURL("**/p/demo/showcase");
    const demo = page.locator(".noe-showcase");
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 844 });
      await demo.getByRole("tab", { name: "Project tools", exact: true }).click();
      await demo.locator(".noe-mstep__status").first().waitFor();
      const labels = await demo.locator(".noe-mstep__status").allTextContents();
      assert.equal(new Set(labels).size, 5);
      assert.equal(await demo.locator(".noe-mstep").count(), labels.length);
      assert.equal(await demo.locator("a, form, button[type=submit]").count(), 0);
      assert.equal(await demo.getByText("Project repositories").count(), 0);
      const running = demo.locator('.noe-mstep[data-state="running"]');
      assert.ok(await running.evaluate(row => {
        const top = cls => row.querySelector(cls).getBoundingClientRect().top;
        const update = row.querySelector(".noe-mstep__heartbeattext");
        return Math.abs(top(".noe-mstep__num") - top(".noe-mstep__title")) < 2 &&
          update.scrollWidth <= update.clientWidth + 1 && update.scrollHeight <= update.clientHeight + 1;
      }), "Keep step numbers with titles and show the whole worker update");
      await demo.getByRole("tab", { name: "Settings", exact: true }).click();
      await demo.getByRole("heading", { name: "Shared account limits" }).waitFor();
      const sections = demo.locator(".showcase-settings__nav button");
      assert.equal(await sections.count(), 16);
      for (const section of await sections.all()) {
        const name = (await section.innerText()).trim();
        await section.click();
        await demo.getByRole("heading", { name, exact: true, level: 2 }).waitFor();
        assert.equal(await demo.locator("a, form, input, textarea, button[type=submit]").count(), 0, name);
        assert.ok(await demo.evaluate(root => root.scrollWidth <= root.clientWidth + 1), name);
      }
      await demo.getByRole("tab", { name: "Bot", exact: true }).click();
      await demo.locator(".noe-showcase-chat").waitFor();
    }
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
}

check().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
