// Full-page Hurtle Tab Manager: virtualized explorer for 1,000+ tabs,
// deterministic dry-run planner with interactive overrides, chunked execution,
// and automatic pre-apply session snapshots with restore.
const api = globalThis.browser ?? globalThis.chrome;
const Ops = globalThis.HurtleTabOps;
const $ = (id) => document.getElementById(id);

const OPTS_KEY = "tabMgrOpts";
const SNAPS_KEY = "tabSnapshots";
const MAX_AUTO_SNAPS = 5; // manual snapshots stay until deleted
const MAX_SNAPS_BYTES = 6_000_000; // storage.local holds 10 MB in Chrome
const DAY_MS = 86400 * 1000;

const DEFAULT_OPTS = {
  autoCloseDups: false,
  matchMode: "clean",
  dupScope: "all",
  keepPolicy: "recent",
  protectPinned: true,
  protectActive: true,
  protectAudible: true,
  protectGrouped: false,
  preferLoaded: true,
  includeNewTabs: false,
  ignoreParams: "",
  excludeDomains: "",
  groupBy: "domain",
  minGroupSize: 2,
  sortGroupsBy: "count",
  sortWithin: "url",
  collapseGroups: true,
  preserveGroups: false,
  consolidateWin: "",
  groupKeywords: "",
  keywordScope: "domain",
  singletonPlacement: "end",
  autoClusterSimilar: true,
  mergeKeywordGroups: true,
  groupExcludeDomains: "",
  sortBy: "domain",
  sortDir: "asc",
  staleDays: 7,
  staleQuery: "",
  staleDomains: "",
  staleOnlySleeping: false,
  sleepHours: 4,
  pipeDedupe: true,
  pipeStale: false,
  pipeGroup: true,
  pipeSortOnly: false,
  pipeSleep: false,
};

const state = {
  selfTabId: null,
  selfWindowId: null,
  allTabs: [],
  windows: [],
  groupsById: {},
  groupApiSupported: typeof api.tabs?.group === "function" && typeof api.tabGroups?.update === "function",
  opts: { ...DEFAULT_OPTS },

  // Explorer state
  scope: "all", // "all" | "current" | String(windowId)
  view: "domains", // "domains" | "prefix" | "windows" | "duplicates"
  filter: "all", // "all" | "duplicates" | "stale" | "pinned" | "sleeping" | "audible" | "ungrouped"
  ageDays: 0,
  search: "",
  searchRegex: false,
  collapsedGroups: new Set(),
  selectedIds: new Set(),
  lastClickedTabId: null,

  // Derived caches
  dupInfo: null,
  dupTabIds: new Set(),
  dupCloseIds: new Set(),
  dupClusterSizeByTab: new Map(),
  filteredTabs: [],
  flatRows: [], // [{ type: "group"|"tab", top, height, ... }]
  totalHeight: 0,

  // Dry-run state
  dryPlan: null,
  dryActionSpec: null, // { actions, title, tabIdsOverride? }
  dryActiveTab: "closures",
  dryLimit: 120,
  exemptCloseIds: new Set(),
  keepOverrides: {},
  dryStale: false,
  executing: false,
  cancelExec: false,

  // Snapshots
  snapshots: [],
};

// ---------- SVG icon builders (DOM-only, AMO-safe) ----------

