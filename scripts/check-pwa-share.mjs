import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const root = new URL("../src/Noe.Web/wwwroot/", import.meta.url);
const script = await readFile(new URL("js/noe-share-link.js", root), "utf8");
const { canonicalProjectLink, shareProjectLink } =
  await import("data:text/javascript," + encodeURIComponent(script));
const origin = "https://noe.example";
const url = origin + "/p/noe/t/thread%204";
const path = "/p/noe/t/thread%204?access=example#private";
assert.equal(canonicalProjectLink(path, origin), url);
assert.equal(canonicalProjectLink("/p/noe?access=example", origin), origin + "/p/noe");
for (const invalid of ["//outside.example/p/noe", "/auth/share/test", "/p/noe/other", "/p/..", "/p/noe/t/"]) {
  assert.equal(canonicalProjectLink(invalid, origin), null);
}

assert.equal(await shareProjectLink(path, origin, {
  share: async payload => assert.deepEqual(payload, { url }),
}), "Link shared.");

let copies = 0;
const clipboard = { writeText: async value => { assert.equal(value, url); copies++; } };
assert.equal(await shareProjectLink(path, origin, {
  share: async () => { throw new DOMException("Cancelled", "AbortError"); }, clipboard,
}), "");
assert.equal(copies, 0);
assert.equal(await shareProjectLink(path, origin, { clipboard }), "Link copied.");
assert.equal(await shareProjectLink(path, origin, {
  share: async () => { throw new Error("Unavailable"); }, clipboard,
}), "Link copied.");
assert.equal(copies, 2);
assert.match(await shareProjectLink(path, origin, {}), /Couldn’t copy/);

const manifest = JSON.parse(await readFile(new URL("manifest.webmanifest", root), "utf8"));
assert.deepEqual(manifest.shortcuts.map(({ name, url }) => [name, url]), [
  ["Inbox", "/"],
  ["Models", "/settings/team"],
  ["Fleet", "/settings/fleet"],
]);
console.log("PWA share and manifest checks passed");
