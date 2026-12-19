// Offline subscription, panel, refresh and router candidate tests.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const vm = require("node:vm");
const { execFileSync } = require("node:child_process");

const app = path.resolve(__dirname, "../ui/xkeen-manager/app.js");
const rows = [];
const dummy = new Proxy({}, { get: () => () => {} });
const ctx = {
  __ANTIGOBLIN_HEADLESS__: true, localStorage: dummy, window: dummy,
  document: {
    getElementById: id => id === "activeProxyList" ? { appendChild: row => rows.push(row) } : dummy,
    createElement: () => ({ dataset: {} }), querySelectorAll: () => [], documentElement: dummy
  }
};
vm.createContext(ctx);
vm.runInContext(fs.readFileSync(app, "utf8"), ctx);
const server = (tag, address) => ({
  protocol: "vless", tag, settings: { vnext: [{ address, port: 443,
    users: [{ encryption: "none", id: "00000000-0000-0000-0000-000000000001" }] }] }
});
const feed = {
  remarks: "East <1>",
  outbounds: [server("one", "one.example"), server("two", "two.example"), server("three", "three.example"),
    { tag: "direct", protocol: "freedom" }, { tag: "block", protocol: "blackhole" }],
  routing: { domainStrategy: "AsIs", balancers: [
    { tag: "fast", selector: ["o", "tw"], fallbackTag: "three", strategy: { type: "leastLoad",
      settings: { expected: 1, maxRTT: "3s", tolerance: 0.1, baselines: ["300ms"], costs: [] } } },
    { tag: "video", selector: ["t"], strategy: { type: "roundRobin" } }
  ], rules: [
    { domain: ["full:local.example"], outboundTag: "direct" },
    { protocol: ["bittorrent"], outboundTag: "block" },
    { domain: ["domain:movie.example"], balancerTag: "video" },
    { network: "tcp,udp", balancerTag: "fast" }
  ] },
  burstObservatory: { subjectSelector: ["o", "t"], pingConfig: { destination: "http://localhost/" } },
  inbounds: [{ tag: "untrusted" }], api: { tag: "api" }
};
const second = JSON.parse(JSON.stringify(feed));
second.remarks = "West";
second.outbounds[0].settings.vnext[0].address = "west.example";
second.routing.rules.reverse();
const parse = data => ctx.parseSubscriptionText(JSON.stringify(data));
const { configs, errors } = parse([feed, second]);
assert.equal(errors.length, 0);
assert.equal(configs.length, 2);
assert.equal(parse(feed).configs.length, 1);
assert.equal(parse([feed, feed]).configs.length, 0);
for (const mutate of [
  d => d.routing.rules[1].outboundTag = "lost",
  d => d.routing.rules[2].balancerTag = "lost",
  d => d.routing.rules[0].domain = ["ext:file.dat:test"],
  d => d.routing.rules[0].inboundTag = ["redirect"],
  d => d.routing.balancers[0].selector = ["missing"],
  d => d.routing.balancers[0].fallbackTag = "missing",
  d => d.routing.balancers[1].tag = "fast",
  d => d.outbounds[0].tag = "two",
  d => d.outbounds[3].settings = { redirect: "localhost:80" },
  d => d.remarks = ""
]) {
  const broken = JSON.parse(JSON.stringify(feed));
  mutate(broken);
  const r = parse([second, broken]);
  assert.ok(r.errors.length && !r.configs.length);
}
const profile = ctx.normalizeProfile({
  id: "p", name: "Test", fallbackOutbound: "vless-reality",
  groups: [{ id: "local", enabled: true, outboundTag: "direct", domains: ["domain:example.org"] }],
  subscriptions: [{ id: "s", url: "https://example.org/", autoRefresh: true }],
  proxies: configs.map((config, i) => ({ id: "k" + i, source: "s", config, name: config.name }))
});
ctx.renderActiveProxyList(profile);
assert.equal(rows.length, 2);
assert.ok(rows[0].innerHTML.includes("East &lt;1&gt;"));
assert(!rows[0].innerHTML.includes("undefined"));
const temp = fs.mkdtempSync(path.join(os.tmpdir(), "balancers-"));
try {
  for (const [i, p] of profile.proxies.entries()) {
    profile.activeProxyId = p.id;
    const doc = ctx.buildOutboundsDocument(profile);
    const routes = ctx.buildRoutingDocument(profile);
    const { rules, balancers } = routes.routing;
    assert.equal(balancers.length, 2);
    assert.equal(balancers[0].fallbackTag, "feed-three");
    assert.equal(balancers[0].strategy.settings.expected, 1);
    assert.equal(balancers[1].selector[0], "feed-t");
    assert.equal(doc.burstObservatory.subjectSelector.join(), "feed-o,feed-t");
    assert.equal(doc.outbounds[0].protocol, "loopback");
    assert.equal(doc.outbounds.length, 7);
    assert.equal(doc.outbounds[1].settings.vnext[0].address, i ? "west.example" : "one.example");
    const expected = ["feed-direct", "feed-block", "video", "fast"];
    assert.equal(rules.slice(0, 4).map(r => r.balancerTag || r.outboundTag).join(),
      (i ? expected.reverse() : expected).join());
    assert.ok(rules.slice(0, 5).every(r => r.inboundTag.join() === "subscription-in"));
    assert.equal(rules[4].outboundTag, "feed-one");
    assert.ok(rules.some(r => r.domain?.[0] === "domain:example.org" && r.outboundTag === "direct"));
    assert.equal(rules.at(-1).outboundTag, "vless-reality");
    assert(!/localhost|untrusted/.test(JSON.stringify(doc)));
    assert.equal(ctx.buildSingboxDocument(profile).outbounds[0].type, "shadowsocks");
    if (process.env.XRAY_BIN) {
      const file = path.join(temp, "config.json");
      fs.writeFileSync(file, JSON.stringify({ ...doc, ...routes }));
      execFileSync(process.env.XRAY_BIN, ["run", "-test", "-c", file]);
    }
  }
  profile.activeProxyId = "k0";
  feed.routing.balancers.reverse();
  feed.outbounds[0].settings.vnext[0].address = "changed.example";
  const state = path.join(temp, "state.json"), jobs = path.join(temp, "jobs"), next = path.join(temp, "next.json");
  const run = (worker, ...args) => execFileSync(process.env.QJS_BIN || process.execPath,
    [...(process.env.QJS_BIN ? ["--std"] : []), path.join(path.dirname(app), "backend", worker), ...args, app]);
  const refresh = (data, input) => {
    fs.writeFileSync(state, JSON.stringify({ activeProfileId: "p", profiles: [input] }));
    fs.writeFileSync(jobs, JSON.stringify({ profileId: "p", subId: "s", now: 1, ok: true,
      bodyBase64: Buffer.from(JSON.stringify(data)).toString("base64") }));
    run("subscription-refresh.js", state, jobs, next);
    return JSON.parse(fs.readFileSync(next)).profiles[0];
  };
  const updated = refresh([second, feed], profile);
  run("subscription-candidate.js", next, "k0", temp);
  const routes = JSON.parse(fs.readFileSync(path.join(temp, "routing.json")));
  assert.equal(routes.routing.balancers[0].tag, "video");
  assert.equal(routes.routing.balancers.length, 2);
  const removed = refresh([second], updated);
  assert.equal(updated.activeProxyId, "k0");
  assert.equal(ctx.buildOutboundsDocument(updated).outbounds[1].settings.vnext[0].address, "changed.example");
  assert.ok(removed.proxies.find(p => p.id === "k0").stale);
  assert.equal(JSON.stringify(ctx.buildOutboundsDocument(removed)), JSON.stringify(ctx.buildOutboundsDocument(updated)));
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}
console.log("PASS Xray profile selection, routing, refresh and removal");
