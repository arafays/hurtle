// Tab Manager e2e in a Firefox-family browser (Firefox, Zen, LibreWolf…):
// containers, auto-close, reopen and session restore, in a throwaway headless
// profile over WebDriver BiDi. Needs only the built add-on, no native host.
//
//   mise run ext:build
//   HURTLE_FIREFOX=/opt/zen-browser-bin/zen-bin node extension/test/tabs-e2e-firefox.mjs

import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "../..");
const xpi = join(root, "extension/dist", readdirSync(join(root, "extension/dist")).find((f) => f.endsWith("-unsigned.xpi")));
const work = mkdtempSync(join(tmpdir(), "hurtle-ff-tabs-"));
const profile = join(work, "profile");
mkdirSync(profile, { recursive: true });
const UUID = "5a9e0000-0000-4000-8000-00000000e2e1";
const prefs = {
  "xpinstall.signatures.required": false,
  "extensions.webextensions.uuids": JSON.stringify({ "hurtle@arafays.github.io": UUID }),
  "extensions.autoDisableScopes": 0,
  "browser.shell.checkDefaultBrowser": false,
  "datareporting.policy.dataSubmissionEnabled": false,
  "toolkit.telemetry.reportingpolicy.firstRun": false,
  "browser.aboutwelcome.enabled": false,
  "zen.welcome-screen.seen": true,
  "privacy.userContext.enabled": true,
  "network.dns.localDomains": "a.localhost,b.localhost",
};
writeFileSync(join(profile, "user.js"), Object.entries(prefs).map(([k, v]) => `user_pref(${JSON.stringify(k)}, ${JSON.stringify(v)});`).join("\n"));
// A fresh profile may have no containers (Zen), and the add-on can't create one.
writeFileSync(join(profile, "containers.json"), JSON.stringify({
  version: 5,
  lastUserContextId: 1,
  identities: [
    { userContextId: 1, public: true, icon: "fingerprint", color: "blue", name: "Test" },
    { userContextId: 4294967294, public: false, icon: "", color: "", name: "userContextIdInternal.thumbnail", accessKey: "" },
    { userContextId: 4294967295, public: false, icon: "", color: "", name: "userContextIdInternal.webextStorageLocal", accessKey: "" },
  ],
}));

