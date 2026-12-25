// End-to-end test for Hurtle Tab Manager in headless Chromium:
// opens a multi-domain tab set with exact/clean duplicates, checks the popup's
// Tabs panel, opens tabs.html, runs a dry-run pipeline (dedupe + sort & group),
// exempts one duplicate, applies the plan, verifies native chrome.tabGroups
// creation + duplicate closure + snapshot undo restore.
//
//   node extension/test/tabs-e2e.mjs
//   E2E_SHOTS=/tmp/shots node extension/test/tabs-e2e.mjs

import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "../..");
const ext = join(root, "extension/dist/chrome");
const chromeId = readFileSync(join(root, "extension/chrome-id.txt"), "utf8").trim();
const work = mkdtempSync(join(tmpdir(), "hurtle-tabs-e2e-"));
const profile = join(work, "profile");
mkdirSync(profile, { recursive: true });
const shotsDir = process.env.E2E_SHOTS || "";
if (shotsDir) mkdirSync(shotsDir, { recursive: true });

// Minimal local HTTP server answering every path with a clear title.
const server = createServer((req, res) => {
  const url = new URL(req.url, "http://127.0.0.1");
  const title = url.searchParams.get("title") || `Page ${url.pathname}`;
  res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  res.end(`<!doctype html><title>${title}</title><h1>${title}</h1>`);
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const portHttp = server.address().port;

// Use localhost and 127.0.0.1 plus *.localhost (resolves to loopback in Chromium)
// so we get distinct domains and native browser tab groups cleanly offline.
const pages = [
  `http://github.localhost:${portHttp}/rust-lang/rust?title=rust-lang/rust`,
  `http://github.localhost:${portHttp}/rust-lang/rust?title=rust-lang/rust&utm_source=resume#readme`,
  `http://www.github.localhost:${portHttp}/rust-lang/rust/?title=rust-lang/rust&fbclid=abc`,
  `http://github.localhost:${portHttp}/rust-lang/cargo?title=rust-lang/cargo`,
  `http://github.localhost:${portHttp}/arafays/hurtle?title=arafays/hurtle`,
  `http://docs.localhost:${portHttp}/guide/intro?title=Docs%20Intro`,
  `http://docs.localhost:${portHttp}/guide/intro?title=Docs%20Intro&si=share123`,
  `http://docs.localhost:${portHttp}/guide/api?title=Docs%20API`,
  `http://news.localhost:${portHttp}/item/42?title=HN%20Thread%2042`,
  `http://news.localhost:${portHttp}/item/42?title=HN%20Thread%2042#c9`,
  `http://news.localhost:${portHttp}/item/99?title=HN%20Thread%2099`,
  `http://solo.localhost:${portHttp}/page?title=Solo%20Page`,
];

const browser =
  process.env.HURTLE_BROWSER ||
  ["/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome", "/usr/bin/brave"].find((p) => existsSync(p));
if (!browser) throw new Error("No Chromium-family browser found");

const cdpPort = 9300 + Math.floor(Math.random() * 500);
const chrome = spawn(
  browser,
  [
    "--headless=new",
    `--user-data-dir=${profile}`,
    `--remote-debugging-port=${cdpPort}`,
    `--disable-extensions-except=${ext}`,
    `--load-extension=${ext}`,
    "--disable-features=DisableLoadExtensionCommandLineSwitch",
    "--no-first-run",
    "--no-default-browser-check",
    "--host-resolver-rules=MAP *.localhost 127.0.0.1",
    "--window-size=1360,860",
    "about:blank",
  ],
  { stdio: "ignore" },
);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
const check = (ok, what) => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${what}`);
  if (!ok) failures++;
};

async function until(fn, ms = 12000, what = "condition") {
  const end = Date.now() + ms;
  for (;;) {
    const v = await Promise.resolve().then(fn).catch(() => undefined);
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(150);
  }
}

const version = await until(() => fetch(`http://127.0.0.1:${cdpPort}/json/version`).then((r) => r.json()), 15000, "chromium");
const ws = new WebSocket(version.webSocketDebuggerUrl);
await new Promise((r) => (ws.onopen = r));
let nextId = 1;
const pending = new Map();
ws.onmessage = (ev) => {
  const msg = JSON.parse(ev.data);
  if (msg.id && pending.has(msg.id)) {
    const { resolve: res, reject: rej } = pending.get(msg.id);
    pending.delete(msg.id);
    msg.error ? rej(new Error(msg.error.message)) : res(msg.result);
  }
};
const send = (method, params = {}, sessionId) =>
  new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params, sessionId }));
  });
