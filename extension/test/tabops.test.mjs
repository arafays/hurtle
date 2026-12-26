import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import vm from "node:vm";

const src = readFileSync(resolve(import.meta.dirname, "../src/tabops.js"), "utf8");
vm.runInThisContext(src, { filename: "tabops.js" });
const Ops = globalThis.HurtleTabOps;

const DAY = 86400 * 1000;
const NOW = 1_760_000_000_000;

function mkTab(id, url, extra = {}) {
  return {
    id,
    windowId: 1,
    index: id - 1,
    url,
    title: extra.title ?? `Tab ${id}`,
    pinned: false,
    active: false,
    audible: false,
    discarded: false,
    groupId: -1,
    lastAccessed: NOW - id * 60_000,
    ...extra,
  };
}

test("domainKey handles registrable domains, multi-part TLDs, host, and smart prefixes", () => {
  assert.equal(Ops.domainKey("https://docs.github.com/en/actions", "domain"), "github.com");
  assert.equal(Ops.domainKey("https://www.bbc.co.uk/news/world", "domain"), "bbc.co.uk");
  assert.equal(Ops.domainKey("https://arafays.github.io/hurtle/", "domain"), "arafays.github.io");
  assert.equal(Ops.domainKey("https://docs.github.com/en/actions", "host"), "docs.github.com");
  assert.equal(Ops.domainKey("https://www.reddit.com/r/rust/comments/abc", "prefix"), "reddit.com/r/rust");
  assert.equal(Ops.domainKey("https://github.com/rust-lang/rust/issues/1", "prefix"), "github.com/rust-lang");
  assert.equal(Ops.domainKey("http://127.0.0.1:8080/api", "domain"), "127.0.0.1");
  assert.equal(Ops.domainKey("chrome://settings/privacy", "domain"), "chrome://settings");
});

test("canonicalUrl supports exact, no-hash, clean, no-query, and domain modes", () => {
  const a = "https://www.example.com/post/?utm_source=x&b=2&a=1#sec1";
  const b = "http://example.com/post?a=1&b=2&fbclid=zzz#sec2";

  assert.notEqual(Ops.canonicalUrl(a, { matchMode: "exact" }).key, Ops.canonicalUrl(b, { matchMode: "exact" }).key);
  assert.equal(Ops.canonicalUrl(a, { matchMode: "clean" }).key, Ops.canonicalUrl(b, { matchMode: "clean" }).key);

  const yt1 = "https://www.youtube.com/watch?v=abc123&t=42s";
  const yt2 = "https://youtube.com/watch?v=abc123&t=99s&si=xyz";
  // By default `t` is preserved so different timestamps aren't silently merged unless user ignores `t`.
  assert.notEqual(Ops.canonicalUrl(yt1, { matchMode: "clean" }).key, Ops.canonicalUrl(yt2, { matchMode: "clean" }).key);
  assert.equal(
    Ops.canonicalUrl(yt1, { matchMode: "clean", ignoreParams: "t" }).key,
    Ops.canonicalUrl(yt2, { matchMode: "clean", ignoreParams: "t" }).key,
  );

  // no-query merges different query params on same path
  assert.equal(Ops.canonicalUrl(yt1, { matchMode: "no-query" }).key, Ops.canonicalUrl(yt2, { matchMode: "no-query" }).key);

  // domain mode collapses same domain
  assert.equal(
    Ops.canonicalUrl("https://news.ycombinator.com/item?id=1", { matchMode: "domain" }).key,
    Ops.canonicalUrl("https://news.ycombinator.com/newest", { matchMode: "domain" }).key,
  );
});