function svgIcon(paths, size = 14) {
  const NS = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(NS, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("aria-hidden", "true");
  for (const d of paths) {
    const p = document.createElementNS(NS, "path");
    p.setAttribute("d", d);
    svg.append(p);
  }
  return svg;
}

const ICONS = {
  chev: () => svgIcon(["M6 9l6 6 6-6"]),
  close: () => svgIcon(["M6 6l12 12M18 6L6 18"]),
  sleep: () => svgIcon(["M21 12.8A9 9 0 1 1 11.2 3 7 7 0 0 0 21 12.8z"]),
  jump: () => svgIcon(["M14 5h5v5", "M10 14L19 5", "M19 13v6H5V5h6"]),
  globe: () => {
    const NS = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(NS, "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("aria-hidden", "true");
    const c = document.createElementNS(NS, "circle");
    c.setAttribute("cx", "12");
    c.setAttribute("cy", "12");
    c.setAttribute("r", "9");
    const p1 = document.createElementNS(NS, "path");
    p1.setAttribute("d", "M3 12h18M12 3c2.6 2.6 3.9 5.6 3.9 9s-1.3 6.4-3.9 9c-2.6-2.6-3.9-5.6-3.9-9S9.4 5.6 12 3z");
    svg.append(c, p1);
    return svg;
  },
};

// ---------- Banner notifications ----------

function showBanner(kind, text, actions = []) {
  const b = $("banner");
  b.className = `banner${kind ? " " + kind : ""}`;
  $("bannerText").textContent = text;
  const box = $("bannerActions");
  box.replaceChildren();
  for (const a of actions) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = a.primary ? "primary small" : "small";
    btn.textContent = a.label;
    btn.addEventListener("click", a.onClick);
    box.append(btn);
  }
  b.hidden = false;
}

function hideBanner() {
  $("banner").hidden = true;
}

$("bannerClose").addEventListener("click", hideBanner);

// ---------- Options persistence ----------

function getPlannerOpts() {
  const o = state.opts;
  return {
    matchMode: o.matchMode,
    scope: o.dupScope,
    keepPolicy: o.keepPolicy,
    protectPinned: o.protectPinned,
    protectActive: o.protectActive,
    protectAudible: o.protectAudible,
    protectGrouped: o.protectGrouped,
    preferLoaded: o.preferLoaded,
    includeNewTabs: o.includeNewTabs,
    ignoreParams: o.ignoreParams,
    excludeDomains: o.excludeDomains,
    groupBy: o.groupBy,
    minGroupSize: Math.max(1, Number(o.minGroupSize) || 2),
    sortGroupsBy: o.sortGroupsBy,
    sortWithinGroup: o.sortWithin,
    collapseGroups: o.collapseGroups,
    preserveExistingGroups: o.preserveGroups,
    consolidateToWindowId: o.consolidateWin ? Number(o.consolidateWin) : null,
    groupKeywords: o.groupKeywords,
    keywordScope: o.keywordScope,
    singletonPlacement: o.singletonPlacement,
    autoClusterSimilar: o.autoClusterSimilar,
    mergeKeywordGroups: o.mergeKeywordGroups,
    groupExcludeDomains: o.groupExcludeDomains,
    sortBy: o.sortBy,
    direction: o.sortDir,
    olderThanDays: Math.max(0, Number(o.staleDays) || 0),
    query: o.staleQuery,
    onlyDomains: o.staleDomains,
    onlyDiscarded: o.staleOnlySleeping,
    olderThanHours: Math.max(0, Number(o.sleepHours) || 0),
    selfTabId: state.selfTabId,
    exemptCloseIds: [...state.exemptCloseIds],
    keepOverrides: state.keepOverrides,
  };
}

const OPT_BINDINGS = [
  ["optAutoCloseDups", "autoCloseDups", "bool"],
  ["optMatchMode", "matchMode", "str"],
  ["optDupScope", "dupScope", "str"],
  ["optKeepPolicy", "keepPolicy", "str"],
  ["optProtectPinned", "protectPinned", "bool"],
  ["optProtectActive", "protectActive", "bool"],
  ["optProtectAudible", "protectAudible", "bool"],
  ["optProtectGrouped", "protectGrouped", "bool"],
  ["optPreferLoaded", "preferLoaded", "bool"],
  ["optIncludeNewTabs", "includeNewTabs", "bool"],
  ["optIgnoreParams", "ignoreParams", "str"],
  ["optExcludeDomains", "excludeDomains", "str"],
  ["optGroupBy", "groupBy", "str"],
  ["optMinGroupSize", "minGroupSize", "num"],
  ["optSortGroupsBy", "sortGroupsBy", "str"],
  ["optSortWithin", "sortWithin", "str"],
  ["optCollapseGroups", "collapseGroups", "bool"],
  ["optPreserveGroups", "preserveGroups", "bool"],
  ["optConsolidateWin", "consolidateWin", "str"],
  ["optGroupKeywords", "groupKeywords", "str"],
  ["optKeywordScope", "keywordScope", "str"],
  ["optSingletonPlacement", "singletonPlacement", "str"],
  ["optAutoClusterSimilar", "autoClusterSimilar", "bool"],
  ["optMergeKeywordGroups", "mergeKeywordGroups", "bool"],
  ["optGroupExcludeDomains", "groupExcludeDomains", "str"],
  ["optSortBy", "sortBy", "str"],
  ["optSortDir", "sortDir", "str"],
  ["optStaleDays", "staleDays", "num"],
  ["optStaleQuery", "staleQuery", "str"],
  ["optStaleDomains", "staleDomains", "str"],
  ["optStaleOnlySleeping", "staleOnlySleeping", "bool"],
  ["optSleepHours", "sleepHours", "num"],
  ["pipeDedupe", "pipeDedupe", "bool"],
  ["pipeStale", "pipeStale", "bool"],
  ["pipeGroup", "pipeGroup", "bool"],
  ["pipeSortOnly", "pipeSortOnly", "bool"],
  ["pipeSleep", "pipeSleep", "bool"],
];

// Only the options changed here are written, over what is stored: the popup (or
// a second Tab Manager) may have changed others meanwhile.
let saveOptTimer = 0;
const dirtyOpts = new Set();
function persistOpts(...keys) {
  for (const k of keys) dirtyOpts.add(k);
  clearTimeout(saveOptTimer);
  saveOptTimer = setTimeout(async () => {
    try {
      const saved = (await api.storage.local.get(OPTS_KEY))[OPTS_KEY] || {};
      const next = { ...saved };
      for (const k of dirtyOpts) next[k] = state.opts[k];
      dirtyOpts.clear();
      await api.storage.local.set({ [OPTS_KEY]: next });
    } catch {}
  }, 150);
}

const AFFECTS_DUPS = /^(match|dup|keep|protect)|^(ignoreParams|excludeDomains|preferLoaded|includeNewTabs)$/;

api.storage.onChanged.addListener((changes, area) => {
  if (area !== "local") return;
  const saved = changes[OPTS_KEY]?.newValue;
  if (!saved) return;
  let dups = false;
  for (const [id, key, kind] of OPT_BINDINGS) {
    if (!(key in saved) || dirtyOpts.has(key) || saved[key] === state.opts[key]) continue;
    state.opts[key] = saved[key];
    if (kind === "bool") $(id).checked = !!saved[key];
    else $(id).value = String(saved[key] ?? "");
    dups ||= AFFECTS_DUPS.test(key);
  }
  updatePipelineDescriptions();
  if (dups) {
    recomputeDerived();
    renderExplorer();
  }
});

function updatePipelineDescriptions() {
  const o = state.opts;
  const modeLabel = {
    clean: "Clean URL",
    "no-hash": "Ignore #hash",
    exact: "Exact URL",
    "no-query": "Ignore query",
    domain: "Domain only",
  }[o.matchMode] || o.matchMode;
  $("pipeDedupeDesc").textContent = `${modeLabel} · ${o.dupScope === "all" ? "across all windows" : "within each window"} · keep ${o.keepPolicy}`;
  $("pipeStaleDesc").textContent = Number(o.staleDays) > 0 ? `Inactive > ${o.staleDays} days` : "Using Cleanup filters";
  const groupLabel = o.groupBy === "domain-keyword" ? "domain + keyword" : o.groupBy;
  const sortLabel = o.sortBy === "domain-keyword" ? "domain + keyword" : o.sortBy;
  $("pipeGroupDesc").textContent = `By ${groupLabel} · min ${o.minGroupSize} tabs${o.collapseGroups ? " · collapsed" : ""}`;
  $("pipeSortDesc").textContent = `By ${sortLabel} (${o.sortDir})`;
  $("pipeSleepDesc").textContent = Number(o.sleepHours) > 0 ? `Inactive > ${o.sleepHours}h` : "All loaded background tabs";
}

async function initOptions() {
  const saved = (await api.storage.local.get(OPTS_KEY))[OPTS_KEY];
  if (saved && typeof saved === "object") {
    state.opts = { ...DEFAULT_OPTS, ...saved };
  }
  for (const [id, key, kind] of OPT_BINDINGS) {
    const el = $(id);
    if (!el) continue;
    if (kind === "bool") el.checked = !!state.opts[key];
    else el.value = String(state.opts[key] ?? "");

    const onChange = () => {
      if (kind === "bool") state.opts[key] = el.checked;
      else if (kind === "num") state.opts[key] = Number(el.value) || 0;
      else state.opts[key] = el.value;

      // Mutual exclusion between Pipeline "Group" and "Sort only"
      if (id === "pipeGroup" && el.checked) {
        state.opts.pipeSortOnly = false;
        $("pipeSortOnly").checked = false;
      } else if (id === "pipeSortOnly" && el.checked) {
        state.opts.pipeGroup = false;
        $("pipeGroup").checked = false;
      }

      persistOpts(key, ...(key === "pipeGroup" || key === "pipeSortOnly" ? ["pipeGroup", "pipeSortOnly"] : []));
      updatePipelineDescriptions();
      // Duplicate rules affect the explorer's Duplicate counts and view.
      if (AFFECTS_DUPS.test(key)) {
        recomputeDerived();
        renderExplorer();
      }
    };
    el.addEventListener("change", onChange);
    if (el.tagName === "INPUT" && (el.type === "text" || el.type === "number")) {
      el.addEventListener("input", onChange);
    }
  }
  $("groupSupportNote").hidden = state.groupApiSupported;
  updatePipelineDescriptions();
}

// ---------- Data loading ----------

function winNumberMap() {
  const m = new Map();
  state.windows.forEach((w, i) => m.set(w.id, i + 1));
  return m;
}

function tabsInScope() {
  if (state.scope === "all") return state.allTabs;
  const wid = state.scope === "current" ? state.selfWindowId : Number(state.scope);
  return state.allTabs.filter((t) => t.windowId === wid);
}

async function loadTabs() {
  const [curTab, tabs, wins, groups] = await Promise.all([
    api.tabs.getCurrent().catch(() => null),
    api.tabs.query({}),
    api.windows.getAll({ populate: false }).catch(() => []),
    typeof api.tabGroups?.query === "function" ? api.tabGroups.query({}).catch(() => []) : Promise.resolve([]),
  ]);
  state.selfTabId = curTab?.id ?? null;
  state.selfWindowId = curTab?.windowId ?? null;
  state.allTabs = tabs.sort((a, b) => (a.windowId - b.windowId) || (a.index - b.index));
  state.windows = wins;
  state.groupsById = {};
  for (const g of groups || []) state.groupsById[g.id] = g;

  // Prune selection of tabs that no longer exist
  const liveSet = new Set(state.allTabs.map((t) => t.id));
  for (const id of [...state.selectedIds]) if (!liveSet.has(id)) state.selectedIds.delete(id);

  // Check if active dry run became stale
  if (state.dryPlan) {
    const prev = state.dryPlan.initialTabIds;
    const cur = tabsInScope().map((t) => t.id);
    state.dryStale = prev.length !== cur.length || prev.some((id, i) => id !== cur[i]);
    $("drStale").hidden = !state.dryStale;
  }

  populateWindowSelectors();
  recomputeDerived();
  renderTopStats();
  renderExplorer();
}

function populateWindowSelectors() {
  const counts = new Map();
  for (const t of state.allTabs) counts.set(t.windowId, (counts.get(t.windowId) || 0) + 1);

  const scopeSel = $("scopeSelect");
  const prevScope = state.scope;
  scopeSel.replaceChildren();
  scopeSel.add(new Option(`All windows (${state.allTabs.length})`, "all"));
  if (state.selfWindowId != null) {
    scopeSel.add(new Option(`Current window (${counts.get(state.selfWindowId) || 0})`, "current"));
  }
  state.windows.forEach((w, idx) => {
    const c = counts.get(w.id) || 0;
    const curTag = w.id === state.selfWindowId ? " · this" : "";
    scopeSel.add(new Option(`Window ${idx + 1} (${c} tabs${curTag})`, String(w.id)));
  });
  scopeSel.value = [...scopeSel.options].some((o) => o.value === prevScope) ? prevScope : "all";
  state.scope = scopeSel.value;

  const consSel = $("optConsolidateWin");
  const prevCons = state.opts.consolidateWin;
  consSel.replaceChildren();
  consSel.add(new Option("Keep each window separate", ""));
  state.windows.forEach((w, idx) => {
    const c = counts.get(w.id) || 0;
    const curTag = w.id === state.selfWindowId ? " (current)" : "";
    consSel.add(new Option(`Merge into Window ${idx + 1}${curTag} (${c} tabs)`, String(w.id)));
  });
  consSel.value = [...consSel.options].some((o) => o.value === prevCons) ? prevCons : "";
}

function renderTopStats() {
  const scoped = tabsInScope();
  const s = Ops.summarizeTabs(scoped, getPlannerOpts());
  const el = $("topStats");
  el.replaceChildren();
  const addPart = (strong, text, cls) => {
    if (el.childNodes.length) el.append(" · ");
    const b = document.createElement("strong");
    if (cls) b.className = cls;
    b.textContent = strong;
    el.append(b, ` ${text}`);
  };
  addPart(s.total.toLocaleString(), s.total === 1 ? "tab" : "tabs");
  addPart(String(s.windows), s.windows === 1 ? "window" : "windows");
  addPart(String(s.domains), s.domains === 1 ? "domain" : "domains");
  addPart(String(s.duplicateCount), "duplicates", s.duplicateCount > 0 ? "dup-hi" : "");
  if (s.discarded > 0) addPart(String(s.discarded), "sleeping");
}

// ---------- Derived Explorer index & Virtual List ----------

function makeSearchMatcher() {
  const q = state.search.trim();
  if (!q) return null;
  if (state.searchRegex) {
    try {
      const re = new RegExp(q, "i");
      return (t) => re.test(t.title || "") || re.test(t.url || t.pendingUrl || "");
    } catch {
      return () => false;
    }
  }
  const terms = q.toLowerCase().split(/\s+/).filter(Boolean);
  return (t) => {
    const hay = `${t.title || ""} ${t.url || t.pendingUrl || ""}`.toLowerCase();
    return terms.every((term) => hay.includes(term));
  };
}

function recomputeDerived() {
  const scoped = tabsInScope();
  const now = Date.now();
  const staleDays = Math.max(1, Number(state.opts.staleDays) || 7);
  const staleCutoff = now - staleDays * DAY_MS;

  state.dupInfo = Ops.findDuplicates(scoped, getPlannerOpts());
  state.dupTabIds = new Set();
  state.dupCloseIds = new Set();
  state.dupClusterSizeByTab = new Map();
  for (const cl of state.dupInfo.clusters) {
    state.dupTabIds.add(cl.keep.id);
    state.dupClusterSizeByTab.set(cl.keep.id, cl.total);
    for (const ek of cl.extraKeep) {
      state.dupTabIds.add(ek.tab.id);
      state.dupClusterSizeByTab.set(ek.tab.id, cl.total);
    }
    for (const c of cl.close) {
      state.dupTabIds.add(c.tabId);
      state.dupCloseIds.add(c.tabId);
      state.dupClusterSizeByTab.set(c.tabId, cl.total);
    }
  }

  // Filter chip counts (on scoped tabs, before chip filter)
  const searchMatch = makeSearchMatcher();
  const ageCutoff = state.ageDays > 0 ? now - state.ageDays * DAY_MS : null;
  const baseMatched = scoped.filter((t) => {
    if (searchMatch && !searchMatch(t)) return false;
    if (ageCutoff != null && (!t.lastAccessed || t.lastAccessed > ageCutoff)) return false;
    return true;
  });

  const counts = {
    all: baseMatched.length,
    duplicates: 0,
    stale: 0,
    pinned: 0,
    sleeping: 0,
    audible: 0,
    ungrouped: 0,
  };
  for (const t of baseMatched) {
    if (state.dupTabIds.has(t.id)) counts.duplicates++;
    if (t.lastAccessed && t.lastAccessed <= staleCutoff) counts.stale++;
    if (t.pinned) counts.pinned++;
    if (t.discarded) counts.sleeping++;
    if (t.audible) counts.audible++;
    if (t.groupId == null || t.groupId < 0) counts.ungrouped++;
  }
  for (const [k, v] of Object.entries(counts)) {
    const el = document.querySelector(`[data-cnt="${k}"]`);
    if (el) el.textContent = String(v);
  }

  state.filteredTabs = baseMatched.filter((t) => {
    if (state.filter === "duplicates") return state.dupTabIds.has(t.id);
    if (state.filter === "stale") return !!(t.lastAccessed && t.lastAccessed <= staleCutoff);
    if (state.filter === "pinned") return !!t.pinned;
    if (state.filter === "sleeping") return !!t.discarded;
    if (state.filter === "audible") return !!t.audible;
    if (state.filter === "ungrouped") return t.groupId == null || t.groupId < 0;
    return true;
  });

  buildFlatRows();
  updateSelectionBar();
}

function buildFlatRows() {
  const rows = [];
  let y = 0;
  const GROUP_H = 38;
  const TAB_H = 44;
  const winNums = winNumberMap();

  if (state.view === "duplicates") {
    const allowedIds = new Set(state.filteredTabs.map((t) => t.id));
    for (const cl of state.dupInfo.clusters) {
      const members = [
        { tab: cl.keep, role: "keep", reason: "Kept" },
        ...cl.extraKeep.map((e) => ({ tab: e.tab, role: "keep", reason: e.protection })),
        ...cl.close.map((c) => ({ tab: c.tab, role: "close", reason: c.reason })),
      ].filter((m) => allowedIds.has(m.tab.id));
      if (!members.length) continue;

      const gKey = `dup:${cl.key}`;
      const collapsed = state.collapsedGroups.has(gKey);
      rows.push({
        type: "group",
        key: gKey,
        label: cl.keep.title || cl.canonicalKey,
        subLabel: cl.domain,
        count: members.length,
        dupCloseCount: cl.close.length,
        tabIds: members.map((m) => m.tab.id),
        domain: cl.domain,
        collapsed,
        top: y,
        height: GROUP_H,
      });
      y += GROUP_H;
      if (!collapsed) {
        for (const m of members) {
          rows.push({
            type: "tab",
            tab: m.tab,
            dupRole: m.role,
            dupReason: m.reason,
            winNum: winNums.get(m.tab.windowId) || 1,
            top: y,
            height: TAB_H,
          });
          y += TAB_H;
        }
      }
    }
  } else if (state.view === "windows") {
    const byWin = new Map();
    for (const t of state.filteredTabs) {
      let arr = byWin.get(t.windowId);
      if (!arr) {
        arr = [];
        byWin.set(t.windowId, arr);
      }
      arr.push(t);
    }
    for (const [wid, list] of byWin.entries()) {
      const gKey = `win:${wid}`;
      const collapsed = state.collapsedGroups.has(gKey);
      const wn = winNums.get(wid) || 1;
      const dupsInWin = list.filter((t) => state.dupCloseIds.has(t.id)).length;
      rows.push({
        type: "group",
        key: gKey,
        label: `Window ${wn}${wid === state.selfWindowId ? " (current)" : ""}`,
        count: list.length,
        dupCloseCount: dupsInWin,
        tabIds: list.map((t) => t.id),
        collapsed,
        top: y,
        height: GROUP_H,
      });
      y += GROUP_H;
      if (!collapsed) {
        for (const t of list) {
          rows.push({ type: "tab", tab: t, winNum: wn, top: y, height: TAB_H });
          y += TAB_H;
        }
      }
    }
  } else {
    // "domains" or "prefix"
    const keyMode = state.view === "prefix" ? "prefix" : "domain";
    const buckets = new Map();
    for (const t of state.filteredTabs) {
      const k = Ops.domainKey(t.url || t.pendingUrl, keyMode);
      let arr = buckets.get(k);
      if (!arr) {
        arr = [];
        buckets.set(k, arr);
      }
      arr.push(t);
    }
    const sorted = [...buckets.entries()].sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]));
    for (const [label, list] of sorted) {
      const gKey = `${keyMode}:${label}`;
      const collapsed = state.collapsedGroups.has(gKey);
      const dupInBucket = list.filter((t) => state.dupCloseIds.has(t.id)).length;
      rows.push({
        type: "group",
        key: gKey,
        label,
        domain: label,
        color: Ops.colorForKey(label),
        count: list.length,
        dupCloseCount: dupInBucket,
        tabIds: list.map((t) => t.id),
        collapsed,
        top: y,
        height: GROUP_H,
      });
      y += GROUP_H;
      if (!collapsed) {
        for (const t of list) {
          rows.push({
            type: "tab",
            tab: t,
            winNum: winNums.get(t.windowId) || 1,
            top: y,
            height: TAB_H,
          });
          y += TAB_H;
        }
      }
    }
  }

  state.flatRows = rows;
  state.totalHeight = y;
}

