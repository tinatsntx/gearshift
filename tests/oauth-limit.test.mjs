import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import { MemoryStore } from "../apps/service/store.mjs";
import { hash } from "../apps/service/control.mjs";
import { buildApp } from "../apps/service/server.mjs";

async function preview(t, trustedProxies) {
  const store = new MemoryStore();
  const { app, control, oauth } = buildApp({
    store, trustedProxies, baseUrl: "https://gearshift.example",
    fetcher: async () => { throw Error("Unexpected remote request"); }
  });
  const server = app.listen(0, "127.0.0.1");
  t.after(() => server.close());
  await once(server, "listening");
  const origin = "http://127.0.0.1:" + server.address().port;
  const pair = await control.startPair();
  const state = await oauth.flow({ kind: "pair", ticket: pair.ticket });
  const callback = (address, valid = false) => fetch(origin + "/github/callback?code=test&state=" + state, {
    headers: {
      "X-Forwarded-For": address,
      ...(valid ? { Cookie: "gearshift_flow=" + hash(state) } : {})
    }
  });
  return { callback, origin, state, store };
}

test("callback binds its quota to the peer and rejects before consuming valid state", async t => {
  const { callback, origin, state, store } = await preview(t);
  for (let i = 1; i <= 30; i++) {
    const response = await callback("192.0.2." + i);
    assert.equal(response.status, 400);
    assert.match(await response.text(), /browser mismatch/);
  }
  const blocked = await callback("198.51.100.1", true);
  assert.equal(blocked.status, 429);
  assert.ok(Number(blocked.headers.get("retry-after")) > 0);
  assert.deepEqual(await blocked.json(), { error: "too_many_requests" });
  assert.ok(store.data.flows[hash(state)]);
  assert.equal((await fetch(origin + "/healthz")).status, 200);
  assert.equal((await fetch(origin + "/mcp", {method:"POST"})).status, 401);
});

test("a trusted ingress separates clients and groups nearby IPv6 addresses", async t => {
  const { callback } = await preview(t, "loopback");
  for (let i = 1; i <= 30; i++) {
    const response = await callback("192.0.2." + i + ", 2001:db8:1::" + i);
    assert.equal(response.status, 400);
    await response.text();
  }
  assert.equal((await callback("2001:db8:1::31")).status, 429);
  assert.equal((await callback("2001:db8:2::1")).status, 400);
});