test("findDuplicates respects keepPolicy, protections, scope, and selfTabId", () => {
  const tabs = [
    mkTab(1, "https://github.com/org/repo", { pinned: true, lastAccessed: NOW - 5 * DAY }),
    mkTab(2, "https://www.github.com/org/repo?utm_source=mail#readme", { lastAccessed: NOW - 1000 }),
    mkTab(3, "https://github.com/org/repo/", { windowId: 2, lastAccessed: NOW - 2000 }),
    mkTab(4, "https://example.com/article", { lastAccessed: NOW - 3 * DAY, discarded: true }),
    mkTab(5, "https://example.com/article#top", { lastAccessed: NOW - 1000, discarded: false }),
    mkTab(6, "https://mail.google.com/mail/u/0/#inbox"),
    mkTab(7, "https://mail.google.com/mail/u/0/#inbox"),
    mkTab(8, "chrome-extension://id/tabs.html"),
    mkTab(9, "chrome-extension://id/tabs.html"),
  ];

  const r = Ops.findDuplicates(tabs, {
    matchMode: "clean",
    scope: "all",
    keepPolicy: "recent",
    protectPinned: true,
    excludeDomains: "mail.google.com",
    selfTabId: 8,
  });

  // Tab 1 is pinned so tabs 2 & 3 close even though tab 2 is newer.
  const closeIds = new Set(r.toClose.map((c) => c.tabId));
  assert.ok(closeIds.has(2));
  assert.ok(closeIds.has(3));
  assert.ok(!closeIds.has(1));

  // Tab 5 is more recent than tab 4 -> tab 4 closes.
  assert.ok(closeIds.has(4));
  assert.ok(!closeIds.has(5));

  // mail.google.com is excluded -> neither 6 nor 7 closes.
  assert.ok(!closeIds.has(6));
  assert.ok(!closeIds.has(7));

  // Per-window scope leaves tab 3 alone (it's the only copy in window 2).
  const rw = Ops.findDuplicates(tabs, { matchMode: "clean", scope: "per-window", protectPinned: true });
  const closeWin = new Set(rw.toClose.map((c) => c.tabId));
  assert.ok(closeWin.has(2));
  assert.ok(!closeWin.has(3));
});

test("planSort preserves pinned tabs and orders unpinned tabs cleanly", () => {
  const tabs = [
    mkTab(1, "https://z.com/", { pinned: true, index: 0 }),
    mkTab(2, "https://zebra.com/a", { index: 1 }),
    mkTab(3, "https://alpha.com/b", { index: 2 }),
    mkTab(4, "https://alpha.com/a", { index: 3 }),
  ];
  const s = Ops.planSort(tabs, { sortBy: "domain", direction: "asc" });
  assert.equal(s.windowPlans.length, 1);
  assert.equal(s.windowPlans[0].startIndex, 1);
  assert.deepEqual(s.windowPlans[0].orderedTabIds, [4, 3, 2]);
  assert.equal(s.summary.movedCount, 2); // tab 3 stays at index 2
});

test("planGroups groups by domain/prefix with minGroupSize and deterministic colors", () => {
  const tabs = [
    mkTab(1, "https://pinned.example/", { pinned: true, index: 0 }),
    mkTab(2, "https://github.com/a/1", { index: 1 }),
    mkTab(3, "https://lonely.org/x", { index: 2 }),
    mkTab(4, "https://github.com/a/2", { index: 3 }),
    mkTab(5, "https://docs.github.com/b", { index: 4 }),
    mkTab(6, "https://reddit.com/r/rust/1", { index: 5 }),
    mkTab(7, "https://reddit.com/r/rust/2", { index: 6 }),
  ];

  const g = Ops.planGroups(tabs, { groupBy: "domain", minGroupSize: 2, collapseGroups: true, sortGroupsBy: "count" });
  assert.equal(g.groups.length, 2);
  assert.equal(g.groups[0].title, "github.com");
  assert.equal(g.groups[0].tabIds.length, 3);
  assert.equal(g.groups[0].collapsed, true);
  assert.equal(g.groups[1].title, "reddit.com");
  assert.equal(g.summary.singletonCount, 1);
  // Deterministic color
  assert.equal(g.groups[0].color, Ops.colorForKey("github.com"));

  // Prefix grouping creates reddit.com/r/rust and github.com/a
  const gp = Ops.planGroups(tabs, { groupBy: "prefix", minGroupSize: 2 });
  const names = gp.groups.map((x) => x.title).sort();
  assert.deepEqual(names, ["github.com/a", "reddit.com/r/rust"]);
});