/** Binary search for the first row whose bottom >= scrollTop. */
function findStartIndex(rows, scrollTop) {
  let lo = 0;
  let hi = rows.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (rows[mid].top + rows[mid].height < scrollTop) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function renderExplorer() {
  const viewport = $("listViewport");
  const spacer = $("listSpacer");
  const container = $("listRows");
  const empty = $("listEmpty");

  spacer.style.height = `${state.totalHeight}px`;

  if (!state.flatRows.length) {
    container.replaceChildren();
    empty.hidden = false;
    empty.textContent = state.view === "duplicates"
      ? "No duplicates match the current rules and filters."
      : "No tabs match the current search and filters.";
    return;
  }
  empty.hidden = true;

  const scrollTop = viewport.scrollTop;
  const viewH = viewport.clientHeight || 600;
  const overscan = 300;
  const start = findStartIndex(state.flatRows, Math.max(0, scrollTop - overscan));
  const endY = scrollTop + viewH + overscan;

  const frag = document.createDocumentFragment();
  const now = Date.now();
  const multiWin = state.windows.length > 1;

  for (let i = start; i < state.flatRows.length; i++) {
    const row = state.flatRows[i];
    if (row.top > endY) break;
    frag.append(row.type === "group" ? renderGroupRow(row) : renderTabRow(row, now, multiWin));
  }
  container.replaceChildren(frag);
}

function renderGroupRow(row) {
  const el = document.createElement("div");
  el.className = `vrow group-row${row.collapsed ? " collapsed" : ""}`;
  el.style.top = `${row.top}px`;

  const chev = ICONS.chev();
  chev.classList.add("group-chev");
  el.append(chev);

  if (row.color) {
    const dot = document.createElement("span");
    dot.className = "tg-dot";
    dot.style.background = `var(--tg-${row.color})`;
    el.append(dot);
  }

  const name = document.createElement("span");
  name.className = "group-name";
  name.textContent = row.label;
  name.title = row.subLabel ? `${row.label} (${row.subLabel})` : row.label;
  el.append(name);

  const acts = document.createElement("div");
  acts.className = "group-acts";

  const btnSel = document.createElement("button");
  btnSel.type = "button";
  btnSel.textContent = "Select";
  btnSel.title = `Select all ${row.count} tabs in this section`;
  btnSel.addEventListener("click", (e) => {
    e.stopPropagation();
    const allSel = row.tabIds.every((id) => state.selectedIds.has(id));
    for (const id of row.tabIds) {
      if (allSel) state.selectedIds.delete(id);
      else state.selectedIds.add(id);
    }
    updateSelectionBar();
    renderExplorer();
  });
  acts.append(btnSel);

  if (row.dupCloseCount > 0) {
    const btnDup = document.createElement("button");
    btnDup.type = "button";
    btnDup.textContent = "Dry-run dedupe";
    btnDup.title = "Preview closing duplicates in this section";
    btnDup.addEventListener("click", (e) => {
      e.stopPropagation();
      runDryRun({ dedupe: true }, `Dedupe ${row.label}`, row.tabIds);
    });
    acts.append(btnDup);
  }

  const btnClose = document.createElement("button");
  btnClose.type = "button";
  btnClose.className = "danger";
  btnClose.textContent = "Dry-run close";
  btnClose.title = `Preview closing tabs in ${row.label}`;
  btnClose.addEventListener("click", (e) => {
    e.stopPropagation();
    runCloseIdsDryRun(row.tabIds, `Close tabs in ${row.label}`);
  });
  acts.append(btnClose);

  const meta = document.createElement("div");
  meta.className = "group-meta";
  if (row.dupCloseCount > 0) {
    const db = document.createElement("span");
    db.className = "badge dup";
    db.textContent = state.view === "duplicates" ? `−${row.dupCloseCount} dup` : `${row.dupCloseCount} dup`;
    meta.append(db);
  }
  const cb = document.createElement("span");
  cb.className = "badge";
  cb.textContent = String(row.count);
  meta.append(cb);

  el.append(acts, meta);
  el.addEventListener("click", () => {
    if (state.collapsedGroups.has(row.key)) state.collapsedGroups.delete(row.key);
    else state.collapsedGroups.add(row.key);
    buildFlatRows();
    renderExplorer();
  });
  return el;
}

function renderTabRow(row, now, multiWin) {
  const t = row.tab;
  const url = t.url || t.pendingUrl || "";
  const isSel = state.selectedIds.has(t.id);

  const el = document.createElement("div");
  el.className = `vrow tab-row${isSel ? " selected" : ""}${t.discarded ? " is-sleeping" : ""}`;
  el.style.top = `${row.top}px`;

  const chk = document.createElement("input");
  chk.type = "checkbox";
  chk.checked = isSel;
  chk.ariaLabel = `Select ${t.title || url}`;
  chk.addEventListener("click", (e) => {
    e.stopPropagation();
    handleSelectTab(t.id, chk.checked, e.shiftKey);
  });
  el.append(chk);

  // Favicon with safe fallback
  if (t.favIconUrl && /^https?:/i.test(t.favIconUrl)) {
    const img = document.createElement("img");
    img.className = "fav";
    img.alt = "";
    img.loading = "lazy";
    img.referrerPolicy = "no-referrer";
    img.src = t.favIconUrl;
    img.addEventListener("error", () => {
      const fb = document.createElement("span");
      fb.className = "fav-fallback";
      fb.append(ICONS.globe());
      img.replaceWith(fb);
    }, { once: true });
    el.append(img);
  } else {
    const fb = document.createElement("span");
    fb.className = "fav-fallback";
    fb.append(ICONS.globe());
    el.append(fb);
  }

  const main = document.createElement("div");
  main.className = "tab-main";
  const title = document.createElement("div");
  title.className = "tab-title";
  title.textContent = t.title || url || "Untitled";
  title.title = t.title || url;
  const sub = document.createElement("div");
  sub.className = "tab-url";
  sub.textContent = row.dupReason ? `${row.dupReason} · ${url}` : url;
  sub.title = url;
  main.append(title, sub);
  main.addEventListener("click", () => focusTab(t));
  el.append(main);

  const badges = document.createElement("div");
  badges.className = "tab-badges";

  if (row.dupRole === "keep") {
    const b = document.createElement("span");
    b.className = "badge keep";
    b.textContent = "KEEP";
    badges.append(b);
  } else if (row.dupRole === "close") {
    const b = document.createElement("span");
    b.className = "badge close";
    b.textContent = "DUP";
    badges.append(b);
  } else {
    const clusterSz = state.dupClusterSizeByTab.get(t.id);
    if (clusterSz > 1) {
      const b = document.createElement("span");
      b.className = "badge dup";
      b.textContent = `×${clusterSz}`;
      b.title = `${clusterSz} copies match your duplicate rule`;
      badges.append(b);
    }
  }

  if (t.groupId != null && t.groupId >= 0 && state.groupsById[t.groupId]) {
    const g = state.groupsById[t.groupId];
    const b = document.createElement("span");
    b.className = "badge";
    const dot = document.createElement("span");
    dot.className = "tg-dot";
    dot.style.background = `var(--tg-${g.color || "grey"})`;
    b.append(dot, g.title || "Group");
    badges.append(b);
  }

  if (t.pinned) {
    const b = document.createElement("span");
    b.className = "badge pin";
    b.textContent = "Pinned";
    badges.append(b);
  }
  if (t.audible) {
    const b = document.createElement("span");
    b.className = "badge audible";
    b.textContent = "Audio";
    badges.append(b);
  }
  if (t.discarded) {
    const b = document.createElement("span");
    b.className = "badge sleep";
    b.textContent = "Sleeping";
    badges.append(b);
  }
  if (multiWin && state.view !== "windows") {
    const b = document.createElement("span");
    b.className = "badge";
    b.textContent = `W${row.winNum}`;
    b.title = `Window ${row.winNum}`;
    badges.append(b);
  }

  const ageStr = Ops.formatAge(t.lastAccessed, now);
  if (ageStr) {
    const age = document.createElement("span");
    age.className = "tab-age";
    age.textContent = ageStr;
    age.title = `Last accessed ${new Date(t.lastAccessed).toLocaleString()}`;
    badges.append(age);
  }
  el.append(badges);

  const acts = document.createElement("div");
  acts.className = "tab-acts";

  const btnJump = document.createElement("button");
  btnJump.type = "button";
  btnJump.className = "icon-btn";
  btnJump.title = "Switch to tab";
  btnJump.ariaLabel = "Switch to tab";
  btnJump.append(ICONS.jump());
  btnJump.addEventListener("click", (e) => {
    e.stopPropagation();
    focusTab(t);
  });
  acts.append(btnJump);

  if (!t.active && !t.discarded && typeof api.tabs?.discard === "function" && t.id !== state.selfTabId) {
    const btnSlp = document.createElement("button");
    btnSlp.type = "button";
    btnSlp.className = "icon-btn";
    btnSlp.title = "Unload (sleep) tab to free RAM";
    btnSlp.ariaLabel = "Unload tab";
    btnSlp.append(ICONS.sleep());
    btnSlp.addEventListener("click", async (e) => {
      e.stopPropagation();
      await api.tabs.discard(t.id).catch(() => {});
      await loadTabs();
    });
    acts.append(btnSlp);
  }

  if (t.id !== state.selfTabId) {
    const btnX = document.createElement("button");
    btnX.type = "button";
    btnX.className = "icon-btn";
    btnX.title = "Close tab";
    btnX.ariaLabel = "Close tab";
    btnX.append(ICONS.close());
    btnX.addEventListener("click", async (e) => {
      e.stopPropagation();
      await api.tabs.remove(t.id).catch(() => {});
      await loadTabs();
    });
    acts.append(btnX);
  }

  el.append(acts);
  return el;
}

function handleSelectTab(tabId, checked, shiftKey) {
  if (shiftKey && state.lastClickedTabId != null) {
    const tabRows = state.flatRows.filter((r) => r.type === "tab").map((r) => r.tab.id);
    const a = tabRows.indexOf(state.lastClickedTabId);
    const b = tabRows.indexOf(tabId);
    if (a >= 0 && b >= 0) {
      const [lo, hi] = a < b ? [a, b] : [b, a];
      for (let i = lo; i <= hi; i++) {
        if (checked) state.selectedIds.add(tabRows[i]);
        else state.selectedIds.delete(tabRows[i]);
      }
    }
  } else if (checked) {
    state.selectedIds.add(tabId);
  } else {
    state.selectedIds.delete(tabId);
  }
  state.lastClickedTabId = tabId;
  updateSelectionBar();
  renderExplorer();
}

function updateSelectionBar() {
  const n = state.selectedIds.size;
  $("selCount").textContent = n ? `${n.toLocaleString()} selected` : `${state.filteredTabs.length.toLocaleString()} shown`;
  $("btnSelClear").hidden = n === 0;
  $("selActions").hidden = n === 0;
}

async function focusTab(t) {
  await api.tabs.update(t.id, { active: true }).catch(() => {});
  if (t.windowId != null) await api.windows.update(t.windowId, { focused: true }).catch(() => {});
}

// ---------- Dry-Run Planner & Renderer ----------

function runDryRun(actions, title, subsetTabIds = null) {
  state.exemptCloseIds = new Set();
  state.keepOverrides = {};
  state.dryLimit = 120;
  state.dryActionSpec = { actions, title, subsetTabIds };
  computeDryRun();
}

/** Dry run for closing an arbitrary set of tabIds (e.g. selected tabs or a single domain). */
function runCloseIdsDryRun(tabIds, title) {
  const idSet = new Set(tabIds);
  const targets = state.allTabs.filter((t) => idSet.has(t.id) && t.id !== state.selfTabId);
  const opts = getPlannerOpts();
  const toClose = [];
  const protectedSkipped = [];
  for (const t of targets) {
    const why = Ops.protectionReason(t, opts);
    if (why) protectedSkipped.push({ tab: t, reason: why });
    else toClose.push({ tab: t, tabId: t.id, reason: "Selected for close", exempt: false });
  }
  state.exemptCloseIds = new Set();
  state.keepOverrides = {};
  state.dryLimit = 120;
  state.dryActionSpec = { customCloseIds: targets.map((t) => t.id), title };
  state.dryPlan = {
    createdAt: Date.now(),
    initialTabCount: targets.length,
    initialTabIds: tabsInScope().map((t) => t.id),
    actions: { customClose: true },
    options: opts,
    toClose,
    allCustomClose: toClose,
    windowPlans: [],
    groups: [],
    ungroupTabIds: [],
    toDiscard: [],
    warnings: Ops.closeWarnings(toClose),
    summary: {
      closeCount: toClose.length,
      movedCount: 0,
      groupCount: 0,
      groupedTabCount: 0,
      ungroupCount: 0,
      discardCount: 0,
      protectedCount: protectedSkipped.length,
      hasChanges: toClose.length > 0,
    },
  };
  state.dryStale = false;
  pickInitialDryTab();
  renderDryRun();
}

function computeDryRun() {
  if (!state.dryActionSpec) return;
  if (state.dryActionSpec.customCloseIds) {
    const idSet = new Set(state.dryActionSpec.customCloseIds);
    const opts = getPlannerOpts();
    const targets = state.allTabs.filter((t) => idSet.has(t.id) && t.id !== state.selfTabId);
    const allCustomClose = [];
    const protectedSkipped = [];
    for (const t of targets) {
      const why = Ops.protectionReason(t, opts);
      if (why) protectedSkipped.push({ tab: t, reason: why });
      else allCustomClose.push({ tab: t, tabId: t.id, reason: "Selected for close", exempt: state.exemptCloseIds.has(t.id) });
    }
    const activeClose = allCustomClose.filter((c) => !c.exempt);
    state.dryPlan = {
      createdAt: Date.now(),
      initialTabCount: targets.length,
      initialTabIds: tabsInScope().map((t) => t.id),
      actions: { customClose: true },
      options: opts,
      toClose: activeClose,
      allCustomClose,
      windowPlans: [],
      groups: [],
      ungroupTabIds: [],
      toDiscard: [],
      warnings: Ops.closeWarnings(activeClose),
      summary: {
        closeCount: activeClose.length,
        movedCount: 0,
        groupCount: 0,
        groupedTabCount: 0,
        ungroupCount: 0,
        discardCount: 0,
        protectedCount: protectedSkipped.length,
        hasChanges: activeClose.length > 0,
      },
    };
    state.dryStale = false;
    renderDryRun();
    return;
  }

  let inputTabs = tabsInScope();
  if (state.dryActionSpec.subsetTabIds) {
    const set = new Set(state.dryActionSpec.subsetTabIds);
    inputTabs = state.allTabs.filter((t) => set.has(t.id));
  }
  const plan = Ops.planPipeline(inputTabs, state.dryActionSpec.actions, getPlannerOpts());
  plan.initialTabIds = tabsInScope().map((t) => t.id);
  state.dryPlan = plan;
  state.dryStale = false;
  pickInitialDryTab();
  renderDryRun();
}

function pickInitialDryTab() {
  const s = state.dryPlan?.summary;
  if (!s) return;
  if (s.closeCount > 0 || state.dryPlan.dedupe?.clusters?.length || state.dryPlan.allCustomClose?.length) state.dryActiveTab = "closures";
  else if (s.groupCount > 0 || s.ungroupCount > 0) state.dryActiveTab = "groups";
  else if (s.movedCount > 0) state.dryActiveTab = "moves";
  else if (s.discardCount > 0) state.dryActiveTab = "sleep";
  else state.dryActiveTab = "closures";
}

function renderDryRun() {
  const box = $("dryRunBox");
  const plan = state.dryPlan;
  if (!plan) {
    box.hidden = true;
    return;
  }
  box.hidden = false;
  $("drHeadline").textContent = state.dryActionSpec?.title || "Dry-run preview";
  $("drStale").hidden = !state.dryStale;

  // Metrics strip
  const metrics = $("drMetrics");
  metrics.replaceChildren();
  const s = plan.summary;
  const addPill = (text, cls) => {
    const sp = document.createElement("span");
    sp.className = `badge${cls ? " " + cls : ""}`;
    sp.textContent = text;
    metrics.append(sp);
  };
  if (s.closeCount > 0) addPill(`−${s.closeCount} close`, "close");
  if (s.groupCount > 0) addPill(`${s.groupCount} groups (${s.groupedTabCount} tabs)`, "keep");
  if (s.ungroupCount > 0) addPill(`${s.ungroupCount} ungroup`, "");
  if (s.movedCount > 0) addPill(`${s.movedCount} moved`, "");
  if (s.discardCount > 0) addPill(`${s.discardCount} sleep`, "sleep");
  if (s.protectedCount > 0) addPill(`${s.protectedCount} protected`, "pin");
  if (!s.hasChanges) addPill("No changes needed", "keep");

  // Warnings
  const warnBox = $("drWarnings");
  warnBox.replaceChildren();
  if (plan.warnings.length) {
    warnBox.hidden = false;
    for (const w of plan.warnings) {
      const div = document.createElement("div");
      div.textContent = w;
      warnBox.append(div);
    }
  } else {
    warnBox.hidden = true;
  }

  // Dry-run section tabs
  const tabsEl = $("drTabs");
  tabsEl.replaceChildren();
  const defs = [
    ["closures", `Closures (${s.closeCount})`],
    ["groups", `Groups (${s.groupCount}${s.ungroupCount ? ` / −${s.ungroupCount}` : ""})`],
    ["moves", `Reorder (${s.movedCount})`],
    ["sleep", `Sleep (${s.discardCount})`],
  ];
  for (const [id, label] of defs) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.role = "tab";
    btn.textContent = label;
    btn.setAttribute("aria-selected", String(state.dryActiveTab === id));
    btn.addEventListener("click", () => {
      state.dryActiveTab = id;
      renderDryRun();
    });
    tabsEl.append(btn);
  }

  // Dry-run body
  const body = $("drBody");
  body.replaceChildren();
  if (state.dryActiveTab === "closures") renderDryClosures(body, plan);
  else if (state.dryActiveTab === "groups") renderDryGroups(body, plan);
  else if (state.dryActiveTab === "moves") renderDryMoves(body, plan);
  else if (state.dryActiveTab === "sleep") renderDrySleep(body, plan);

  // Apply button
  const applyBtn = $("btnDrApply");
  applyBtn.disabled = !s.hasChanges || state.executing;
  applyBtn.className = s.closeCount > 0 ? "danger-fill" : "primary";
  applyBtn.textContent = s.closeCount > 0 ? `Apply plan (close ${s.closeCount})` : "Apply plan";

  box.scrollIntoView({ behavior: "smooth", block: "nearest" });
}

