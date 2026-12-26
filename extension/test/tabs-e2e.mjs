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
import { arrangeChecks } from "./arrange-checks.mjs";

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
  if (url.pathname === "/slow.bin") {
    res.writeHead(200, { "content-type": "application/octet-stream", "content-length": 200_000 });
    let sent = 0;
    const timer = setInterval(() => {
      res.write(Buffer.alloc(10_000));
      if ((sent += 10_000) >= 200_000) {
        clearInterval(timer);
        res.end();
      }
    }, 100);
    res.on("close", () => clearInterval(timer));
    return;
  }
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

  // ---------- 0.5.2: auto-close safety, backups, options ----------
  const inSw = (body) => evaluate(swSession, `(async () => { ${body} })()`);
  const loaded = (id) => until(() => inSw(`const t = await chrome.tabs.get(${id}); return t.status === 'complete' && t.url.startsWith('http');`), 8000, `tab ${id} loaded`);
  const openTab = async (url) => {
    const id = await inSw(`return (await chrome.tabs.create({ url: ${JSON.stringify(url)}, active: false })).id;`);
    await loaded(id);
    return id;
  };
  const alive = (id) => inSw(`return chrome.tabs.get(${id}).then(() => true, () => false);`);
  const closedList = () => inSw(`return (await chrome.storage.session.get('autoClosed')).autoClosed || [];`);

  // The open Tab Manager follows a change made elsewhere, and doesn't revert it.
  check(await until(() => evaluate(mgr, `document.getElementById('optAutoCloseDups').checked`), 3000, "toggle sync"), "Tab Manager picks up auto-close switched on elsewhere");
  await evaluate(mgr, `(() => { const s = document.getElementById('optSortDir'); s.value = 'desc'; s.dispatchEvent(new Event('change')); })()`);
  const opts = await until(() => inSw(`const o = (await chrome.storage.local.get('tabMgrOpts')).tabMgrOpts; return o.sortDir === 'desc' ? o : null;`), 3000, "option saved");
  check(opts.autoCloseDups === true, "changing another option keeps auto-close as stored");

  // Hash routes are different pages.
  const app = `http://app.localhost:${portHttp}/mail?title=Mail`;
  const inbox = await openTab(`${app}#inbox`);
  const sent = await openTab(`${app}#sent`);
  await sleep(500);
  check((await alive(inbox)) && (await alive(sent)), "auto-close leaves #inbox open when #sent opens");

  // A real duplicate closes, is recorded, and reopens without closing the other copy.
  const sent2 = await openTab(`${app}#sent`);
  await until(async () => !(await alive(sent)), 5000, "duplicate closed");
  const entry = (await closedList())[0];
  check(entry?.url === `${app}#sent`, "auto-closed tab is recorded");
  const { targetId: pop2Id } = await send("Target.createTarget", { url: `chrome-extension://${chromeId}/popup.html` });
  const pop2 = await attach(pop2Id);
  await until(() => evaluate(pop2, `document.querySelectorAll('#autoClosed button').length > 0`), 5000, "auto-closed list");
  await evaluate(pop2, `document.getElementById('tab-tabs').click()`);
  await shoot(pop2, "popup-auto-closed.png", { width: 400, height: 540, dark: false });
  await evaluate(pop2, `document.querySelector('#autoClosed button').click()`);
  await until(async () => !(await closedList()).some((e) => e.id === entry.id), 5000, "entry reopened");
  await sleep(1000);
  const copies = await inSw(`return (await chrome.tabs.query({})).filter(t => t.url === ${JSON.stringify(app + "#sent")}).length;`);
  check(copies === 2 && (await alive(sent2)), `reopening keeps both copies (${copies})`);
  await send("Target.closeTarget", { targetId: pop2Id });

  // Restoring a session must not close the live originals.
  await evaluate(mgr, `loadTabs().then(() => saveSnapshot({ label: 'mine' })).then(() => true)`);
  const live = await inSw(`return (await chrome.tabs.query({})).filter(t => t.url.startsWith('http')).map(t => t.id);`);
  await evaluate(mgr, `restoreFullSnapshot(state.snapshots.find(s => s.label === 'mine')).then(() => true)`);
  await until(() => inSw(`return (await chrome.tabs.query({})).every(t => t.status === 'complete');`), 15000, "restored tabs loaded");
  await sleep(1000);
  const after = await inSw(`return (await chrome.tabs.query({})).filter(t => t.url.startsWith('http')).map(t => t.id);`);
  check(live.every((id) => after.includes(id)) && after.length === live.length * 2, `restore keeps all ${live.length} live tabs (${after.length} open)`);
  // ...and auto-close works again afterwards.
  const again = await openTab(`${app}#inbox`);
  await until(async () => !(await alive(inbox)), 5000, "auto-close resumed");
  check(await alive(again), "auto-close resumes after the restore");

  // No backup, no changes.
  const openCount = () => inSw(`return (await chrome.tabs.query({})).filter(t => t.url.startsWith('http')).length;`);
  const beforeFail = await openCount();
  await evaluate(mgr, `loadTabs().then(() => { chrome.storage.local.set = () => Promise.reject(new Error('quota test')); runDryRun({ dedupe: true }, 'Close duplicate tabs'); return applyDryRunPlan(); }).then(() => true)`);
  const failMsg = await evaluate(mgr, `document.getElementById('bannerText').textContent`);
  check(failMsg.includes("Nothing was changed") && (await openCount()) === beforeFail, `failed backup stops the apply: "${failMsg}"`);

  // The download dialog can't open: the browser's download goes on, nothing is left pending.
  // Into the throwaway dir, not the user's Downloads.
  await send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: work });
  const dl = await inSw(`
    const real = chrome.windows.create;
    chrome.windows.create = () => Promise.reject(new Error('no window'));
    try {
      const id = await chrome.downloads.download({ url: 'http://127.0.0.1:${portHttp}/slow.bin' });
      for (let i = 0; i < 40; i++) {
        const { status } = await chrome.storage.local.get('status');
        const [item] = await chrome.downloads.search({ id });
        if (status?.message.includes('no window') && item && !item.paused) {
          const pending = Object.keys(await chrome.storage.session.get(null)).filter(k => k.startsWith('pending:'));
          return { state: item.state, paused: item.paused, pending: pending.length };
        }
        await new Promise(r => setTimeout(r, 100));
      }
      return { status: (await chrome.storage.local.get('status')).status, items: await chrome.downloads.search({}) };
    } finally {
      chrome.windows.create = real;
    }`);
  check(dl.paused === false && dl.state !== "interrupted" && dl.pending === 0, `failed dialog hands the download back: ${JSON.stringify(dl)}`);

  // ---------- grouping and order ----------
  await send("Target.closeTarget", { targetId: mgrId });
  const { targetId: arrId } = await send("Target.createTarget", { url: `chrome-extension://${chromeId}/tabs.html` });
  const arr = await attach(arrId);
  await send("Emulation.setDeviceMetricsOverride", { width: 1360, height: 860, deviceScaleFactor: 1, mobile: false }, arr);
  await until(() => evaluate(arr, `state.selfTabId != null && state.allTabs.length > 0`), 5000, "Tab Manager");
  await arrangeChecks({
    run: (body) => evaluate(arr, `(async () => { ${body} })()`),
    site: (host, path) => `http://${host}.localhost:${portHttp}${path}`,
    check, until, sleep,
  });

  // ---------- private windows (needs "Allow in Incognito", which restarts the extension) ----------
  const { targetId: extId } = await send("Target.createTarget", { url: "chrome://extensions/" });
  const extPage = await attach(extId);
  await until(() => evaluate(extPage, `!!chrome.developerPrivate?.updateExtensionConfiguration`), 5000, "extensions page");
  // Without developer mode, Chromium leaves the restarted unpacked extension disabled.
  await evaluate(extPage, `chrome.developerPrivate.updateProfileConfiguration({ inDeveloperMode: true }).then(() => true)`);
  await evaluate(extPage, `chrome.developerPrivate.updateExtensionConfiguration({ extensionId: '${chromeId}', incognitoAccess: true }).then(() => true)`);
  await until(() => evaluate(extPage, `chrome.developerPrivate.getExtensionInfo('${chromeId}').then(i => i.state === 'ENABLED' && i.incognitoAccess.isActive)`), 8000, "extension enabled in incognito");
  await sleep(1000);
  // An extension page as the vantage point: it survives the worker being unloaded.
  const { targetId: pageId } = await send("Target.createTarget", { url: `chrome-extension://${chromeId}/log.html` });
  const page = await attach(pageId);
  await until(() => evaluate(page, `chrome.extension.isAllowedIncognitoAccess()`), 8000, "incognito access");
  const inPage = (body) => evaluate(page, `(async () => { ${body} })()`);
  const purl = `http://private.localhost:${portHttp}/p?title=Private`;
  await inPage(`await chrome.storage.local.set({ tabMgrOpts: { autoCloseDups: true } });`);
  const normalId = await inPage(`return (await chrome.tabs.create({ url: '${purl}', active: false })).id;`);
  const priv = await inPage(`const w = await chrome.windows.create({ incognito: true, url: '${purl}' }); return { win: w.id, tab: w.tabs[0].id };`);
  const privTabs = () => inPage(`return (await chrome.tabs.query({})).filter(t => t.incognito && t.url === '${purl}').map(t => t.id);`);
  await until(async () => (await privTabs()).length === 1, 8000, "private tab");
  const privNew = await inPage(`return (await chrome.tabs.create({ windowId: ${priv.win}, url: '${purl}' })).id;`);
  await until(async () => { const t = await privTabs(); return t.length === 1 && t[0] === privNew; }, 8000, "private duplicate closed");
  check(await inPage(`return chrome.tabs.get(${normalId}).then(() => true, () => false);`), "auto-close works in a private window and leaves the normal window's copy");
  const pe = await inPage(`return (await chrome.storage.session.get('autoClosed')).autoClosed.find(e => e.incognito);`);
  const onDisk = await inPage(`return JSON.stringify(await chrome.storage.local.get(null)).includes('private.localhost');`);
  check(pe?.url === purl && !onDisk, "private closure is recorded in memory only");
  const { targetId: pop3Id } = await send("Target.createTarget", { url: `chrome-extension://${chromeId}/popup.html` });
  const pop3 = await attach(pop3Id);
  await sleep(1000);
  check(!(await evaluate(pop3, `document.getElementById('autoClosed').textContent.includes('Private')`)), "a normal window's popup doesn't list it");
  await inPage(`await chrome.runtime.sendMessage({ type: 'reopen-auto-closed', id: '${pe.id}' });`);
  await sleep(1000);
  check((await privTabs()).length === 2, "it reopens in the private window");
  await inPage(`await chrome.tabs.create({ windowId: ${priv.win}, url: '${purl}' });`);
  await until(() => inPage(`return (await chrome.storage.session.get('autoClosed')).autoClosed.some(e => e.incognito);`), 8000, "private entry");
  await inPage(`await chrome.windows.remove(${priv.win});`);
  await until(() => inPage(`return !(await chrome.storage.session.get('autoClosed')).autoClosed.some(e => e.incognito);`), 5000, "private entries forgotten");
  check(true, "private entries are forgotten with the last private window");
} finally {
  ws.close();
  chrome.kill("SIGTERM");
  server.close();
  rmSync(work, { recursive: true, force: true });
}

if (failures > 0) process.exit(1);
console.log("ALL TAB MANAGER E2E CHECKS PASSED");