test("planPipeline simulates closures before grouping and supports dry-run exemptions", () => {
  const tabs = [
    mkTab(1, "https://github.com/a/1", { index: 0, lastAccessed: NOW - 1000 }),
    mkTab(2, "https://github.com/a/1?utm_campaign=x", { index: 1, lastAccessed: NOW - 5000 }),
    mkTab(3, "https://github.com/a/2", { index: 2, lastAccessed: NOW - 2000 }),
    mkTab(4, "https://old.example/page", { index: 3, lastAccessed: NOW - 10 * DAY }),
  ];

  const plan = Ops.planPipeline(
    tabs,
    { dedupe: true, closeStale: true, group: true },
    { matchMode: "clean", olderThanDays: 7, now: NOW, groupBy: "domain", minGroupSize: 2 },
  );

  assert.equal(plan.summary.closeCount, 2); // tab 2 (dup) + tab 4 (stale)
  assert.equal(plan.groups.length, 1);
  assert.deepEqual(plan.groups[0].tabIds, [1, 3]);

  // Exempting tab 4 via replan leaves 1 closure and keeps tab 4 in surviving plan
  const replanned = Ops.planPipeline(
    tabs,
    { dedupe: true, closeStale: true, group: true },
    { matchMode: "clean", olderThanDays: 7, now: NOW, groupBy: "domain", minGroupSize: 2, exemptCloseIds: [4] },
  );
  assert.equal(replanned.summary.closeCount, 1);
  assert.equal(replanned.toClose[0].tabId, 2);

  // Overriding which duplicate to keep flips the closure from tab 2 to tab 1
  const key = plan.dedupe.clusters[0].key;
  const flipped = Ops.findDuplicates(tabs, { matchMode: "clean", keepOverrides: { [key]: 2 } });
  assert.equal(flipped.clusters[0].keep.id, 2);
  assert.equal(flipped.toClose[0].tabId, 1);
});

test("scales smoothly to 1,500 tabs across multiple windows and days", () => {
  const domains = Array.from({ length: 60 }, (_, i) => `site${i}.example.com`);
  const tabs = [];
  for (let i = 1; i <= 1500; i++) {
    const page = i % 350; // guarantees 1,150 duplicates across days
    const d = domains[page % domains.length];
    const win = (i % 4) + 1;
    const tracking = i % 3 === 0 ? `?utm_source=resume_${i % 5}` : "";
    tabs.push(
      mkTab(i, `https://${d}/article/${page}${tracking}`, {
        windowId: win,
        index: Math.floor(i / 4),
        lastAccessed: NOW - (i % 14) * DAY,
        discarded: i % 2 === 0,
      }),
    );
  }

  const t0 = performance.now();
  const plan = Ops.planPipeline(
    tabs,
    { dedupe: true, group: true, discard: true },
    { matchMode: "clean", groupBy: "domain", minGroupSize: 2, olderThanHours: 24, now: NOW },
  );
  const elapsed = performance.now() - t0;

  assert.ok(plan.summary.closeCount > 1000, `expected >1000 duplicates, got ${plan.summary.closeCount}`);
  assert.ok(plan.summary.groupCount > 0);
  assert.ok(elapsed < 500, `expected 1500-tab pipeline under 500ms, took ${elapsed.toFixed(1)}ms`);
});

test("parseKeywordRules parses simple lists and named alias rules", () => {
  assert.deepEqual(Ops.parseKeywordRules("note, docs"), [
    { label: "note", patterns: ["note"] },
    { label: "docs", patterns: ["docs"] },
  ]);
  assert.deepEqual(Ops.parseKeywordRules("Notes: notehd, hdnote; Dev = github, gitlab"), [
    { label: "Notes", patterns: ["notehd", "hdnote"] },
    { label: "Dev", patterns: ["github", "gitlab"] },
  ]);
});