function renderDryClosures(body, plan) {
  const clusters = plan.dedupe?.clusters || [];
  const staleList = plan.stale?.toClose || [];
  const customList = plan.allCustomClose || [];
  const now = Date.now();
  let rendered = 0;

  if (!clusters.length && !staleList.length && !customList.length) {
    const p = document.createElement("p");
    p.className = "empty center";
    p.textContent = "No tabs will be closed.";
    body.append(p);
    return;
  }

  for (const cl of clusters) {
    if (rendered >= state.dryLimit) break;
    const card = document.createElement("div");
    card.className = "dr-cluster";
    const hd = document.createElement("div");
    hd.className = "dr-cluster-hd";
    const name = document.createElement("span");
    name.textContent = cl.domain;
    const cnt = document.createElement("span");
    cnt.className = "badge dup";
    const activeCloses = cl.close.filter((c) => !c.exempt).length;
    cnt.textContent = `keep ${1 + cl.extraKeep.length}, close ${activeCloses}`;
    hd.append(name, cnt);
    card.append(hd);

    // Keeper row(s)
    for (const kt of [{ tab: cl.keep, tag: "KEEP" }, ...cl.extraKeep.map((e) => ({ tab: e.tab, tag: e.protection }))]) {
      const r = document.createElement("div");
      r.className = "dr-row";
      const b = document.createElement("span");
      b.className = "badge keep";
      b.textContent = kt.tag;
      const m = document.createElement("div");
      m.className = "dr-row-main";
      const tt = document.createElement("div");
      tt.className = "dr-row-title";
      tt.textContent = kt.tab.title || kt.tab.url;
      const sub = document.createElement("div");
      sub.className = "dr-row-sub";
      sub.textContent = `${Ops.formatAge(kt.tab.lastAccessed, now) ? Ops.formatAge(kt.tab.lastAccessed, now) + " · " : ""}${kt.tab.url}`;
      m.append(tt, sub);
      r.append(b, m);
      card.append(r);
    }

    // Closable duplicate rows with exempt checkbox + "Keep instead" button
    for (const c of cl.close) {
      rendered++;
      const r = document.createElement("div");
      r.className = `dr-row${c.exempt ? " exempt" : ""}`;
      const chk = document.createElement("input");
      chk.type = "checkbox";
      chk.checked = !c.exempt;
      chk.title = c.exempt ? "Re-include in close list" : "Uncheck to keep this tab";
      chk.addEventListener("change", () => {
        if (chk.checked) state.exemptCloseIds.delete(c.tabId);
        else state.exemptCloseIds.add(c.tabId);
        computeDryRun();
      });

      const b = document.createElement("span");
      b.className = c.exempt ? "badge" : "badge close";
      b.textContent = c.exempt ? "SKIP" : "CLOSE";

      const m = document.createElement("div");
      m.className = "dr-row-main";
      const tt = document.createElement("div");
      tt.className = "dr-row-title";
      tt.textContent = c.tab.title || c.tab.url;
      const sub = document.createElement("div");
      sub.className = "dr-row-sub";
      sub.textContent = `${c.reason}${Ops.formatAge(c.tab.lastAccessed, now) ? " · " + Ops.formatAge(c.tab.lastAccessed, now) : ""}`;
      sub.title = c.tab.url;
      m.append(tt, sub);

      const swap = document.createElement("button");
      swap.type = "button";
      swap.className = "link-btn";
      swap.textContent = "Keep";
      swap.title = "Keep this copy instead of the current keeper";
      swap.addEventListener("click", () => {
        state.keepOverrides[cl.key] = c.tabId;
        state.exemptCloseIds.delete(c.tabId);
        computeDryRun();
      });

      r.append(chk, b, m, swap);
      card.append(r);
    }
    body.append(card);
  }

  // Flat close entries (stale / custom selection)
  const flatCloses = [...staleList, ...customList];
  if (flatCloses.length && rendered < state.dryLimit) {
    const card = document.createElement("div");
    card.className = "dr-cluster";
    const hd = document.createElement("div");
    hd.className = "dr-cluster-hd";
    const name = document.createElement("span");
    name.textContent = staleList.length ? "Stale / filtered tabs" : "Selected tabs";
    const cnt = document.createElement("span");
    cnt.className = "badge close";
    cnt.textContent = String(flatCloses.filter((c) => !c.exempt).length);
    hd.append(name, cnt);
    card.append(hd);

    for (const c of flatCloses) {
      if (rendered >= state.dryLimit) break;
      rendered++;
      const r = document.createElement("div");
      r.className = `dr-row${c.exempt ? " exempt" : ""}`;
      const chk = document.createElement("input");
      chk.type = "checkbox";
      chk.checked = !c.exempt;
      chk.addEventListener("change", () => {
        if (chk.checked) state.exemptCloseIds.delete(c.tabId);
        else state.exemptCloseIds.add(c.tabId);
        computeDryRun();
      });
      const m = document.createElement("div");
      m.className = "dr-row-main";
      const tt = document.createElement("div");
      tt.className = "dr-row-title";
      tt.textContent = c.tab.title || c.tab.url;
      const sub = document.createElement("div");
      sub.className = "dr-row-sub";
      sub.textContent = `${c.reason} · ${c.tab.url}`;
      m.append(tt, sub);
      r.append(chk, m);
      card.append(r);
    }
    body.append(card);
  }

  const totalItems = clusters.reduce((s, cl) => s + cl.close.length, 0) + flatCloses.length;
  if (totalItems > rendered) {
    const more = document.createElement("div");
    more.className = "dr-more";
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "small";
    btn.textContent = `Show more (${totalItems - rendered} remaining)`;
    btn.addEventListener("click", () => {
      state.dryLimit += 150;
      renderDryRun();
    });
    more.append(btn);
    body.append(more);
  }
}

