import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const listeners = {};
let response;
const origin = "https://noe.test";
vm.runInNewContext(readFileSync("src/Noe.Web/wwwroot/sw.js", "utf8"), {
  self: { location: { origin }, addEventListener: (type, cb) => listeners[type] = cb },
  URL, Response, fetch: async () => { if (response instanceof Error) throw response; return response; }
});
function navigate(path, method = "GET", mode = "navigate") {
  let outcome;
  listeners.fetch({
    request: { url: new URL(path, origin).href, method, headers: new Headers(), mode },
    respondWith: pending => { outcome = pending; }
  });
  return outcome;
}
for (const status of [200, 401, 403, 404, 500]) {
  response = new Response("original", { status });
  assert.equal(await navigate("/"), response);
}
for (const status of [502, 503, 504, null]) {
  response = status ? new Response("", { status }) : new Error("Network down");
  const result = await navigate("/p/demo/showcase");
  assert.equal(result.status, 503);
  assert.equal(result.headers.get("Cache-Control"), "no-store");
  assert.match(await result.text(), /Reconnecting to Noe/);
}
for (const path of ["/api/events", "/_blazor", "/auth/login", "/_noe/version", "https://other.test/"])
  assert.equal(navigate(path), undefined);
assert.equal(navigate("/", "POST"), undefined);
assert.equal(navigate("/", "GET", "cors"), undefined);