test("domain-keyword grouping & sorting places notehd and hdnote right next to each other", () => {
  const tabs = [
    mkTab(1, "https://alpha.com/home", { index: 0 }),
    mkTab(2, "https://notehd.com/p1", { index: 1 }),
    mkTab(3, "https://medium.com/post", { index: 2 }),
    mkTab(4, "https://hdnote.com/p2", { index: 3 }),
    mkTab(5, "https://notehd.com/p2", { index: 4 }),
    mkTab(6, "https://zebra.com/end", { index: 5 }),
  ];

  // 1. Sort-only with domain-keyword (auto-clustering without explicit keywords)
  const sortedAuto = Ops.planSort(tabs, { sortBy: "domain-keyword", direction: "asc" });
  const orderedHostsAuto = sortedAuto.windowPlans[0].orderedTabs.map((t) => new URL(t.url).hostname);
  assert.deepEqual(orderedHostsAuto, [
    "alpha.com",
    "medium.com",
    "hdnote.com",
    "notehd.com",
    "notehd.com",
    "zebra.com",
  ]);

  // 2. Group by domain-keyword with explicit keyword "note"
  const groupedKw = Ops.planGroups(tabs, {
    groupBy: "domain-keyword",
    groupKeywords: "note",
    minGroupSize: 2,
  });
  assert.equal(groupedKw.groups.length, 1);
  assert.equal(groupedKw.groups[0].title, "note");
  assert.deepEqual(groupedKw.groups[0].tabIds, [4, 2, 5]);

  // 3. Group by domain-keyword with named alias and auto-cluster off
  const groupedNamed = Ops.planGroups(tabs, {
    groupBy: "domain-keyword",
    groupKeywords: "My Notes: notehd, hdnote",
    autoClusterSimilar: false,
    minGroupSize: 2,
  });
  assert.equal(groupedNamed.groups.length, 1);
  assert.equal(groupedNamed.groups[0].title, "My Notes");
  assert.deepEqual(groupedNamed.groups[0].tabIds, [4, 2, 5]);

  // 4. Keep separate domain groups (mergeKeywordGroups: false) while placing them adjacent
  const unmerged = Ops.planGroups(
    [
      mkTab(1, "https://notehd.com/1", { index: 0 }),
      mkTab(2, "https://notehd.com/2", { index: 1 }),
      mkTab(3, "https://medium.com/1", { index: 2 }),
      mkTab(4, "https://medium.com/2", { index: 3 }),
      mkTab(5, "https://medium.com/3", { index: 4 }),
      mkTab(6, "https://hdnote.com/1", { index: 5 }),
      mkTab(7, "https://hdnote.com/2", { index: 6 }),
    ],
    {
      groupBy: "domain-keyword",
      groupKeywords: "note",
      mergeKeywordGroups: false,
      sortGroupsBy: "count",
      minGroupSize: 2,
    },
  );
  assert.deepEqual(
    unmerged.groups.map((g) => g.title),
    ["hdnote.com", "notehd.com", "medium.com"],
  );

  // 5. Standard domain grouping with sortGroupsBy: "keyword" also keeps hdnote.com & notehd.com adjacent
  const domainByKw = Ops.planGroups(
    [
      mkTab(1, "https://notehd.com/1", { index: 0 }),
      mkTab(2, "https://notehd.com/2", { index: 1 }),
      mkTab(3, "https://medium.com/1", { index: 2 }),
      mkTab(4, "https://medium.com/2", { index: 3 }),
      mkTab(5, "https://hdnote.com/1", { index: 4 }),
      mkTab(6, "https://hdnote.com/2", { index: 5 }),
    ],
    {
      groupBy: "domain",
      sortGroupsBy: "keyword",
      minGroupSize: 2,
    },
  );
  assert.deepEqual(
    domainByKw.groups.map((g) => g.title),
    ["medium.com", "hdnote.com", "notehd.com"],
  );
});