function renderDryGroups(body, plan) {
  if (!plan.groups.length && !plan.ungroupTabIds.length) {
    const p = document.createElement("p");
    p.className = "empty center";
    p.textContent = "No tab group changes in this plan.";
    body.append(p);
    return;
  }
  if (plan.ungroupTabIds.length) {
    const note = document.createElement("p");
    note.className = "hint-sm";
    note.textContent = `${plan.ungroupTabIds.length} tab${plan.ungroupTabIds.length === 1 ? "" : "s"} will be ungrouped.`;
    body.append(note);
  }
  const winNums = winNumberMap();
  for (const g of plan.groups.slice(0, state.dryLimit)) {
    const det = document.createElement("details");
    det.className = "dr-group-card";
    const sum = document.createElement("summary");
    const dot = document.createElement("span");
    dot.className = "tg-dot";
    dot.style.background = `var(--tg-${g.color})`;
    const name = document.createElement("span");
    name.className = "gr-name";
    name.textContent = g.title;
    const cnt = document.createElement("span");
    cnt.className = "badge";
    cnt.textContent = `${g.tabs.length} tabs${state.windows.length > 1 ? ` · W${winNums.get(g.windowId) || 1}` : ""}`;
    sum.append(dot, name, cnt);
    if (g.collapsed) {
      const col = document.createElement("span");
      col.className = "badge";
      col.textContent = "collapsed";
      sum.append(col);
    }
    det.append(sum);

    const ul = document.createElement("ul");
    ul.className = "dr-group-list";
    for (const t of g.tabs.slice(0, 40)) {
      const li = document.createElement("li");
      li.textContent = t.title || t.url;
      li.title = t.url;
      ul.append(li);
    }
    if (g.tabs.length > 40) {
      const li = document.createElement("li");
      li.textContent = `…and ${g.tabs.length - 40} more tabs`;
      ul.append(li);
    }
    det.append(ul);
    body.append(det);
  }
}