const server = createServer((req, res) => {
  res.writeHead(200, { "content-type": "text/html" });
  res.end(`<!doctype html><title>Page ${req.url}</title>`);
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const site = (host, path) => `http://${host}.localhost:${server.address().port}${path}`;
const browser = process.env.HURTLE_FIREFOX || "firefox";
const port = 9800 + Math.floor(Math.random() * 150);
const env = { ...process.env, MOZ_NO_REMOTE: "1", MOZ_REMOTE_ALLOW_SYSTEM_ACCESS: "1" };
const ff = spawn(browser, ["--headless", "--profile", profile, "--no-remote", `--remote-debugging-port=${port}`], { env, stdio: ["ignore", "ignore", "pipe"] });
let stderr = "";
ff.stderr.on("data", (d) => (stderr += d));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
const check = (ok, what) => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${what}`);
  if (!ok) failures++;
};
async function until(fn, ms, what) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await Promise.resolve().then(fn).catch(() => undefined);
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(300);
  }
}

// ---- minimal WebDriver BiDi client
await until(() => /WebDriver BiDi listening/.test(stderr), 20000, `${browser} to start`);
const ws = new WebSocket(`ws://127.0.0.1:${port}/session`);
await new Promise((r, j) => ((ws.onopen = r), (ws.onerror = j)));
let nextId = 1;
const pending = new Map();
ws.onmessage = (ev) => {
  const m = JSON.parse(ev.data);
  if (m.id && pending.has(m.id)) {
    const { resolve, reject } = pending.get(m.id);
    pending.delete(m.id);
    m.type === "error" ? reject(new Error(`${m.error}: ${m.message}`)) : resolve(m.result);
  }
};
const send = (method, params = {}) =>
  new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
const evaluate = async (context, expression) => {
  const r = await send("script.evaluate", { expression, target: { context }, awaitPromise: true, resultOwnership: "none", serializationOptions: { maxObjectDepth: 4 } });
  if (r.type === "exception") throw new Error(r.exceptionDetails.text);
  return unwrap(r.result);
};
// BiDi's remote values → plain JS.
function unwrap(v) {
  if (!v) return v;
  switch (v.type) {
    case "undefined": case "null": return null;
    case "string": case "number": case "boolean": return v.value;
    case "array": return v.value.map(unwrap);
    case "object": return Object.fromEntries(v.value.map(([k, x]) => [typeof k === "string" ? k : unwrap(k), unwrap(x)]));
    default: return v.value ?? null;
  }
}
const contexts = async () => (await send("browsingContext.getTree", {})).contexts;


try {
  await send("session.new", { capabilities: { alwaysMatch: { webSocketUrl: true } } });
  await send("webExtension.install", { extensionData: { type: "archivePath", path: xpi } });
  const { context: mgr } = await send("browsingContext.create", { type: "tab" });
  await send("browsingContext.navigate", { context: mgr, url: `moz-extension://${UUID}/tabs.html`, wait: "complete" });
  const run = (body) => evaluate(mgr, `(async () => { ${body} })()`);
  const open = async (url, extra = {}) => {
    const id = await run(`return (await browser.tabs.create(${JSON.stringify({ url, active: false, ...extra })})).id;`);
    await until(() => run(`const t = await browser.tabs.get(${id}); return t.status === "complete" && t.url === ${JSON.stringify(url)};`), 10000, `${url} to load`);
    return id;
  };
  const alive = (id) => run(`return browser.tabs.get(${id}).then(() => true, () => false);`);
  const web = () => run(`return (await browser.tabs.query({})).filter(t => t.url.startsWith("http")).map(t => t.id);`);

  // Containers are separate sessions, for the cleanup and for auto-close.
  const inDefault = await open(site("a", "/x"));
  const inC1 = await open(site("a", "/x"), { cookieStoreId: "firefox-container-1" });
  await run(`await loadTabs();`);
  check((await run(`return state.dupInfo.toClose.length;`)) === 0, "same page in two containers is no duplicate");
  await run(`await browser.storage.local.set({ tabMgrOpts: { autoCloseDups: true } });`);
  const newC1 = await open(site("a", "/x"), { cookieStoreId: "firefox-container-1" });
  await until(async () => !(await alive(inC1)), 5000, "container duplicate to close");
  check((await alive(inDefault)) && (await alive(newC1)), "auto-close stays inside the container");

  const entry = await run(`return (await browser.storage.session.get("autoClosed")).autoClosed[0];`);
  await run(`return browser.runtime.sendMessage({ type: "reopen-auto-closed", id: ${JSON.stringify(entry.id)} });`);
  await sleep(1500);
  const stores = await run(`return (await browser.tabs.query({})).filter(t => t.url.endsWith("/x")).map(t => t.cookieStoreId).sort();`);
  check(stores.join() === "firefox-container-1,firefox-container-1,firefox-default", `reopened in its container, closing nothing: ${stores.join()}`);

  const inbox = await open(site("b", "/mail#inbox"));
  await open(site("b", "/mail#sent"));
  await sleep(500);
  check(await alive(inbox), "auto-close leaves another #route open");

  const live = await web();
  await run(`await loadTabs(); await saveSnapshot({ label: "mine" }); await restoreFullSnapshot(state.snapshots.find(s => s.label === "mine"));`);
  await sleep(2500);
  const after = await web();
  check(live.every((id) => after.includes(id)) && after.length === live.length * 2, `restore keeps the ${live.length} live tabs (${after.length} open)`);
} catch (e) {
  failures++;
  console.log(`FAIL  ${e.message}`);
}
ws.close();
ff.kill();
server.close();
setTimeout(() => rmSync(work, { recursive: true, force: true }), 1000);
console.log(failures ? `\n${failures} check(s) failed` : "\nall checks passed");
process.exitCode = failures ? 1 : 0;