test("auto-clustering avoids false positives and respects excludeDomains & singletonPlacement", () => {
  const tabs = [
    mkTab(1, "https://github.com/a", { index: 0 }),
    mkTab(2, "https://gitlab.com/b", { index: 1 }),
    mkTab(3, "https://facebook.com/c", { index: 2 }),
    mkTab(4, "https://macbook.com/d", { index: 3 }),
    mkTab(5, "https://google.com/e", { index: 4 }),
    mkTab(6, "https://goodreads.com/f", { index: 5 }),
    mkTab(7, "https://notehd.com/1", { index: 6 }),
    mkTab(8, "https://hdnote.net/2", { index: 7 }),
  ];

  const g = Ops.planGroups(tabs, {
    groupBy: "domain-keyword",
    autoClusterSimilar: true,
    minGroupSize: 2,
    groupExcludeDomains: "github.com",
    singletonPlacement: "start",
  });

  // Only notehd.com and hdnote.net cluster together (even across .com/.net TLDs)
  assert.equal(g.groups.length, 1);
  assert.equal(g.groups[0].title, "note");
  assert.deepEqual(g.groups[0].tabIds, [8, 7]);
  // Singletons placed before groups
  assert.equal(g.windowPlans[0].orderedTabIds.at(-1), 7);
  assert.equal(g.windowPlans[0].orderedTabIds.at(-2), 8);
});

test("planAutoCloseDuplicates closes older duplicates and keeps new tab", () => {
  const oldDup = mkTab(1, "https://www.a.com/x?utm_source=1");
  const diffUrl = mkTab(2, "https://a.com/y");
  const pinnedDup = mkTab(3, "https://a.com/x", { pinned: true });
  const otherWinDup = mkTab(4, "https://a.com/x", { windowId: 2 });
  const incogDup = mkTab(5, "https://a.com/x", { incognito: true });
  const containerDup = mkTab(6, "https://a.com/x", { cookieStoreId: "firefox-container-1" });
  const newTab = mkTab(10, "https://a.com/x", { active: true });

  const all = [oldDup, diffUrl, pinnedDup, otherWinDup, incogDup, containerDup, newTab];

  // Default: across all windows, clean match, protectPinned=true
  const r1 = Ops.planAutoCloseDuplicates(newTab, all, { matchMode: "clean", scope: "all" });
  assert.deepEqual(r1.closeIds, [1, 4]);
  assert.equal(r1.activateNew, false);

  // Per-window scope ignores other windows
  const r2 = Ops.planAutoCloseDuplicates(newTab, all, { matchMode: "clean", scope: "per-window" });
  assert.deepEqual(r2.closeIds, [1]);

  // Blank new tab does nothing
  const blankNew = mkTab(11, "chrome://newtab/");
  const blankOld = mkTab(12, "chrome://newtab/");
  assert.deepEqual(Ops.planAutoCloseDuplicates(blankNew, [blankOld, blankNew]), { closeIds: [], activateNew: false });

  // matchMode: "domain" falls back to "clean" so a.com/y is NOT closed when opening a.com/x
  const r3 = Ops.planAutoCloseDuplicates(newTab, [oldDup, diffUrl, newTab], { matchMode: "domain" });
  assert.deepEqual(r3.closeIds, [1]);

  // activateNew is true when the older duplicate is active in the same window and newTab is not active
  const activeOld = mkTab(20, "https://a.com/x", { active: true, windowId: 1 });
  const bgNew = mkTab(21, "https://a.com/x", { active: false, windowId: 1 });
  const r4 = Ops.planAutoCloseDuplicates(bgNew, [activeOld, bgNew]);
  assert.deepEqual(r4.closeIds, [20]);
  assert.equal(r4.activateNew, true);
});

test("planAutoCloseDuplicates leaves other #fragments and the visible tab of another window alone", () => {
  const plan = (newTab, ...others) => Ops.planAutoCloseDuplicates(newTab, [...others, newTab], { matchMode: "clean" }).closeIds;
  const sent = mkTab(2, "https://mail.google.com/mail/u/0/#sent", { active: true });
  assert.deepEqual(plan(sent, mkTab(1, "https://mail.google.com/mail/u/0/#inbox")), []);
  assert.deepEqual(plan(sent, mkTab(1, "https://mail.google.com/mail/u/0/#sent")), [1]);
  const here = mkTab(4, "https://x.com/", { windowId: 2, active: true });
  assert.deepEqual(plan(here, mkTab(3, "https://x.com/", { active: true })), []);
  assert.deepEqual(plan(here, mkTab(3, "https://x.com/")), [3]);
});