function renderDryMoves(body, plan) {
  const changedWins = plan.windowPlans.filter((w) => w.changed);
  if (!changedWins.length) {
    const p = document.createElement("p");
    p.className = "empty center";
    p.textContent = "Tabs are already in target order.";
    body.append(p);
    return;
  }
  const winNums = winNumberMap();
  for (const wp of changedWins) {
    const card = document.createElement("div");
    card.className = "dr-cluster";
    const hd = document.createElement("div");
    hd.className = "dr-cluster-hd";
    const name = document.createElement("span");
    name.textContent = `Window ${winNums.get(wp.windowId) || 1}`;
    const cnt = document.createElement("span");
    cnt.className = "badge";
    cnt.textContent = `${wp.moves.length} of ${wp.orderedTabs.length} tabs moved`;
    hd.append(name, cnt);
    card.append(hd);

    for (const mv of wp.moves.slice(0, 50)) {
      const r = document.createElement("div");
      r.className = "dr-row";
      const pos = document.createElement("span");
      pos.className = "badge";
      pos.textContent = `#${mv.fromIndex + 1}→#${mv.toIndex + 1}`;
      const m = document.createElement("div");
      m.className = "dr-row-main";
      const tt = document.createElement("div");
      tt.className = "dr-row-title";
      tt.textContent = mv.tab.title || mv.tab.url;
      const sub = document.createElement("div");
      sub.className = "dr-row-sub";
      sub.textContent = mv.tab.url;
      m.append(tt, sub);
      r.append(pos, m);
      card.append(r);
    }
    if (wp.moves.length > 50) {
      const more = document.createElement("div");
      more.className = "dr-row";
      more.textContent = `…and ${wp.moves.length - 50} more tab moves`;
      card.append(more);
    }
    body.append(card);
  }
}

function renderDrySleep(body, plan) {
  if (!plan.toDiscard.length) {
    const p = document.createElement("p");
    p.className = "empty center";
    p.textContent = "No tabs will be put to sleep.";
    body.append(p);
    return;
  }
  const card = document.createElement("div");
  card.className = "dr-cluster";
  const hd = document.createElement("div");
  hd.className = "dr-cluster-hd";
  const name = document.createElement("span");
  name.textContent = "Tabs to unload (sleep)";
  const cnt = document.createElement("span");
  cnt.className = "badge sleep";
  cnt.textContent = String(plan.toDiscard.length);
  hd.append(name, cnt);
  card.append(hd);
  for (const d of plan.toDiscard.slice(0, state.dryLimit)) {
    const r = document.createElement("div");
    r.className = "dr-row";
    const m = document.createElement("div");
    m.className = "dr-row-main";
    const tt = document.createElement("div");
    tt.className = "dr-row-title";
    tt.textContent = d.tab.title || d.tab.url;
    const sub = document.createElement("div");
    sub.className = "dr-row-sub";
    sub.textContent = `${d.reason} · ${d.tab.url}`;
    m.append(tt, sub);
    r.append(m);
    card.append(r);
  }
  body.append(card);
}

// ---------- Plan Execution (chunked, safe, with pre-apply snapshot & undo) ----------

const tick = () => new Promise((res) => setTimeout(res, 0));

function setProgress(pct, text) {
  $("drProgress").hidden = false;
  $("progFill").style.width = `${Math.max(0, Math.min(100, pct))}%`;
  $("progText").textContent = text;
}

async function applyDryRunPlan() {
  const plan = state.dryPlan;
  if (!plan || !plan.summary.hasChanges || state.executing) return;

  state.executing = true;
  state.cancelExec = false;
  $("btnDrApply").disabled = true;
  $("btnDrRecompute").disabled = true;

  const summary = { closed: 0, moved: 0, grouped: 0, ungrouped: 0, slept: 0, errors: 0 };
  let backupSnap = null;

  try {
    // 1. Auto-save a backup snapshot before modifying anything. No backup, no changes.
    setProgress(5, "Saving automatic backup snapshot…");
    const closedTabObjects = plan.toClose.map((c) => c.tab).filter((t) => t && t.id !== state.selfTabId);
    try {
      backupSnap = await saveSnapshot({
        label: `Before: ${state.dryActionSpec?.title || "Tab operation"}`,
        closedTabs: closedTabObjects,
        kind: "auto",
      });
    } catch (e) {
      $("btnDrApply").disabled = false;
      showBanner("bad", `Nothing was changed: the backup snapshot could not be saved (${e?.message || e}). Deleting old snapshots frees space.`);
      return;
    }

    // 2. Close tabs in chunks of 50 (never closing selfTabId).
    const closeIds = plan.toClose.map((c) => c.tabId).filter((id) => id !== state.selfTabId);
    if (closeIds.length) {
      for (let i = 0; i < closeIds.length; i += 50) {
        if (state.cancelExec) break;
        const batch = closeIds.slice(i, i + 50);
        setProgress(10 + Math.round((i / closeIds.length) * 30), `Closing duplicates/tabs (${i}/${closeIds.length})…`);
        try {
          await api.tabs.remove(batch);
          summary.closed += batch.length;
        } catch {
          for (const id of batch) {
            await api.tabs.remove(id).then(() => summary.closed++, () => summary.errors++);
          }
        }
        await tick();
      }
    }

    // Refresh live tab IDs before moving/grouping so we never reference closed/missing tabs.
    const liveIdsNow = new Set((await api.tabs.query({})).map((t) => t.id));

    // 3. Ungroup tabs if requested or rebuilding groups.
    const toUngroup = [];
    if (plan.actions.ungroupAll) {
      toUngroup.push(...plan.ungroupTabIds.filter((id) => liveIdsNow.has(id)));
    } else if (plan.actions.group && !plan.options.preserveExistingGroups) {
      // Clear existing groups on unpinned tabs we are reorganizing so browser group constraints don't block moves.
      for (const wp of plan.windowPlans) {
        for (const t of wp.orderedTabs) {
          if (liveIdsNow.has(t.id) && t.groupId != null && t.groupId >= 0) toUngroup.push(t.id);
        }
      }
    } else if (plan.ungroupTabIds.length) {
      toUngroup.push(...plan.ungroupTabIds.filter((id) => liveIdsNow.has(id)));
    }

    const uniqueUngroup = [...new Set(toUngroup)];
    if (uniqueUngroup.length && typeof api.tabs?.ungroup === "function" && !state.cancelExec) {
      setProgress(45, `Ungrouping ${uniqueUngroup.length} tabs…`);
      for (let i = 0; i < uniqueUngroup.length; i += 80) {
        if (state.cancelExec) break;
        const batch = uniqueUngroup.slice(i, i + 80);
        try {
          await api.tabs.ungroup(batch);
          summary.ungrouped += batch.length;
        } catch {
          for (const id of batch) {
            await api.tabs.ungroup(id).then(() => summary.ungrouped++, () => {});
          }
        }
        await tick();
      }
    }

    // 4. Move / rearrange tabs per window in target order.
    if (plan.windowPlans.length && !state.cancelExec) {
      const totalMoves = plan.windowPlans.reduce((s, w) => s + w.orderedTabIds.length, 0);
      let done = 0;
      for (const wp of plan.windowPlans) {
        if (state.cancelExec) break;
        if (!wp.changed && !plan.actions.group) continue;
        const ids = wp.orderedTabIds.filter((id) => liveIdsNow.has(id));
        if (!ids.length) continue;

        // Recompute current pinned count in target window so index is always valid.
        const winTabs = await api.tabs.query({ windowId: wp.windowId }).catch(() => []);
        const pinnedCount = winTabs.filter((t) => t.pinned).length;

        for (let i = 0; i < ids.length; i += 60) {
          if (state.cancelExec) break;
          const batch = ids.slice(i, i + 60);
          setProgress(52 + Math.round((done / Math.max(1, totalMoves)) * 23), `Arranging tabs (${done}/${totalMoves})…`);
          try {
            await api.tabs.move(batch, { windowId: wp.windowId, index: pinnedCount + i });
            summary.moved += batch.length;
          } catch {
            for (let j = 0; j < batch.length; j++) {
              await api.tabs.move(batch[j], { windowId: wp.windowId, index: pinnedCount + i + j }).then(() => summary.moved++, () => summary.errors++);
            }
          }
          done += batch.length;
          await tick();
        }
      }
    }

    // 5. Create native browser tab groups.
    if (plan.groups.length && state.groupApiSupported && !state.cancelExec) {
      const activeIds = new Set((await api.tabs.query({ active: true })).map((t) => t.id));
      for (let i = 0; i < plan.groups.length; i++) {
        if (state.cancelExec) break;
        const g = plan.groups[i];
        const ids = g.tabIds.filter((id) => liveIdsNow.has(id));
        if (!ids.length) continue;
        setProgress(76 + Math.round((i / plan.groups.length) * 16), `Grouping "${g.title}" (${i + 1}/${plan.groups.length})…`);
        try {
          const groupId = await api.tabs.group({ tabIds: ids });
          const containsActive = ids.some((id) => activeIds.has(id));
          await api.tabGroups.update(groupId, {
            title: g.title,
            color: g.color,
            collapsed: g.collapsed && !containsActive,
          }).catch(() => {});
          summary.grouped++;
        } catch {
          summary.errors++;
        }
        await tick();
      }
    }

    // 6. Sleep (discard) background tabs.
    if (plan.toDiscard.length && typeof api.tabs?.discard === "function" && !state.cancelExec) {
      const ids = plan.toDiscard.map((d) => d.tabId).filter((id) => liveIdsNow.has(id) && id !== state.selfTabId);
      for (let i = 0; i < ids.length; i += 15) {
        if (state.cancelExec) break;
        const batch = ids.slice(i, i + 15);
        setProgress(92 + Math.round((i / Math.max(1, ids.length)) * 8), `Putting tabs to sleep (${i}/${ids.length})…`);
        await Promise.all(batch.map((id) => api.tabs.discard(id).then(() => summary.slept++, () => {})));
        await tick();
      }
    }

    setProgress(100, "Done");
    const parts = [];
    if (summary.closed) parts.push(`closed ${summary.closed} tabs`);
    if (summary.grouped) parts.push(`created ${summary.grouped} groups`);
    if (summary.ungrouped && plan.actions.ungroupAll) parts.push(`ungrouped ${summary.ungrouped} tabs`);
    if (summary.moved && !summary.grouped) parts.push(`rearranged tabs`);
    if (summary.slept) parts.push(`put ${summary.slept} tabs to sleep`);
    const verb = state.cancelExec ? "Stopped early" : "Applied plan";
    const msg = `${verb}: ${parts.length ? parts.join(", ") : "no changes"}${summary.errors ? ` (${summary.errors} skipped)` : ""}.`;

    const actions = [];
    if (backupSnap.closedCount > 0 && summary.closed > 0) {
      actions.push({
        label: `Restore ${Math.min(summary.closed, backupSnap.closedCount)} closed tabs`,
        primary: true,
        onClick: () => restoreClosedFromSnapshot(backupSnap.id),
      });
    }
    showBanner(state.cancelExec ? "warn" : "ok", msg, actions);

    // Clear preview and refresh live list
    state.dryPlan = null;
    state.dryActionSpec = null;
    renderDryRun();
    await loadTabs();
  } catch (e) {
    showBanner("bad", `Action failed: ${e?.message || e}`);
  } finally {
    state.executing = false;
    $("drProgress").hidden = true;
    $("btnDrRecompute").disabled = false;
  }
}