const attach = async (targetId) => (await send("Target.attachToTarget", { targetId, flatten: true })).sessionId;
const evaluate = async (sessionId, expression) => {
  const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, sessionId);
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
  return r.result.value;
};
const targets = async () => (await send("Target.getTargets")).targetInfos;
async function shoot(sessionId, name, opts = {}) {
  if (!shotsDir) return;
  if (opts.width && opts.height) {
    await send("Emulation.setDeviceMetricsOverride", { width: opts.width, height: opts.height, deviceScaleFactor: 1, mobile: false }, sessionId);
  }
  if (opts.dark != null) {
    await send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: opts.dark ? "dark" : "light" }] }, sessionId);
  }
  await sleep(120);
  const { data } = await send("Page.captureScreenshot", { format: "png" }, sessionId);
  writeFileSync(join(shotsDir, name), Buffer.from(data, "base64"));
}

try {
  const sw = await until(
    async () => (await targets()).find((t) => t.type === "service_worker" && t.url.startsWith(`chrome-extension://${chromeId}/`)),
    15000,
    "extension service worker",
  );
  check(true, `extension loaded (${chromeId})`);
  const swSession = await attach(sw.targetId);

  // Open all test pages via CDP Target.createTarget so they load in parallel in the same window.
  for (const url of pages) await send("Target.createTarget", { url });
  await until(
    () => evaluate(swSession, `chrome.tabs.query({}).then(t => t.filter(x => x.status === 'complete' && x.url.includes('localhost')).length === ${pages.length})`),
    15000,
    "all test tabs loaded",
  );
  check(true, `opened ${pages.length} test tabs across 4 domains with 4 duplicates`);

  // 1. Popup Tabs panel
  const { targetId: popId } = await send("Target.createTarget", { url: `chrome-extension://${chromeId}/popup.html` });
  const pop = await attach(popId);
  await until(() => evaluate(pop, `!!document.getElementById('tab-tabs')`), 5000, "popup tabs button");
  await evaluate(pop, `document.getElementById('tab-tabs').click()`);
  const popSummary = await until(
    () => evaluate(pop, `(() => { const s = document.getElementById('tabsSummary')?.textContent || ''; return s.includes('duplicates') ? s : null; })()`),
    5000,
    "popup tab summary",
  );
  check(popSummary.includes("4 duplicates"), `popup Tabs panel reports 4 duplicates: "${popSummary}"`);
  const navOverflow = await evaluate(pop, `(() => { const n = document.querySelector('nav.tabs'); return n.scrollWidth <= n.clientWidth + 1; })()`);
  check(navOverflow, "popup nav bar fits without horizontal overflow");
  await shoot(pop, "popup-tabs-light.png", { width: 400, height: 540, dark: false });
  await shoot(pop, "popup-tabs-dark.png", { width: 400, height: 540, dark: true });
  await send("Target.closeTarget", { targetId: popId });

  // 2. Full-page Tab Manager
  const { targetId: mgrId } = await send("Target.createTarget", { url: `chrome-extension://${chromeId}/tabs.html` });
  const mgr = await attach(mgrId);
  await send("Emulation.setDeviceMetricsOverride", { width: 1360, height: 860, deviceScaleFactor: 1, mobile: false }, mgr);
  const topStats = await until(
    () => evaluate(mgr, `(() => { const s = document.getElementById('topStats')?.textContent || ''; return s.includes('duplicates') ? s : null; })()`),
    5000,
    "tabs.html stats",
  );
  check(topStats.includes("4 duplicates"), `tabs.html live header shows 4 duplicates: "${topStats}"`);

  // Switch to Pipeline tab and run Dry Run (dedupe + group)
  await evaluate(mgr, `document.querySelector('#wbTabs button[data-mode="pipeline"]').click()`);
  await evaluate(mgr, `document.getElementById('btnDryPipeline').click()`);
  const dryText = await until(
    () => evaluate(mgr, `(() => { const b = document.getElementById('dryRunBox'); return b && !b.hidden ? document.getElementById('drMetrics').textContent : null; })()`),
    5000,
    "dry run preview",
  );
  check(dryText.includes("−4 close") && dryText.includes("3 groups"), `dry run preview shows −4 close and 3 groups: "${dryText}"`);

  // Ensure dry run touched zero tabs!
  const beforeApplyCount = await evaluate(swSession, `chrome.tabs.query({}).then(t => t.length)`);
  check(beforeApplyCount === pages.length + 2, `dry run modified zero tabs (count still ${beforeApplyCount})`);

  await shoot(mgr, "tabs-dryrun-light.png", { width: 1360, height: 860, dark: false });
  await shoot(mgr, "tabs-dryrun-dark.png", { width: 1360, height: 860, dark: true });

  // Exempt 1 duplicate in the dry run preview, verify close count drops from 4 -> 3!
  await evaluate(mgr, `document.querySelector('#drBody input[type="checkbox"]').click()`);
  const afterExempt = await until(
    () => evaluate(mgr, `(() => { const t = document.getElementById('drMetrics').textContent; return t.includes('−3 close') ? t : null; })()`),
    3000,
    "exempted dry run update",
  );
  check(afterExempt.includes("−3 close"), `unchecking 1 duplicate in dry run updates plan to −3 close`);

  // Apply the plan!
  await evaluate(mgr, `document.getElementById('btnDrApply').click()`);
  const bannerMsg = await until(
    () => evaluate(mgr, `(() => { const b = document.getElementById('banner'); return b && !b.hidden ? document.getElementById('bannerText').textContent : null; })()`),
    10000,
    "apply completion banner",
  );
  check(bannerMsg.includes("closed 3 tabs") && bannerMsg.includes("created 3 groups"), `apply succeeded: "${bannerMsg}"`);

  // Verify live browser state: 3 fewer tabs, 3 native tabGroups created, Tab Manager tab still alive!
  const postState = await evaluate(
    swSession,
    `(async () => {
      const tabs = await chrome.tabs.query({});
      const groups = await chrome.tabGroups.query({});
      return {
        tabCount: tabs.length,
        selfAlive: tabs.some(t => t.url.endsWith('/tabs.html')),
        groups: groups.map(g => ({ title: g.title, color: g.color, collapsed: g.collapsed })).sort((a,b) => a.title.localeCompare(b.title)),
      };
    })()`,
  );
  check(postState.tabCount === beforeApplyCount - 3, `live tab count dropped by 3 (${beforeApplyCount} -> ${postState.tabCount})`);
  check(postState.selfAlive, "Tab Manager tab survived its own cleanup");
  check(
    postState.groups.length === 3 && postState.groups.map((g) => g.title).join(",") === "docs.localhost,github.localhost,news.localhost",
    `created 3 native Chrome tabGroups: ${JSON.stringify(postState.groups)}`,
  );

  // Test Restore Closed Tabs (Undo) from the post-apply banner!
  await evaluate(mgr, `document.querySelector('#bannerActions button').click()`);
  await until(
    () => evaluate(swSession, `chrome.tabs.query({}).then(t => t.length === ${beforeApplyCount})`),
    8000,
    "undo restore closed tabs",
  );
  check(true, `Undo restored all 3 closed tabs (count back to ${beforeApplyCount})`);

  // Test Sort & Group -> Domain + keyword (notehd + hdnote right next to each other)
  await send("Target.createTarget", { url: `http://notehd.localhost:${portHttp}/a?title=NoteHD` });
  await send("Target.createTarget", { url: `http://hdnote.localhost:${portHttp}/b?title=HDNote` });
  await until(
    () => evaluate(swSession, `chrome.tabs.query({}).then(t => t.some(x => x.url.includes('notehd.localhost')) && t.some(x => x.url.includes('hdnote.localhost')))`),
    8000,
    "notehd & hdnote tabs loaded",
  );
  await evaluate(mgr, `document.getElementById('btnRefresh').click()`);
  await evaluate(mgr, `document.querySelector('#wbTabs button[data-mode="organize"]').click()`);
  await evaluate(mgr, `(() => {
    const sel = document.getElementById('optGroupBy');
    sel.value = 'domain-keyword';
    sel.dispatchEvent(new Event('change'));
    const kw = document.getElementById('optGroupKeywords');
    kw.value = 'note';
    kw.dispatchEvent(new Event('input'));
  })()`);
  await evaluate(mgr, `document.getElementById('btnDryGroup').click()`);
  const kwDry = await until(
    () => evaluate(mgr, `(() => { const b = document.getElementById('dryRunBox'); return b && !b.hidden ? document.getElementById('drBody').textContent + '|' + document.getElementById('drMetrics').textContent : null; })()`),
    5000,
    "domain-keyword dry run preview",
  );
  check(kwDry.includes("groups"), `domain-keyword dry run rendered groups: "${kwDry.split('|')[1]}"`);
  await evaluate(mgr, `document.getElementById('btnDrApply').click()`);
  await until(
    () => evaluate(swSession, `chrome.tabGroups.query({}).then(gs => gs.some(g => g.title === 'note'))`),
    8000,
    "note tabGroup created",
  );
  const adjacent = await evaluate(
    swSession,
    `(async () => {
      const tabs = (await chrome.tabs.query({})).sort((a, b) => a.index - b.index);
      const i1 = tabs.findIndex(t => t.url.includes('hdnote.localhost'));
      const i2 = tabs.findIndex(t => t.url.includes('notehd.localhost'));
      return { i1, i2, adjacent: i1 >= 0 && i2 >= 0 && Math.abs(i1 - i2) === 1 };
    })()`,
  );
  check(adjacent.adjacent, `notehd & hdnote placed right next to each other (indices ${adjacent.i1}, ${adjacent.i2})`);

  // Auto-close older duplicates: enable setting, open an existing localhost URL in a new tab,
  // verify the older tab closes and the new tab stays.
  const autoSetup = await evaluate(
    swSession,
    `(async () => {
      const saved = (await chrome.storage.local.get('tabMgrOpts')).tabMgrOpts || {};
      await chrome.storage.local.set({ tabMgrOpts: { ...saved, autoCloseDups: true } });
      const tabs = await chrome.tabs.query({});
      const existing = tabs.find(t => t.url && t.url.includes('localhost') && !t.pinned);
      const created = await chrome.tabs.create({ url: existing.url, active: false });
      return { url: existing.url, oldId: existing.id, newId: created.id };
    })()`,
  );
  const autoResult = await until(
    () =>
      evaluate(
        swSession,
        `(async () => {
          const matching = (await chrome.tabs.query({})).filter(t => t.url === ${JSON.stringify(autoSetup.url)});
          return matching.length === 1 && matching[0].id === ${autoSetup.newId} ? matching : null;
        })()`,
      ),
    8000,
    "older duplicate tab auto-closed while new tab stayed",
  );
  check(
    autoResult.length === 1 && autoResult[0].id === autoSetup.newId && autoResult[0].id !== autoSetup.oldId,
    `auto-close older duplicate kept new tab #${autoSetup.newId} and closed old tab #${autoSetup.oldId}`,
  );
} finally {
  ws.close();
  chrome.kill("SIGTERM");
  server.close();
  rmSync(work, { recursive: true, force: true });
}

if (failures > 0) process.exit(1);
console.log("ALL TAB MANAGER E2E CHECKS PASSED");