test("findDuplicates keeps containers and private windows apart", () => {
  const url = "https://a.com/x";
  const tabs = [
    mkTab(1, url, { cookieStoreId: "firefox-default" }),
    mkTab(2, url, { cookieStoreId: "firefox-container-1" }),
    mkTab(3, url, { cookieStoreId: "firefox-container-1" }),
    mkTab(4, url, { cookieStoreId: "firefox-default", incognito: true }),
  ];
  assert.deepEqual(Ops.findDuplicates(tabs).toClose.map((c) => c.tabId), [3]);
});

test("snapshots never contain private tabs, and closing them warns", () => {
  const tabs = [mkTab(1, "https://a.com/"), mkTab(2, "https://secret.example/", { incognito: true })];
  const snap = Ops.createSnapshot(tabs, { closedTabs: tabs, kind: "auto" });
  assert.ok(!JSON.stringify(snap).includes("secret.example"));
  assert.deepEqual([snap.tabCount, snap.closedCount], [1, 1]);
  assert.match(Ops.closeWarnings([{ tab: tabs[1] }])[0], /1 private tab is not saved/);
  assert.deepEqual(Ops.closeWarnings([{ tab: tabs[0] }]), []);
});

test("retainSnapshots drops only old automatic backups", () => {
  const snap = (id, kind, extra = {}) => ({ id, kind, label: id, tabs: [], ...extra });
  const autos = Array.from({ length: 8 }, (_, i) => snap(`a${i}`, "auto"));
  const ids = (list) => list.map((s) => s.id);
  const manual = snap("mine", "manual");
  assert.deepEqual(ids(Ops.retainSnapshots([...autos, manual], { maxAuto: 5 })), ["a0", "a1", "a2", "a3", "a4", "mine"]);
  // Over the size budget: old backups go first, the newest one and manual ones stay.
  assert.deepEqual(ids(Ops.retainSnapshots([...autos, manual], { maxAuto: 5, maxBytes: 10 })), ["a0", "mine"]);
  // Saved by 0.5.1, which had no kind.
  assert.equal(Ops.isAutoSnapshot({ label: "Before: Close duplicate tabs" }), true);
  assert.equal(Ops.isAutoSnapshot({ label: "Manual snapshot (12 tabs)" }), false);
});

test("normalizeSnapshot validates imported files", () => {
  assert.throws(() => Ops.normalizeSnapshot([]), /Missing tabs array/);
  assert.throws(() => Ops.normalizeSnapshot({ tabs: [null, {}, { url: 5 }] }), /No tabs with a URL/);
  const s = Ops.normalizeSnapshot({ kind: "auto", label: "Before: x", at: "x", tabs: [{ url: "https://a.com/", junk: 1, group: { title: "g", color: "nope" } }, null] }, "f.json");
  assert.equal(s.kind, "manual");
  assert.equal(s.tabCount, 1);
  assert.ok(Number.isFinite(s.at));
  assert.ok(!("junk" in s.tabs[0]));
  assert.equal(s.tabs[0].group.color, "grey");
});

test("planSort keeps groups whole and sorts inside them", () => {
  const tabs = [
    mkTab(1, "https://z.com/", { index: 0 }),
    mkTab(2, "https://m.com/2", { index: 1, groupId: 7 }),
    mkTab(3, "https://b.com/1", { index: 2, groupId: 7 }),
    mkTab(4, "https://a.com/", { index: 3 }),
  ];
  const [w] = Ops.planSort(tabs, { sortBy: "domain" }).windowPlans;
  assert.deepEqual(w.blocks, [{ groupId: 7, tabIds: [3, 2] }, { tabIds: [4, 1] }]);
  assert.deepEqual(Ops.planSort(tabs, { sortBy: "domain", singletonPlacement: "start" }).windowPlans[0].orderedTabIds, [4, 1, 3, 2]);
});