// ---------- Snapshots & Export / Import ----------

async function loadSnapshots() {
  const got = (await api.storage.local.get(SNAPS_KEY))[SNAPS_KEY];
  state.snapshots = Array.isArray(got) ? got : [];
  renderSnapshots();
}

/** Change the stored snapshot list. Throws, changing nothing, when it can't be written. */
async function updateSnapshots(change) {
  // From storage, not state: another Tab Manager page may have saved one.
  const got = (await api.storage.local.get(SNAPS_KEY))[SNAPS_KEY];
  const next = Ops.retainSnapshots(change(Array.isArray(got) ? got : []), { maxAuto: MAX_AUTO_SNAPS, maxBytes: MAX_SNAPS_BYTES });
  await api.storage.local.set({ [SNAPS_KEY]: next });
  state.snapshots = next;
  renderSnapshots();
}

/** Save the open tabs. Throws if the snapshot didn't reach storage. */
async function saveSnapshot({ label = "Manual snapshot", closedTabs = [], kind = "manual" } = {}) {
  const snap = Ops.createSnapshot(state.allTabs, { label, groupsById: state.groupsById, closedTabs, kind });
  await updateSnapshots((list) => [snap, ...list]);
  return snap;
}

async function saveManualSnapshot() {
  try {
    const snap = await saveSnapshot();
    showBanner("ok", `Saved snapshot of ${snap.tabCount.toLocaleString()} tabs.`);
  } catch (e) {
    showBanner("bad", `Snapshot not saved: ${e?.message || e}. Deleting old snapshots frees space.`);
  }
}

/**
 * Run a restore without "Auto-close older duplicates" taking the restored tabs
 * for new copies and closing the open ones. `run` gets a function to report
 * each tab it creates.
 */
async function withAutoClosePaused(run) {
  const step = async (name, ids = []) => {
    const r = await api.runtime.sendMessage({ type: "restore-tabs", step: name, ids });
    if (!r?.ok) throw new Error(r?.error || "no answer from the extension");
  };
  try {
    await step("begin");
  } catch (e) {
    return showBanner("bad", `Nothing was restored: ${e?.message || e}`);
  }
  let ids = [];
  try {
    await run(async (tab) => {
      if (tab?.id != null) ids.push(tab.id);
      if (ids.length < 25) return;
      const batch = ids;
      ids = [];
      await step("track", batch);
    });
  } catch (e) {
    showBanner("bad", `Restore stopped: ${e?.message || e}`);
  } finally {
    await step("end", ids).catch(() => {});
  }
}

async function restoreClosedFromSnapshot(snapId) {
  const snap = state.snapshots.find((s) => s.id === snapId);
  if (!snap || !snap.closedTabs?.length) return showBanner("warn", "No closed tabs recorded in this snapshot.");
  await withAutoClosePaused(async (created) => {
    let reopened = 0;
    for (const t of snap.closedTabs) {
      if (!t.url || Ops.isInternalUrl(t.url)) continue;
      const tab = await api.tabs.create({ url: t.url, active: false, pinned: !!t.pinned }).catch(() => null);
      if (!tab) continue;
      reopened++;
      await created(tab);
    }
    showBanner("ok", `Restored ${reopened} closed tab${reopened === 1 ? "" : "s"}.`);
  });
  await loadTabs();
}

async function restoreFullSnapshot(snap) {
  const urls = (snap.tabs || []).filter((t) => t.url && !Ops.isInternalUrl(t.url));
  if (!urls.length) return showBanner("warn", "Snapshot has no restorable web tabs.");
  await withAutoClosePaused(async (created) => {
    const win = await api.windows.create({ url: urls[0].url, focused: false });
    await created(win.tabs?.[0]);
    let count = 1;
    for (let i = 1; i < urls.length; i++) {
      const tab = await api.tabs.create({ windowId: win.id, url: urls[i].url, active: false, pinned: !!urls[i].pinned }).catch(() => null);
      if (tab) {
        count++;
        await created(tab);
      }
      if (i % 25 === 0) await tick();
    }
    showBanner("ok", `Opened ${count} tabs from "${snap.label}" in a new window.`);
  });
  await loadTabs();
}

function downloadText(filename, content, mime) {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

function renderSnapshots() {
  const ul = $("snapList");
  ul.replaceChildren();
  $("snapEmpty").hidden = state.snapshots.length > 0;
  for (const s of state.snapshots) {
    const li = document.createElement("li");
    li.className = "snap-item";

    const top = document.createElement("div");
    top.className = "snap-top";
    const title = document.createElement("strong");
    title.textContent = s.label || "Snapshot";
    title.title = title.textContent;
    const time = document.createElement("time");
    time.textContent = new Date(s.at).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
    top.append(title, time);

    const meta = document.createElement("div");
    meta.className = "snap-meta";
    meta.textContent = `${s.tabCount.toLocaleString()} tabs captured${s.closedCount ? ` · ${s.closedCount.toLocaleString()} closed` : ""}${Ops.isAutoSnapshot(s) ? " · automatic backup" : ""}`;

    const acts = document.createElement("div");
    acts.className = "snap-acts";
    if (s.closedCount > 0) {
      const btnRc = document.createElement("button");
      btnRc.type = "button";
      btnRc.className = "small primary";
      btnRc.textContent = `Restore closed (${s.closedCount})`;
      btnRc.addEventListener("click", () => restoreClosedFromSnapshot(s.id));
      acts.append(btnRc);
    }
    const btnAll = document.createElement("button");
    btnAll.type = "button";
    btnAll.className = "small";
    btnAll.textContent = "Open session";
    btnAll.title = "Open all web tabs from this snapshot in a new window";
    btnAll.addEventListener("click", () => restoreFullSnapshot(s));
    acts.append(btnAll);

    const btnDl = document.createElement("button");
    btnDl.type = "button";
    btnDl.className = "small";
    btnDl.textContent = "JSON";
    btnDl.addEventListener("click", () => {
      downloadText(`hurtle-snapshot-${new Date(s.at).toISOString().slice(0, 10)}.json`, JSON.stringify(s, null, 2), "application/json");
    });
    acts.append(btnDl);

    const btnDel = document.createElement("button");
    btnDel.type = "button";
    btnDel.className = "small danger";
    btnDel.textContent = "Delete";
    btnDel.addEventListener("click", async () => {
      await updateSnapshots((list) => list.filter((x) => x.id !== s.id)).catch((e) => showBanner("bad", `Snapshot not deleted: ${e?.message || e}`));
    });
    acts.append(btnDel);

    li.append(top, meta, acts);
    ul.append(li);
  }
}

// ---------- Bulk actions on manually selected tabs ----------

function selectedTabObjects() {
  return state.allTabs.filter((t) => state.selectedIds.has(t.id));
}

$("btnSelVisible").addEventListener("click", () => {
  for (const t of state.filteredTabs) state.selectedIds.add(t.id);
  updateSelectionBar();
  renderExplorer();
});

$("btnSelDups").addEventListener("click", () => {
  state.selectedIds.clear();
  for (const c of state.dupInfo?.toClose || []) state.selectedIds.add(c.tabId);
  updateSelectionBar();
  renderExplorer();
  showBanner("", `Selected ${state.selectedIds.size} closable duplicate tabs.`);
});

$("btnSelClear").addEventListener("click", () => {
  state.selectedIds.clear();
  updateSelectionBar();
  renderExplorer();
});

$("btnBulkClose").addEventListener("click", () => {
  const ids = [...state.selectedIds].filter((id) => id !== state.selfTabId);
  if (!ids.length) return;
  runCloseIdsDryRun(ids, `Close ${ids.length} selected tabs`);
});

$("btnBulkSleep").addEventListener("click", async () => {
  if (typeof api.tabs?.discard !== "function") return showBanner("warn", "Tab sleeping is not supported in this browser.");
  const ids = selectedTabObjects().filter((t) => !t.active && !t.discarded && t.id !== state.selfTabId).map((t) => t.id);
  let n = 0;
  for (const id of ids) await api.tabs.discard(id).then(() => n++, () => {});
  showBanner("ok", `Put ${n} tab${n === 1 ? "" : "s"} to sleep.`);
  await loadTabs();
});

$("btnBulkGroup").addEventListener("click", async () => {
  if (!state.groupApiSupported) return showBanner("warn", "Native tab groups are not supported in this browser.");
  const tabs = selectedTabObjects().filter((t) => !t.pinned && t.id !== state.selfTabId);
  if (!tabs.length) return;
  const byWin = new Map();
  for (const t of tabs) {
    let arr = byWin.get(t.windowId);
    if (!arr) {
      arr = [];
      byWin.set(t.windowId, arr);
    }
    arr.push(t);
  }
  let created = 0;
  for (const [, list] of byWin.entries()) {
    const label = Ops.domainKey(list[0].url || list[0].pendingUrl, "domain");
    try {
      const gid = await api.tabs.group({ tabIds: list.map((t) => t.id) });
      await api.tabGroups.update(gid, { title: label, color: Ops.colorForKey(label) }).catch(() => {});
      created++;
    } catch {}
  }
  showBanner("ok", `Grouped ${tabs.length} tabs into ${created} group${created === 1 ? "" : "s"}.`);
  await loadTabs();
});

$("btnBulkMoveWin").addEventListener("click", async () => {
  const tabs = selectedTabObjects().filter((t) => t.id !== state.selfTabId);
  if (!tabs.length) return;
  const win = await api.windows.create({ tabId: tabs[0].id, focused: false });
  const rest = tabs.slice(1).map((t) => t.id);
  if (rest.length) await api.tabs.move(rest, { windowId: win.id, index: -1 }).catch(() => {});
  showBanner("ok", `Moved ${tabs.length} tab${tabs.length === 1 ? "" : "s"} to a new window.`);
  state.selectedIds.clear();
  await loadTabs();
});

$("btnBulkCopy").addEventListener("click", async () => {
  const urls = selectedTabObjects().map((t) => t.url || t.pendingUrl).filter(Boolean).join("\n");
  if (!urls) return;
  await navigator.clipboard.writeText(urls).catch(() => {});
  showBanner("ok", `Copied ${state.selectedIds.size} URLs to clipboard.`);
});

// ---------- Event wiring ----------

let searchTimer = 0;
$("searchInput").addEventListener("input", () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => {
    state.search = $("searchInput").value;
    $("listViewport").scrollTop = 0;
    recomputeDerived();
    renderExplorer();
  }, 80);
});