test("planGroups keeps existing groups and lets matching tabs join them", () => {
  const tabs = [
    mkTab(1, "https://github.com/a", { index: 0, groupId: 5 }),
    mkTab(2, "https://jira.example.com/1", { index: 1, groupId: 5 }),
    mkTab(3, "https://news.com/1", { index: 2, groupId: 6 }),
    mkTab(4, "https://news.com/2", { index: 3 }),
    mkTab(5, "https://docs.com/1", { index: 4 }),
    mkTab(6, "https://docs.com/2", { index: 5 }),
    mkTab(7, "https://work.com/", { index: 6 }),
  ];
  const opts = { preserveExistingGroups: true, groupsById: { 5: { title: "work.com", color: "red" }, 6: { title: "Reading", color: "pink" } }, sortGroupsBy: "current" };
  const r = Ops.planGroups(tabs, opts);
  // 4 joins by what the group holds, 7 by the group's title, even alone.
  assert.deepEqual(r.windowPlans[0].blocks.map((b) => [b.groupId, b.title, b.tabIds]), [
    [5, undefined, [1, 2, 7]],
    [6, undefined, [3, 4]],
    [null, "docs.com", [5, 6]],
  ]);
  assert.deepEqual([r.summary.groupCount, r.summary.joinedCount, r.summary.keptGroupCount, r.summary.ungroupCount], [1, 2, 2, 0]);

  // A saved name is used, and a skipped key stays loose.
  const named = Ops.planGroups(tabs, { ...opts, groupNames: { "docs.com": { title: "Docs", color: "cyan" } } });
  assert.deepEqual(named.groups.filter((g) => g.groupId == null).map((g) => [g.title, g.color]), [["Docs", "cyan"]]);
  const skipped = Ops.planGroups(tabs, { ...opts, skipGroupKeys: ["docs.com"] });
  assert.equal(skipped.summary.groupCount, 0);
  assert.equal(skipped.skippedGroups[0].key, "docs.com");
});

test("consolidating windows never crosses into private ones", () => {
  const tabs = [mkTab(1, "https://a.com/1"), mkTab(2, "https://a.com/2", { windowId: 2 }), mkTab(3, "https://a.com/3", { windowId: 3, incognito: true })];
  const r = Ops.planGroups(tabs, { consolidateToWindowId: 1 });
  assert.deepEqual(r.windowPlans.map((w) => [w.windowId, w.orderedTabIds]), [[1, [1, 2]], [3, [3]]]);
});

test("realTabs counts a page once across Zen's windows, and changes nothing elsewhere", () => {
  const zen = [
    mkTab(1, "https://a.com/", { index: 1 }),
    mkTab(2, "about:blank", { index: 2, discarded: true }),
    mkTab(3, "https://a.com/", { index: 1, windowId: 2 }),
    mkTab(4, "https://b.com/", { index: 2, windowId: 2 }),
    mkTab(5, "https://b.com/", { index: 3, windowId: 2 }),
  ];
  const ids = (list, home) => Ops.realTabs(list, home).map((t) => t.id).sort();
  assert.deepEqual(ids(zen, 1), [1, 4, 5]); // b is open twice in window 2: real duplicates
  assert.deepEqual(ids(zen, 2), [3, 4, 5]);
  // With a pinned tab the gap comes after it.
  const pinned = [mkTab(8, "https://p.com/", { index: 0, pinned: true }), ...zen.slice(0, 2).map((t) => ({ ...t, index: t.index + 1 })), ...zen.slice(2)];
  assert.deepEqual(ids(pinned, 1), [1, 4, 5, 8]);
  // One window, or another browser: untouched.
  const chrome = zen.map((t) => ({ ...t, index: t.index - 1 }));
  assert.equal(Ops.realTabs(chrome, 1), chrome);
  assert.equal(Ops.windowsShareTabs(zen.slice(0, 2)), false);
  // Only one window is arranged there.
  assert.deepEqual(Ops.planGroups(Ops.realTabs(zen, 1), { onlyWindowId: 1 }).windowPlans.map((w) => w.windowId), [1]);
});