$("searchRegex").addEventListener("change", () => {
  state.searchRegex = $("searchRegex").checked;
  recomputeDerived();
  renderExplorer();
});

$("scopeSelect").addEventListener("change", () => {
  state.scope = $("scopeSelect").value;
  $("listViewport").scrollTop = 0;
  recomputeDerived();
  renderTopStats();
  renderExplorer();
});

$("ageFilter").addEventListener("change", () => {
  state.ageDays = Number($("ageFilter").value) || 0;
  $("listViewport").scrollTop = 0;
  recomputeDerived();
  renderExplorer();
});

for (const btn of document.querySelectorAll("#viewTabs button")) {
  btn.addEventListener("click", () => {
    state.view = btn.dataset.view;
    for (const b of document.querySelectorAll("#viewTabs button")) {
      b.setAttribute("aria-selected", String(b === btn));
    }
    $("listViewport").scrollTop = 0;
    buildFlatRows();
    renderExplorer();
  });
}

for (const btn of document.querySelectorAll("#filterChips button")) {
  btn.addEventListener("click", () => {
    state.filter = btn.dataset.filter;
    for (const b of document.querySelectorAll("#filterChips button")) {
      b.classList.toggle("active", b === btn);
    }
    $("listViewport").scrollTop = 0;
    recomputeDerived();
    renderExplorer();
  });
}

$("btnToggleExpand").addEventListener("click", () => {
  const groupKeys = state.flatRows.filter((r) => r.type === "group").map((r) => r.key);
  const allCollapsed = groupKeys.length > 0 && groupKeys.every((k) => state.collapsedGroups.has(k));
  if (allCollapsed) {
    state.collapsedGroups.clear();
    $("btnToggleExpand").textContent = "Collapse all";
  } else {
    for (const k of groupKeys) state.collapsedGroups.add(k);
    $("btnToggleExpand").textContent = "Expand all";
  }
  buildFlatRows();
  renderExplorer();
});

// Virtual scroll listener (throttled to animation frame)
let scrollRaf = 0;
$("listViewport").addEventListener("scroll", () => {
  if (scrollRaf) return;
  scrollRaf = requestAnimationFrame(() => {
    scrollRaf = 0;
    renderExplorer();
  });
});
addEventListener("resize", () => renderExplorer());

// Workbench mode tabs
function selectWbMode(mode) {
  for (const b of document.querySelectorAll("#wbTabs button")) {
    b.setAttribute("aria-selected", String(b.dataset.mode === mode));
  }
  for (const p of document.querySelectorAll(".wb-panel")) {
    p.hidden = p.dataset.panel !== mode;
  }
}
for (const b of document.querySelectorAll("#wbTabs button")) {
  b.addEventListener("click", () => selectWbMode(b.dataset.mode));
}

// Dry-run action buttons
$("btnDryDedupe").addEventListener("click", () => runDryRun({ dedupe: true }, "Close duplicate tabs"));
$("btnDryGroup").addEventListener("click", () => {
  const label = state.opts.groupBy === "domain-keyword" ? "domain + keyword" : state.opts.groupBy;
  runDryRun({ group: true }, `Group & arrange by ${label}`);
});
$("btnDryUngroup").addEventListener("click", () => runDryRun({ ungroupAll: true }, "Ungroup all tabs"));
$("btnDrySort").addEventListener("click", () => {
  const label = state.opts.sortBy === "domain-keyword" ? "domain + keyword" : state.opts.sortBy;
  runDryRun({ sort: true }, `Sort tabs by ${label}`);
});
$("btnDryStale").addEventListener("click", () => runDryRun({ closeStale: true }, "Close stale / matching tabs"));
$("btnDrySleep").addEventListener("click", () => runDryRun({ discard: true }, "Sleep inactive background tabs"));
$("btnDryPipeline").addEventListener("click", () => {
  const actions = {
    dedupe: state.opts.pipeDedupe,
    closeStale: state.opts.pipeStale,
    group: state.opts.pipeGroup,
    sort: !state.opts.pipeGroup && state.opts.pipeSortOnly,
    discard: state.opts.pipeSleep,
  };
  if (!Object.values(actions).some(Boolean)) return showBanner("warn", "Enable at least one pipeline step first.");
  runDryRun(actions, "Full pipeline");
});

$("btnDrClear").addEventListener("click", () => {
  state.dryPlan = null;
  state.dryActionSpec = null;
  renderDryRun();
});
$("btnDrRecompute").addEventListener("click", async () => {
  await loadTabs();
  computeDryRun();
});
$("btnDrRefresh").addEventListener("click", async () => {
  await loadTabs();
  computeDryRun();
});
$("btnDrApply").addEventListener("click", applyDryRunPlan);
$("btnCancelExec").addEventListener("click", () => {
  state.cancelExec = true;
});

// Topbar buttons & snapshots
$("btnRefresh").addEventListener("click", () => loadTabs());
$("btnSnapshot").addEventListener("click", saveManualSnapshot);
$("btnSnapNow").addEventListener("click", saveManualSnapshot);
$("btnExportMd").addEventListener("click", () => {
  const md = Ops.exportMarkdown(state.filteredTabs);
  downloadText(`hurtle-tabs-${new Date().toISOString().slice(0, 10)}.md`, md, "text/markdown;charset=utf-8");
});
$("btnExportJson").addEventListener("click", () => {
  const snap = Ops.createSnapshot(state.allTabs, { label: "Export", groupsById: state.groupsById });
  downloadText(`hurtle-tabs-${new Date().toISOString().slice(0, 10)}.json`, JSON.stringify(snap, null, 2), "application/json");
});
$("importSnapFile").addEventListener("change", async (e) => {
  const file = e.target.files?.[0];
  e.target.value = "";
  if (!file) return;
  try {
    const snap = Ops.normalizeSnapshot(JSON.parse(await file.text()), file.name);
    await updateSnapshots((list) => [snap, ...list]);
    showBanner("ok", `Imported "${snap.label}" (${snap.tabCount} tabs). Click "Open session" to restore.`);
  } catch (err) {
    showBanner("bad", `Could not import snapshot: ${err?.message || err}`);
  }
});

// Keyboard shortcuts
addEventListener("keydown", (e) => {
  const tag = document.activeElement?.tagName;
  const typing = tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
  if (e.key === "/" && !typing) {
    e.preventDefault();
    $("searchInput").focus();
    $("searchInput").select();
  } else if (e.key === "Escape" && typing) {
    document.activeElement.blur();
  } else if ((e.key === "r" || e.key === "R") && !typing && !e.ctrlKey && !e.metaKey) {
    e.preventDefault();
    loadTabs();
  }
});

// Parse URL hash parameters when opened from popup (e.g. #view=duplicates, #q=github.com, #dry=dedupe)
function applyHashIntent() {
  const h = new URLSearchParams(location.hash.replace(/^#/, ""));
  const view = h.get("view");
  if (view && ["domains", "prefix", "windows", "duplicates"].includes(view)) {
    state.view = view;
    for (const b of document.querySelectorAll("#viewTabs button")) {
      b.setAttribute("aria-selected", String(b.dataset.view === view));
    }
  }
  const mode = h.get("mode");
  if (mode && ["dedupe", "organize", "cleanup", "pipeline", "snapshots"].includes(mode)) {
    selectWbMode(mode);
  }
  const q = h.get("q");
  if (q != null) {
    state.search = q;
    $("searchInput").value = q;
  }
  const dry = h.get("dry");
  if (dry === "dedupe") runDryRun({ dedupe: true }, "Close duplicate tabs");
  else if (dry === "group") {
    const label = state.opts.groupBy === "domain-keyword" ? "domain + keyword" : state.opts.groupBy;
    runDryRun({ group: true }, `Group & arrange by ${label}`);
  }
  else if (dry === "pipeline") runDryRun({ dedupe: true, group: true }, "Dedupe, sort & group");
}

addEventListener("hashchange", () => {
  applyHashIntent();
  recomputeDerived();
  renderExplorer();
});

// Gentle live refresh when tabs change externally (debounced so 1000-tab operations never thrash)
let liveTimer = 0;
function scheduleLiveRefresh() {
  if (state.executing) return;
  clearTimeout(liveTimer);
  liveTimer = setTimeout(() => {
    if (!state.executing) loadTabs();
  }, 600);
}
api.tabs.onCreated.addListener(scheduleLiveRefresh);
api.tabs.onRemoved.addListener(scheduleLiveRefresh);
api.tabs.onMoved.addListener(scheduleLiveRefresh);
api.tabs.onUpdated.addListener((_, change) => {
  if (change.url || change.pinned !== undefined || change.discarded !== undefined || change.groupId !== undefined) {
    scheduleLiveRefresh();
  }
});

// Boot
(async () => {
  await initOptions();
  await Promise.all([loadTabs(), loadSnapshots()]);
  applyHashIntent();
  recomputeDerived();
  renderExplorer();
})();