test("titles are cleaned of sleep marks, counts and site names", () => {
  const tabs = [
    mkTab(1, "https://www.vid.com/1", { title: "💤 (3) A cat - VID.com" }),
    mkTab(2, "https://x.org/1", { title: "Notes - part two" }),
    ...[3, 4, 5].map((i) => mkTab(i, `https://q.net/${i}`, { title: `Song ${i} | The Tube` })),
  ];
  const clean = Ops.titleCleaner(tabs);
  assert.deepEqual(tabs.map(clean), ["A cat", "Notes - part two", "Song 3", "Song 4", "Song 5"]);
  // So sleeping tabs sort among the others.
  const [w] = Ops.planSort([mkTab(1, "https://a.com/", { title: "💤 Beta" }), mkTab(2, "https://b.com/", { title: "Alpha" }), mkTab(3, "https://c.com/", { title: "Gamma" })], { sortBy: "title" }).windowPlans;
  assert.deepEqual(w.orderedTabIds, [2, 1, 3]);
});

test("similar titles: codes in order, then shared phrases, then by site", () => {
  const mk = (id, url, title) => mkTab(id, url, { title, index: id });
  const tabs = [
    mk(1, "https://news.com/a", "Zebra crossing rules"),
    mk(2, "https://one.com/x", "💤 [ABC-200] Second part of the story"),
    mk(3, "https://two.com/r", "Ana Lopez interview - Two"),
    mk(4, "https://three.com/abc-045-full", "Something else entirely"),
    mk(5, "https://two.com/s", "ABC-200 at another site"),
    mk(6, "https://four.com/", "Best of Ana Lopez"),
    mk(7, "https://five.com/hair-32839", "Curly styles"),
    mk(8, "https://five.com/2", "XY-101 manual"),
    mk(9, "https://alpha.com/", "Weather"),
  ];
  const ids = Ops.orderBySimilarity(tabs).map((t) => t.id);
  assert.deepEqual(ids.slice(0, 4), [4, 2, 5, 8]); // 4 has its code in the address only; hair-32839 is none
  assert.equal(Math.abs(ids.indexOf(3) - ids.indexOf(6)), 1);
  assert.deepEqual(ids.slice(6), [9, 7, 1]);
  // Sorting again changes nothing, whatever the order it starts from.
  assert.deepEqual(Ops.orderBySimilarity([...tabs].reverse()).map((t) => t.id), ids);
});

test("sorting can remove the groups first", () => {
  const tabs = [mkTab(1, "https://c.com/", { index: 0, groupId: 5 }), mkTab(2, "https://b.com/", { index: 1 }), mkTab(3, "https://a.com/", { index: 2, groupId: 6 })];
  const r = Ops.planPipeline(tabs, { sort: true }, { sortBy: "domain", sortUngroup: true });
  assert.deepEqual(r.windowPlans[0].blocks, [{ tabIds: [3, 2, 1] }]);
  assert.deepEqual(r.ungroupTabIds.sort(), [1, 3]);
  // In order already, but still grouped: something to do.
  assert.equal(Ops.planPipeline([tabs[2]], { sort: true }, { sortUngroup: true }).summary.hasChanges, true);
});

test("planAutoGroup joins a matching group, or starts one with loose siblings", () => {
  const tabs = [
    mkTab(1, "https://a.com/1", { groupId: 5 }),
    mkTab(2, "https://b.com/1"),
    mkTab(3, "https://b.com/2", { windowId: 2 }),
    mkTab(4, "https://a.com/2"),
    mkTab(5, "https://b.com/3"),
    mkTab(6, "https://c.com/"),
  ];
  const plan = (id, extra = {}) => Ops.planAutoGroup(tabs.find((t) => t.id === id), tabs, { groupsById: { 5: { title: "x" } }, ...extra });
  assert.deepEqual(plan(4), { groupId: 5, tabIds: [4] });
  assert.deepEqual(plan(5), { groupId: null, title: "b.com", color: Ops.colorForKey("b.com"), tabIds: [2, 5] });
  assert.equal(plan(6), null);
  assert.equal(plan(3), null); // alone in its window
  assert.equal(plan(1), null); // already in a group
  assert.equal(plan(4, { groupExcludeDomains: "a.com" }), null);
});
