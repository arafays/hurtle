// Pure, side-effect-free tab management planner for Hurtle.
// Handles URL canonicalization, duplicate clustering, sorting, domain/URL
// grouping, stale-tab cleanup, memory-saving discard, combined pipelines,
// and session snapshots — designed to scale smoothly to 1,000+ tabs.
globalThis.HurtleTabOps ??= (() => {
  const GROUP_COLORS = ["blue", "cyan", "green", "yellow", "orange", "pink", "purple", "red", "grey"];

  const TRACKING_PREFIXES = ["utm_", "mc_", "hsa_", "oly_", "pk_", "piwik_", "mtm_"];
  const TRACKING_PARAMS = new Set([
    "fbclid", "gclid", "gclsrc", "dclid", "gbraid", "wbraid", "msclkid", "yclid", "twclid", "ttclid",
    "igshid", "igsh", "si", "ref", "ref_src", "ref_url", "feature", "spm", "_hsenc", "_hsmi",
    "mkt_tok", "trk", "trkinfo", "vero_id", "nr_email_referer", "ncid", "sr_share", "s_kwcid",
    "wickedid", "oly_anon_id", "oly_enc_id", "rb_clickid", "s_cid", "cmpid", "icid",
  ]);

  // Common multi-part public suffixes and hosting roots so foo.co.uk or user.github.io
  // don't collapse into a single giant "co.uk" or "github.io" group.
  const MULTI_PART_TLDS = new Set([
    "co.uk", "org.uk", "ac.uk", "gov.uk", "me.uk", "ltd.uk",
    "com.au", "net.au", "org.au", "edu.au", "gov.au",
    "co.jp", "ne.jp", "or.jp", "ac.jp", "go.jp",
    "com.br", "org.br", "net.br", "gov.br",
    "com.cn", "net.cn", "org.cn", "com.tw", "com.hk", "co.kr", "co.in", "org.in", "net.in",
    "co.nz", "org.nz", "co.za", "com.mx", "com.tr", "com.sg", "com.my", "com.ar", "com.pl",
    "com.ua", "com.vn", "com.ph", "com.pk", "com.sa", "com.eg", "co.il", "co.id", "co.th",
    "github.io", "gitlab.io", "pages.dev", "vercel.app", "netlify.app", "web.app",
    "firebaseapp.com", "appspot.com", "herokuapp.com", "blogspot.com", "wordpress.com",
    "substack.com", "notion.site", "readthedocs.io", "readthedocs.org", "cloudfront.net",
    "amazonaws.com", "azurewebsites.net", "workers.dev", "fly.dev", "onrender.com",
  ]);

  // Path namespaces where the meaningful grouping unit is two segments deep
  // (e.g. reddit.com/r/rust, github.com/orgs/rust-lang, en.wikipedia.org/wiki/...).
  const TWO_SEG_PREFIXES = new Set([
    "r", "u", "user", "users", "org", "orgs", "c", "channel", "channels", "group", "groups",
    "en", "en-us", "en-gb", "docs", "doc", "wiki", "p", "b", "t", "s", "g", "d",
  ]);

  const NEW_TAB_URLS = new Set([
    "", "about:blank", "about:newtab", "about:home", "chrome://newtab/", "chrome://newtab",
    "edge://newtab/", "brave://newtab/", "vivaldi://newtab/", "opera://startpage/",
  ]);

  const INTERNAL_SCHEME = /^(about|chrome|chrome-extension|moz-extension|edge|brave|vivaldi|opera|view-source|devtools|javascript|data|blob|file):/i;

  function parseUrl(raw) {
    if (!raw || typeof raw !== "string") return null;
    try {
      return new URL(raw);
    } catch {
      return null;
    }
  }

  function isInternalUrl(raw) {
    return !raw || INTERNAL_SCHEME.test(raw);
  }

  function isNewTabUrl(raw) {
    return NEW_TAB_URLS.has(String(raw || "").trim().toLowerCase());
  }

  function isIpHost(host) {
    return /^(\d{1,3}\.){3}\d{1,3}$/.test(host) || (host.startsWith("[") && host.endsWith("]"));
  }

  function stripLeadingSub(host) {
    return host.replace(/^(www\d*|m|mobile)\.(?=[^.]+\.[^.]+)/, "");
  }

  /** Registrable domain ("docs.github.com" -> "github.com", "foo.co.uk" -> "foo.co.uk"). */
  function registrableDomain(host) {
    host = String(host || "").toLowerCase().replace(/\.$/, "");
    if (!host || host === "localhost" || isIpHost(host)) return host;
    const parts = host.split(".").filter(Boolean);
    if (parts.length <= 2) return host;
    const last2 = parts.slice(-2).join(".");
    if (MULTI_PART_TLDS.has(last2) && parts.length >= 3) {
      return parts.slice(-3).join(".");
    }
    return last2;
  }

  /** Grouping / display key for a tab URL. mode: "domain" | "host" | "prefix". */
  function domainKey(raw, mode = "domain") {
    const u = parseUrl(raw);
    if (!u) return "(other)";
    if (u.protocol !== "http:" && u.protocol !== "https:") {
      if (u.protocol === "file:") return "file://";
      if (u.protocol === "about:") return `about:${u.pathname || "blank"}`;
      return `${u.protocol}//${u.hostname || ""}`.replace(/\/$/, "");
    }
    const host = u.hostname.toLowerCase().replace(/\.$/, "");
    if (mode === "host") return host || "(other)";
    if (mode === "prefix") {
      const cleanHost = stripLeadingSub(host);
      const segs = u.pathname.split("/").filter(Boolean);
      if (!segs.length) return cleanHost;
      const s0 = segs[0].toLowerCase();
      if (segs.length >= 2 && TWO_SEG_PREFIXES.has(s0)) {
        return `${cleanHost}/${segs[0]}/${segs[1]}`;
      }
      return `${cleanHost}/${segs[0]}`;
    }
    return registrableDomain(stripLeadingSub(host)) || host || "(other)";
  }

  function parseParamList(input) {
    if (Array.isArray(input)) return input.map((s) => String(s).trim().toLowerCase()).filter(Boolean);
    return String(input || "")
      .split(/[\s,]+/)
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
  }

  function parseDomainList(input) {
    if (Array.isArray(input)) return input.map((s) => String(s).trim().toLowerCase().replace(/^\.+/, "")).filter(Boolean);
    return String(input || "")
      .split(/[\s,\n]+/)
      .map((s) => s.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "").replace(/^\.+/, ""))
      .filter(Boolean);
  }

  const GENERIC_STEM_TOKENS = new Set([
    "site", "page", "home", "web", "online", "free", "best", "plus", "club", "zone",
    "hub", "lab", "labs", "live", "info", "wiki", "blog", "shop", "store", "cloud",
    "news", "mail", "host", "link", "tech", "app", "apps",
  ]);

  function domainMatchesList(rawUrl, domains) {
    if (!domains?.length) return false;
    const u = parseUrl(rawUrl);
    if (!u) return false;
    const host = u.hostname.toLowerCase().replace(/\.$/, "");
    if (!host) return false;
    return domains.some((d) => host === d || host.endsWith(`.${d}`));
  }

  /**
   * Parse domain keyword rules:
   * - Simple keywords: "note, docs" -> [{ label: "note", patterns: ["note"] }, ...]
   * - Named aliases: "notes: notehd, hdnote; dev=github, gitlab"
   */
  function parseKeywordRules(input) {
    if (!input) return [];
    if (Array.isArray(input)) {
      const out = [];
      for (const item of input) {
        if (item && typeof item === "object" && item.label && Array.isArray(item.patterns)) {
          const patterns = [...new Set(item.patterns.map((p) => String(p).trim().toLowerCase()).filter(Boolean))];
          if (patterns.length) out.push({ label: String(item.label).trim(), patterns });
        } else {
          const tok = String(item || "").trim().toLowerCase();
          if (tok) out.push({ label: tok, patterns: [tok] });
        }
      }
      return out;
    }

    const rules = [];
    const segments = String(input).split(/[;\n]+/);
    for (const rawSeg of segments) {
      const seg = rawSeg.trim();
      if (!seg) continue;
      const named = seg.match(/^([^:=]+)\s*[:=]\s*(.+)$/);
      if (named) {
        const label = named[1].trim();
        const patterns = [...new Set(named[2].split(/[\s,]+/).map((s) => s.trim().toLowerCase()).filter(Boolean))];
        if (label && patterns.length) rules.push({ label, patterns });
      } else {
        for (const rawTok of seg.split(/[\s,]+/)) {
          const tok = rawTok.trim().toLowerCase();
          if (tok) rules.push({ label: tok, patterns: [tok] });
        }
      }
    }
    return rules;
  }

  function matchKeywordRule(tab, rules, scope = "domain") {
    if (!rules?.length) return null;
    const url = tab.url || tab.pendingUrl || "";
    let hay = "";
    if (scope === "title-url") {
      hay = `${url} ${tab.title || ""}`.toLowerCase();
    } else if (scope === "url") {
      hay = url.toLowerCase();
    } else {
      const u = parseUrl(url);
      hay = (u ? u.hostname || domainKey(url, "domain") : domainKey(url, "domain")).toLowerCase();
    }
    for (const rule of rules) {
      if (rule.patterns.some((p) => hay.includes(p))) return rule.label;
    }
    return null;
  }

  function domainStem(regDomain) {
    if (!regDomain || regDomain === "localhost" || isIpHost(regDomain) || regDomain.includes("://") || regDomain.startsWith("(")) {
      return "";
    }
    const parts = regDomain.split(".").filter(Boolean);
    if (parts.length < 2) return "";
    const last2 = parts.slice(-2).join(".");
    if (MULTI_PART_TLDS.has(last2) && parts.length >= 3) {
      return parts.slice(0, -2).join(".");
    }
    return parts.slice(0, -1).join(".");
  }

  function diceBigrams(a, b) {
    if (a.length < 2 || b.length < 2) return 0;
    const counts = new Map();
    for (let i = 0; i < a.length - 1; i++) {
      const bg = a.slice(i, i + 2);
      counts.set(bg, (counts.get(bg) || 0) + 1);
    }
    let overlap = 0;
    for (let i = 0; i < b.length - 1; i++) {
      const bg = b.slice(i, i + 2);
      const n = counts.get(bg) || 0;
      if (n > 0) {
        overlap++;
        counts.set(bg, n - 1);
      }
    }
    return (2 * overlap) / (a.length - 1 + (b.length - 1));
  }

  function longestCommonSubstring(a, b) {
    if (!a || !b) return "";
    const m = a.length;
    const n = b.length;
    const dp = new Uint16Array(n + 1);
    let bestLen = 0;
    let bestEnd = 0;
    for (let i = 1; i <= m; i++) {
      let prev = 0;
      for (let j = 1; j <= n; j++) {
        const cur = dp[j];
        if (a[i - 1] === b[j - 1]) {
          const val = prev + 1;
          dp[j] = val;
          if (val > bestLen) {
            bestLen = val;
            bestEnd = i;
          }
        } else {
          dp[j] = 0;
        }
        prev = cur;
      }
    }
    return bestLen > 0 ? a.slice(bestEnd - bestLen, bestEnd) : "";
  }

  function commonSubstringAcross(stems, minLen = 4) {
    if (!stems.length) return "";
    if (stems.length === 1) return stems[0];
    const shortest = stems.reduce((a, b) => (a.length <= b.length ? a : b));
    for (let len = shortest.length; len >= minLen; len--) {
      let best = "";
      for (let i = 0; i <= shortest.length - len; i++) {
        const sub = shortest.slice(i, i + len);
        if (stems.every((s) => s.includes(sub))) {
          if (!best || sub < best) best = sub;
        }
      }
      if (best) return best;
    }
    return "";
  }

  function hasSharedTokenMatch(a, b) {
    const minLen = Math.min(a.length, b.length);
    const toksA = a.split(/[-_.]+/).filter((t) => t.length >= 4 && !GENERIC_STEM_TOKENS.has(t));
    const toksB = b.split(/[-_.]+/).filter((t) => t.length >= 4 && !GENERIC_STEM_TOKENS.has(t));
    return (
      toksA.some((t) => b.includes(t) && t.length / minLen >= 0.4) ||
      toksB.some((t) => a.includes(t) && t.length / minLen >= 0.4)
    );
  }

  /**
   * Cluster domain stems that share a root keyword (e.g. "notehd" & "hdnote" -> "note").
   * Uses 4-gram indexing so it stays linear on 1,000+ tabs.
   */
  function autoClusterStems(uniqueStems) {
    const stems = uniqueStems.filter((s) => s.length >= 4);
    const result = new Map();
    if (stems.length < 2) return result;

    const subIndex = new Map();
    const tokenIndex = new Map();
    for (let i = 0; i < stems.length; i++) {
      const s = stems[i];
      for (let p = 0; p <= s.length - 4; p++) {
        const sub = s.slice(p, p + 4);
        let list = subIndex.get(sub);
        if (!list) {
          list = [];
          subIndex.set(sub, list);
        }
        list.push(i);
      }
      for (const tok of s.split(/[-_.]+/)) {
        if (tok.length >= 4 && !GENERIC_STEM_TOKENS.has(tok)) {
          let list = tokenIndex.get(tok);
          if (!list) {
            list = [];
            tokenIndex.set(tok, list);
          }
          list.push(i);
        }
      }
    }

    const seenPairs = new Set();
    const pairs = [];
    const addCandidates = (list) => {
      if (list.length < 2 || list.length > 64) return;
      for (let x = 0; x < list.length; x++) {
        for (let y = x + 1; y < list.length; y++) {
          const i = list[x];
          const j = list[y];
          if (i === j) continue;
          const lo = i < j ? i : j;
          const hi = i < j ? j : i;
          const pk = `${lo}:${hi}`;
          if (seenPairs.has(pk)) continue;
          seenPairs.add(pk);
          const a = stems[lo];
          const b = stems[hi];
          const lcs = longestCommonSubstring(a, b);
          if (lcs.length < 4) continue;
          const dice = diceBigrams(a, b);
          const minLen = Math.min(a.length, b.length);
          if ((dice >= 0.65 && lcs.length / minLen >= 0.45) || hasSharedTokenMatch(a, b)) {
            pairs.push({ lo, hi, dice, lcsLen: lcs.length });
          }
        }
      }
    };

    for (const list of subIndex.values()) addCandidates(list);
    for (const list of tokenIndex.values()) addCandidates(list);
    if (!pairs.length) return result;

    pairs.sort((p, q) => q.dice - p.dice || q.lcsLen - p.lcsLen);

    const parent = Array.from({ length: stems.length }, (_, i) => i);
    const members = Array.from({ length: stems.length }, (_, i) => [i]);
    const find = (x) => {
      while (parent[x] !== x) {
        parent[x] = parent[parent[x]];
        x = parent[x];
      }
      return x;
    };

    for (const { lo, hi } of pairs) {
      const ra = find(lo);
      const rb = find(hi);
      if (ra === rb) continue;
      const merged = [...members[ra], ...members[rb]];
      // Ensure every domain in the cluster still literally contains a shared >=4-char keyword.
      if (!commonSubstringAcross(merged.map((idx) => stems[idx]), 4)) continue;
      parent[rb] = ra;
      members[ra] = merged;
      members[rb] = [];
    }

    for (let i = 0; i < stems.length; i++) {
      if (parent[i] !== i || members[i].length < 2) continue;
      const groupStems = members[i].map((idx) => stems[idx]);
      const label = commonSubstringAcross(groupStems, 4);
      if (!label) continue;
      for (const s of groupStems) result.set(s, label);
    }
    return result;
  }

  /**
   * Resolve domain + keyword grouping metadata for each tab in a list.
   * Explicit keyword rules run first; remaining stems can auto-cluster when enabled.
   */
  function resolveGroupingKeys(tabs, opts = {}) {
    const rules = parseKeywordRules(opts.groupKeywords);
    const kwScope = opts.keywordScope || "domain";
    const autoCluster = opts.autoClusterSimilar !== false;
    const perTab = new Map();
    const stemSet = new Set();

    for (const t of tabs || []) {
      const url = t.url || t.pendingUrl || "";
      const regDomain = domainKey(url, "domain");
      const explicit = matchKeywordRule(t, rules, kwScope);
      const stem = domainStem(regDomain);
      if (!explicit && autoCluster && stem.length >= 4) {
        stemSet.add(stem);
      }
      perTab.set(t, { regDomain, explicit, stem });
    }

    const stemClusters = autoCluster ? autoClusterStems([...stemSet]) : new Map();
    const out = new Map();
    for (const [t, info] of perTab.entries()) {
      const autoLabel = !info.explicit && info.stem ? stemClusters.get(info.stem) || null : null;
      const keywordCluster = info.explicit || autoLabel || null;
      const sortCluster = keywordCluster || info.regDomain;
      out.set(t, {
        regDomain: info.regDomain,
        keywordCluster,
        sortCluster,
      });
    }
    return out;
  }

  function isTrackingParam(name, extraSet) {
    const k = name.toLowerCase();
    if (extraSet?.has(k) || TRACKING_PARAMS.has(k)) return true;
    return TRACKING_PREFIXES.some((p) => k.startsWith(p));
  }

  /**
   * Produce a canonical duplicate-comparison key and metadata describing
   * what normalization was applied.
   * matchMode: "exact" | "no-hash" | "clean" | "no-query" | "domain"
   */
  function canonicalUrl(raw, opts = {}) {
    const mode = opts.matchMode || "clean";
    const s = String(raw || "");
    if (mode === "exact") {
      return { key: s, mode, strippedHash: false, strippedParams: [], normalizedHost: false };
    }
    const u = parseUrl(s);
    if (!u) {
      return { key: s, mode, strippedHash: false, strippedParams: [], normalizedHost: false };
    }
    if (mode === "domain") {
      return { key: `domain:${domainKey(s, "domain")}`, mode, strippedHash: !!u.hash, strippedParams: [], normalizedHost: true };
    }

    const isWeb = u.protocol === "http:" || u.protocol === "https:";
    const strippedHash = !!u.hash;
    const scheme = mode === "no-hash" ? u.protocol : isWeb ? "https:" : u.protocol;
    let host = u.hostname.toLowerCase().replace(/\.$/, "");
    let normalizedHost = false;
    if (mode !== "no-hash" && isWeb && opts.ignoreSubdomainPrefix !== false) {
      const stripped = stripLeadingSub(host);
      if (stripped !== host) {
        host = stripped;
        normalizedHost = true;
      }
    }
    const port =
      (u.protocol === "http:" && u.port === "80") || (u.protocol === "https:" && u.port === "443")
        ? ""
        : u.port;
    const hostPort = port ? `${host}:${port}` : host;

    let pathname = u.pathname || "/";
    if (mode !== "no-hash" && pathname.length > 1 && pathname.endsWith("/")) {
      pathname = pathname.replace(/\/+$/, "");
    }

    if (mode === "no-hash") {
      const key = isWeb ? `${scheme}//${hostPort}${pathname}${u.search}` : `${u.protocol}//${u.host}${u.pathname}${u.search}`;
      return { key, mode, strippedHash, strippedParams: [], normalizedHost };
    }

    if (mode === "no-query") {
      const strippedParams = [...new Set([...u.searchParams.keys()])];
      const key = isWeb ? `${scheme}//${hostPort}${pathname}` : `${u.protocol}//${u.host}${pathname}`;
      return { key, mode, strippedHash, strippedParams, normalizedHost };
    }

    // "clean" mode: drop tracking & user-ignored params, sort remaining query params.
    const extraSet = new Set(parseParamList(opts.ignoreParams));
    const kept = [];
    const strippedParams = [];
    for (const [k, v] of u.searchParams.entries()) {
      if (isTrackingParam(k, extraSet)) {
        strippedParams.push(k);
      } else {
        kept.push([k, v]);
      }
    }
    kept.sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0) : a[0] < b[0] ? -1 : 1));
    const search = kept.length
      ? "?" + kept.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join("&")
      : "";
    const key = isWeb ? `${scheme}//${hostPort}${pathname}${search}` : `${u.protocol}//${u.host}${pathname}${search}`;
    return {
      key,
      mode,
      strippedHash,
      strippedParams: [...new Set(strippedParams)],
      normalizedHost,
    };
  }

  /** Human-readable explanation of why two tabs matched as duplicates. */
  function matchReason(keepTab, dupTab, keepCanon, dupCanon) {
    if ((keepTab.url || "") === (dupTab.url || "")) return "Exact URL match";
    if (keepCanon.mode === "domain") return `Same domain (${domainKey(dupTab.url, "domain")})`;
    if (keepCanon.mode === "no-query") return "Same URL path (ignored query string)";
    const parts = [];
    const params = [...new Set([...(keepCanon.strippedParams || []), ...(dupCanon.strippedParams || [])])];
    if (params.length) parts.push(`ignored ?${params.slice(0, 3).join(", ")}${params.length > 3 ? "…" : ""}`);
    if (keepCanon.strippedHash || dupCanon.strippedHash) parts.push("ignored #hash");
    if (keepCanon.normalizedHost || dupCanon.normalizedHost) parts.push("normalized host");
    try {
      const a = new URL(keepTab.url);
      const b = new URL(dupTab.url);
      if (a.protocol !== b.protocol) parts.push("http/https");
      if (a.pathname !== b.pathname) parts.push("trailing slash");
      if (!parts.length && a.search !== b.search) parts.push("reordered query params");
    } catch {}
    return parts.length ? `Same page (${parts.join(", ")})` : "Normalized URL match";
  }

  /** Deterministic group color for a label. */
  function colorForKey(key) {
    let h = 2166136261;
    const s = String(key || "");
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return GROUP_COLORS[Math.abs(h) % GROUP_COLORS.length];
  }

  /** Check whether a tab is protected from automatic closing. */
  function protectionReason(tab, opts = {}) {
    if (opts.selfTabId != null && tab.id === opts.selfTabId) return "Tab Manager";
    if (opts.protectPinned !== false && tab.pinned) return "Pinned";
    if (opts.protectActive !== false && tab.active) return "Active";
    if (opts.protectAudible !== false && tab.audible) return "Playing audio";
    if (opts.protectGrouped && tab.groupId != null && tab.groupId >= 0) return "In tab group";
    const excl = parseDomainList(opts.excludeDomains);
    if (excl.length && domainMatchesList(tab.url, excl)) return "Excluded domain";
    return null;
  }

  /** Compare two candidate tabs; returns negative if `a` should be kept over `b`. */
  function compareKeep(a, b, opts = {}) {
    const policy = opts.keepPolicy || "recent";
    const loadedTie = (x, y) => {
      if (opts.preferLoaded === false) return 0;
      const xd = x.discarded ? 1 : 0;
      const yd = y.discarded ? 1 : 0;
      return xd - yd;
    };

    if (policy === "loaded") {
      const d = loadedTie(a, b);
      if (d !== 0) return d;
      const t = (b.lastAccessed || 0) - (a.lastAccessed || 0);
      if (t !== 0) return t;
    } else if (policy === "recent") {
      const t = (b.lastAccessed || 0) - (a.lastAccessed || 0);
      if (t !== 0) return t;
      const d = loadedTie(a, b);
      if (d !== 0) return d;
    } else if (policy === "oldest") {
      const d = loadedTie(a, b);
      if (d !== 0) return d;
      const wid = (a.windowId || 0) - (b.windowId || 0);
      if (wid !== 0) return wid;
      const idx = (a.index || 0) - (b.index || 0);
      if (idx !== 0) return idx;
      return (a.id || 0) - (b.id || 0);
    } else if (policy === "newest") {
      const d = loadedTie(a, b);
      if (d !== 0) return d;
      const idDiff = (b.id || 0) - (a.id || 0);
      if (idDiff !== 0) return idDiff;
      return (b.index || 0) - (a.index || 0);
    }
    // Stable final tie-breaker: windowId, index, id
    if ((a.windowId || 0) !== (b.windowId || 0)) return (a.windowId || 0) - (b.windowId || 0);
    if ((a.index || 0) !== (b.index || 0)) return (a.index || 0) - (b.index || 0);
    return (a.id || 0) - (b.id || 0);
  }

  /** The same URL in another container or in a private window is another session, not a duplicate. */
  function tabIdentity(tab) {
    return `${tab.incognito ? "private" : ""}|${tab.cookieStoreId || ""}`;
  }

  /**
   * Detect duplicate clusters and plan which tabs to keep vs close.
   */
  function findDuplicates(tabs, opts = {}) {
    const scope = opts.scope || "all";
    const includeNewTabs = !!opts.includeNewTabs;
    const buckets = new Map();

    for (const tab of tabs || []) {
      const url = tab.url || tab.pendingUrl || "";
      if (!url) continue;
      if (!includeNewTabs && isNewTabUrl(url)) continue;
      if (opts.selfTabId != null && tab.id === opts.selfTabId) continue;

      const canon = canonicalUrl(url, opts);
      const bucketKey = `${scope === "per-window" ? `w${tab.windowId}:` : ""}${tabIdentity(tab)}:${canon.key}`;
      let list = buckets.get(bucketKey);
      if (!list) {
        list = [];
        buckets.set(bucketKey, list);
      }
      list.push({ tab, canon });
    }

    const clusters = [];
    const toClose = [];
    const protectedDuplicates = [];
    const keepOverrides = opts.keepOverrides || {};
    const exemptCloseIds = new Set(opts.exemptCloseIds || []);

    for (const [bucketKey, items] of buckets.entries()) {
      if (items.length < 2) continue;

      const protectedItems = [];
      const normalItems = [];
      for (const item of items) {
        const why = protectionReason(item.tab, opts);
        if (why) protectedItems.push({ ...item, protection: why });
        else normalItems.push(item);
      }

      let keepers = [];
      let closers = [];
      const overrideId = keepOverrides[bucketKey];

      if (overrideId != null && items.some((x) => x.tab.id === overrideId)) {
        const chosen = items.find((x) => x.tab.id === overrideId);
        keepers = [chosen, ...protectedItems.filter((x) => x.tab.id !== overrideId)];
        const keepSet = new Set(keepers.map((k) => k.tab.id));
        closers = items.filter((x) => !keepSet.has(x.tab.id)).sort((a, b) => compareKeep(a.tab, b.tab, opts));
      } else if (protectedItems.length > 0) {
        protectedItems.sort((a, b) => compareKeep(a.tab, b.tab, opts));
        keepers = protectedItems;
        closers = normalItems.sort((a, b) => compareKeep(a.tab, b.tab, opts));
      } else {
        normalItems.sort((a, b) => compareKeep(a.tab, b.tab, opts));
        keepers = [normalItems[0]];
        closers = normalItems.slice(1);
      }

      const primaryKeep = keepers[0];
      const closeEntries = closers.map((c) => ({
        tab: c.tab,
        tabId: c.tab.id,
        keepTabId: primaryKeep.tab.id,
        reason: matchReason(primaryKeep.tab, c.tab, primaryKeep.canon, c.canon),
        clusterKey: bucketKey,
        exempt: exemptCloseIds.has(c.tab.id),
      }));

      if (keepers.length > 1) {
        for (const k of keepers.slice(1)) {
          protectedDuplicates.push({ tab: k.tab, reason: k.protection || "Kept" });
        }
      }

      for (const c of closeEntries) {
        if (!c.exempt) toClose.push(c);
      }
      clusters.push({
        key: bucketKey,
        canonicalKey: primaryKeep.canon.key,
        domain: domainKey(primaryKeep.tab.url || primaryKeep.tab.pendingUrl, "domain"),
        keep: primaryKeep.tab,
        extraKeep: keepers.slice(1).map((k) => ({ tab: k.tab, protection: k.protection || "Kept" })),
        close: closeEntries,
        total: items.length,
      });
    }

    // Sort clusters: most closable duplicates first, then largest cluster, then domain
    clusters.sort((a, b) => b.close.length - a.close.length || b.total - a.total || a.domain.localeCompare(b.domain));

    return {
      clusters,
      toClose,
      protectedDuplicates,
      summary: {
        clusterCount: clusters.length,
        closeCount: toClose.length,
        protectedCount: protectedDuplicates.length,
      },
    };
  }

  /**
   * Older tabs that duplicate `newTab` and should close so `newTab` is the only copy.
   * Runs unattended, so it is stricter than the previewed cleanup: the #fragment
   * must match too (web apps route with it: #inbox and #sent are different
   * pages), and the tab on screen in another window is left alone.
   */
  function planAutoCloseDuplicates(newTab, tabs, opts = {}) {
    const url = newTab?.url || newTab?.pendingUrl || "";
    if (!url || isNewTabUrl(url)) return { closeIds: [], activateNew: false };
    const o = { ...opts, matchMode: opts.matchMode === "domain" ? "clean" : (opts.matchMode || "clean"), protectActive: false };
    const key = canonicalUrl(url, o).key;
    const hash = parseUrl(url)?.hash || "";
    const closeIds = [];
    let activateNew = false;
    for (const t of tabs || []) {
      if (t.id === newTab.id) continue;
      const u = t.url || t.pendingUrl || "";
      if (!u || isNewTabUrl(u)) continue;
      if (tabIdentity(t) !== tabIdentity(newTab)) continue;
      if (t.active && t.windowId !== newTab.windowId) continue;
      if (o.scope === "per-window" && t.windowId !== newTab.windowId) continue;
      if (canonicalUrl(u, o).key !== key || (parseUrl(u)?.hash || "") !== hash) continue;
      if (protectionReason(t, o)) continue;
      closeIds.push(t.id);
      if (t.active && t.windowId === newTab.windowId && !newTab.active) activateNew = true;
    }
    return { closeIds, activateNew };
  }

  /**
   * Titles as people read them: without a leading sleep mark or unread count
   * ("💤 ", "(3) ") and without the site's name at the end ("… - YouTube").
   * The site's name is an ending that names the host, or that most of the
   * host's tabs share.
   */
  function titleCleaner(tabs) {
    const SEP = /\s+[-–—|·•:»@]\s+/;
    const hostOf = (t) => (parseUrl(t.url || t.pendingUrl || "")?.hostname || "").toLowerCase().replace(/^www\./, "");
    const strip = (s) => (s || "").normalize("NFKC").replace(/^(?:\p{Extended_Pictographic}|[\s●•*]|\(\d+\+?\))+/u, "").trim();
    const squash = (s) => s.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
    const endings = new Map(); // host -> { n, ends: ending -> count }
    for (const t of tabs || []) {
      const h = hostOf(t);
      const e = endings.get(h) || { n: 0, ends: new Map() };
      endings.set(h, e);
      e.n++;
      const parts = strip(t.title).split(SEP);
      if (parts.length > 1) e.ends.set(parts.at(-1), (e.ends.get(parts.at(-1)) || 0) + 1);
    }
    return (t) => {
      const h = hostOf(t);
      const e = endings.get(h);
      const names = h.split(".").slice(0, -1).map(squash).filter((s) => s.length > 2);
      const title = strip(t.title);
      const parts = title.split(SEP);
      const isSite = (p) => {
        const s = squash(p);
        const n = e?.ends.get(p) || 0;
        return !s || names.some((name) => s.includes(name)) || (n >= 3 && n * 2 > e.n);
      };
      let keep = parts.length;
      while (keep > 1 && isSite(parts[keep - 1])) keep--;
      return keep === parts.length ? title : parts.slice(0, keep).join(" - ");
    };
  }

  /**
   * Codes like ABC-123 (catalog numbers, tickets, part numbers) in titles and
   * addresses: Map(tab → { series, number }). A series counts once some title
   * has it in capitals, so that "hair-32839" in an address isn't one.
   */
  function titleCodes(tabs, titleOf) {
    const NOT = /^(?:page|part|vol|ep|episode|season|top|id|no|video|scene|full|cd|dvd|hd|fps|covid)$/i;
    const inTitle = /(?<![\p{L}\p{N}])([a-z]{2,6})-(\d{3,5})(?!\p{N})/giu;
    const inUrl = /(?:^|[/=+ ])([a-z]{2,6})-(\d{3,5})(?![a-z0-9])/gi;
    const found = new Map();
    const known = new Set();
    for (const t of tabs) {
      const title = titleOf(t);
      const u = parseUrl(t.url || t.pendingUrl || "");
      let path = u ? u.pathname + " " + u.search.replace(/[?&]/g, " ") : "";
      try {
        path = decodeURIComponent(path);
      } catch {}
      const all = [...title.matchAll(inTitle), ...path.matchAll(inUrl)].filter((m) => !NOT.test(m[1]) && !/^(?:480|720|1080|1440|2160)$/.test(m[2]));
      for (const m of title.matchAll(inTitle)) if (m[1] === m[1].toUpperCase() && !NOT.test(m[1])) known.add(m[1]);
      if (all.length) found.set(t, all.map((m) => ({ series: m[1].toUpperCase(), number: Number(m[2]) })));
    }
    const out = new Map();
    for (const [t, codes] of found) {
      const c = codes.find((x) => known.has(x.series));
      if (c) out.set(t, c);
    }
    return out;
  }

  /**
   * Order tabs so that similar ones are next to each other, whatever their site:
   * first the ones with a code (ABC-123) by series and number, each followed by
   * tabs with nearly the same title, then chains of tabs whose titles share
   * unusual words or phrases, longest first, then the rest by site.
   * The result doesn't depend on the current order.
   */
  function orderBySimilarity(tabs) {
    const NEAR = 0.18; // least likeness to be neighbours
    const SAME = 0.5; // as good as the same title
    const titleOf = titleCleaner(tabs);
    const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
    const title = new Map(tabs.map((t) => [t, titleOf(t)]));
    const codes = titleCodes(tabs, titleOf);
    const list = tabs
      .map((t) => ({ t, title: title.get(t).toLowerCase(), site: domainKey(t.url || t.pendingUrl, "domain"), url: t.url || t.pendingUrl || "", code: codes.get(t) }))
      .sort((a, b) => cmp(a.title, b.title) || cmp(a.url, b.url) || (a.t.id || 0) - (b.t.id || 0));
    const n = list.length;

    // Words, and pairs of words that occur more than once, weighted by rarity.
    const STOP = new Set("a an the and or of to in on at for with from by as is are was be it its this that my your you her his she he we they i me not no how what when who why new all page search results result for".split(" "));
    const df = new Map();
    const terms = list.map((x) => {
      const words = x.title
        .split(/[^\p{L}\p{N}'’]+/u)
        // Scripts written without spaces: overlapping pairs of characters.
        .flatMap((w) => (/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(w) && w.length > 2 ? Array.from(w).slice(1).map((c, i) => Array.from(w)[i] + c) : [w]))
        .filter((w) => w.length > 1);
      const set = new Set();
      words.forEach((w, i) => {
        if (STOP.has(w)) return;
        if (!/^\p{N}+$/u.test(w) || w.length > 3) set.add(w);
        const next = words[i + 1];
        if (next && !STOP.has(next)) set.add(`${w} ${next}`);
      });
      for (const w of set) df.set(w, (df.get(w) || 0) + 1);
      return set;
    });
    const postings = new Map();
    terms.forEach((set, i) => {
      const weights = [];
      let sum = 0;
      for (const w of set) {
        const pair = w.includes(" ");
        if (pair && df.get(w) < 2) continue;
        const v = (pair ? 1.5 : 1) * Math.log((n + 1) / df.get(w));
        weights.push([w, v]);
        sum += v * v;
      }
      const norm = Math.sqrt(sum) || 1;
      for (const [w, v] of weights) {
        if (df.get(w) < 2) continue;
        if (!postings.has(w)) postings.set(w, []);
        postings.get(w).push([i, v / norm]);
      }
    });
    const likeness = Array.from({ length: n }, () => new Map());
    for (const p of postings.values()) {
      for (let a = 0; a < p.length; a++) {
        const row = likeness[p[a][0]];
        for (let b = a + 1; b < p.length; b++) row.set(p[b][0], (row.get(p[b][0]) || 0) + p[a][1] * p[b][1]);
      }
    }
    const edges = [];
    likeness.forEach((row, i) => row.forEach((s, j) => s >= NEAR && edges.push([s, i, j])));
    edges.sort((a, b) => b[0] - a[0] || a[1] - b[1] || a[2] - b[2]);

    // Tabs without a code that are nearly the same as one with a code go with it.
    const follows = new Map();
    for (const [s, i, j] of edges) {
      if (s < SAME) break;
      if (!!list[i].code === !!list[j].code) continue;
      const [coded, plain] = list[i].code ? [i, j] : [j, i];
      if (!follows.has(plain)) follows.set(plain, coded);
    }
    const out = [];
    const coded = list.map((_, i) => i).filter((i) => list[i].code);
    coded.sort((a, b) => cmp(list[a].code.series, list[b].code.series) || list[a].code.number - list[b].code.number || a - b);
    const followers = new Map();
    for (const [plain, c] of [...follows].sort((a, b) => a[0] - b[0])) followers.set(c, [...(followers.get(c) || []), plain]);
    for (const i of coded) out.push(i, ...(followers.get(i) || []));

    // Join the rest end to end, most alike first.
    const taken = new Set(out);
    const links = list.map(() => []);
    const root = list.map((_, i) => i);
    const find = (i) => {
      while (root[i] !== i) i = root[i] = root[root[i]];
      return i;
    };
    for (const [, i, j] of edges) {
      if (taken.has(i) || taken.has(j) || links[i].length > 1 || links[j].length > 1 || find(i) === find(j)) continue;
      root[find(i)] = find(j);
      links[i].push(j);
      links[j].push(i);
    }
    const chains = [];
    const rest = [];
    for (let i = 0; i < n; i++) {
      if (taken.has(i) || links[i].length > 1) continue;
      if (!links[i].length) {
        rest.push(i);
        continue;
      }
      const chain = [];
      for (let at = i; at !== undefined; at = links[at].find((x) => !taken.has(x))) {
        taken.add(at);
        chain.push(at);
      }
      chains.push(chain);
    }
    chains.sort((a, b) => b.length - a.length || a[0] - b[0]);
    rest.sort((a, b) => cmp(list[a].site, list[b].site) || a - b);
    return [...out, ...chains.flat(), ...rest].map((i) => list[i].t);
  }

  /** Compare two tabs for sorting/rearranging. */
  function makeTabComparator(tabs, opts = {}) {
    const sortBy = opts.sortBy || "domain";
    const dir = opts.direction === "desc" ? -1 : 1;
    const domainCounts = new Map();
    if (sortBy === "domain-count") {
      for (const t of tabs) {
        const d = domainKey(t.url || t.pendingUrl, "domain");
        domainCounts.set(d, (domainCounts.get(d) || 0) + 1);
      }
    }
    const kwInfo = sortBy === "domain-keyword" ? resolveGroupingKeys(tabs, opts) : null;
    const similar = sortBy === "similar" ? new Map(orderBySimilarity(tabs).map((t, i) => [t, i])) : null;
    const titleOf = sortBy === "title" ? titleCleaner(tabs) : null;
    const titles = titleOf && new Map(tabs.map((t) => [t, titleOf(t).toLowerCase()]));
    const cmpStr = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

    if (similar) return (a, b) => (similar.get(a) - similar.get(b)) * dir;
    return (a, b) => {
      const ua = (a.url || a.pendingUrl || "").toLowerCase();
      const ub = (b.url || b.pendingUrl || "").toLowerCase();
      const da = domainKey(ua, "domain");
      const db = domainKey(ub, "domain");
      let res = 0;

      if (sortBy === "domain") {
        res = cmpStr(da, db) || cmpStr(ua, ub);
      } else if (sortBy === "domain-keyword") {
        const ka = (kwInfo.get(a)?.sortCluster || da).toLowerCase();
        const kb = (kwInfo.get(b)?.sortCluster || db).toLowerCase();
        res = cmpStr(ka, kb) || cmpStr(da, db) || cmpStr(ua, ub);
      } else if (sortBy === "domain-count") {
        // Biggest clusters first by default in asc; reversed in desc.
        const ca = domainCounts.get(da) || 0;
        const cb = domainCounts.get(db) || 0;
        res = cb - ca || cmpStr(da, db) || cmpStr(ua, ub);
      } else if (sortBy === "url") {
        res = cmpStr(ua, ub);
      } else if (sortBy === "title") {
        res = cmpStr(titles.get(a), titles.get(b)) || cmpStr(ua, ub);
      } else if (sortBy === "recent") {
        res = (b.lastAccessed || 0) - (a.lastAccessed || 0) || cmpStr(da, db);
      } else if (sortBy === "oldest") {
        res = (a.lastAccessed || 0) - (b.lastAccessed || 0) || cmpStr(da, db);
      }
      if (res !== 0) return res * dir;
      return (a.index || 0) - (b.index || 0) || (a.id || 0) - (b.id || 0);
    };
  }

  /**
   * Unpinned and pinned tabs per window. With consolidateToWindowId, unpinned
   * tabs of the other windows count for that one, except across the private
   * boundary, which the browser doesn't let tabs cross.
   */
  function tabsByWindow(tabs, opts) {
    // Where windows share their tabs (Zen), arranging one arranges them all.
    if (opts.onlyWindowId != null) tabs = (tabs || []).filter((t) => t.windowId === opts.onlyWindowId);
    const targetWin = opts.consolidateToWindowId ?? null;
    const targetPrivate = targetWin != null && (tabs || []).some((t) => t.windowId === targetWin && t.incognito);
    const byWindow = new Map();
    for (const t of tabs || []) {
      const joins = targetWin != null && !t.pinned && !!t.incognito === targetPrivate;
      const wid = joins ? targetWin : t.windowId;
      let bucket = byWindow.get(wid);
      if (!bucket) byWindow.set(wid, (bucket = { pinned: [], unpinned: [] }));
      (t.pinned ? bucket.pinned : bucket.unpinned).push(t);
    }
    for (const [wid, b] of byWindow) {
      // Current strip order; tabs coming from other windows after the window's own.
      b.unpinned.sort((x, y) => (x.windowId === wid ? 0 : 1) - (y.windowId === wid ? 0 : 1) || x.windowId - y.windowId || (x.index || 0) - (y.index || 0));
    }
    return byWindow;
  }

  /**
   * Zen shows every tab in every window, and only Zen has a hidden tab after
   * the pinned ones, which leaves a gap in the indexes.
   */
  function windowsShareTabs(tabs) {
    const first = new Map(); // windowId -> its first unpinned tab
    const pinned = new Map();
    for (const t of tabs || []) {
      if (t.pinned) pinned.set(t.windowId, (pinned.get(t.windowId) || 0) + 1);
      else if (!first.has(t.windowId) || t.index < first.get(t.windowId).index) first.set(t.windowId, t);
    }
    return first.size > 1 && [...first.values()].every((t) => t.index === (pinned.get(t.windowId) || 0) + 1);
  }

  /**
   * The tabs without Zen's copies of them in other windows. Closing a copy closes
   * the real tab, so copies must never pass for duplicates. A copy is a sleeping
   * blank tab until it is looked at in its window (or grouped); then nothing but
   * the URL links it to the others. So a page counts as often as it is open in
   * one window, with `homeWindowId`'s tabs first. The windows' order is no
   * help: it can differ for a while. Other browsers' tabs come back as they are.
   */
  function realTabs(tabs, homeWindowId = null) {
    if (!windowsShareTabs(tabs)) return tabs;
    const live = tabs.filter((t) => !(t.discarded && t.url === "about:blank"));
    live.sort((a, b) => (b.windowId === homeWindowId) - (a.windowId === homeWindowId) || a.windowId - b.windowId || a.index - b.index);
    const inWindow = new Map();
    const counted = new Map();
    return live.filter((t) => {
      const page = `${!!t.incognito} ${t.cookieStoreId || ""} ${t.url}`;
      const here = `${t.windowId} ${page}`;
      const n = (inWindow.get(here) || 0) + 1;
      inWindow.set(here, n);
      if (n <= (counted.get(page) || 0)) return false;
      counted.set(page, n);
      return true;
    });
  }

  const isGrouped = (t) => t.groupId != null && t.groupId >= 0;

  /**
   * One window's target order, as blocks from left to right after the pinned tabs:
   *   { tabs }                                   loose tabs
   *   { groupId, tabs }                          an existing group (tabs may include new members)
   *   { groupId: null, title, color, collapsed, tabs }   a group to create
   */
  function windowPlan(windowId, pinnedCount, blocks, before) {
    blocks = blocks.filter((b) => b.tabs.length);
    const orderedTabs = blocks.flatMap((b) => b.tabs);
    // Compare places in the row, not `index`: that one can have gaps, and starts at 1 in Zen.
    const own = before.filter((t) => t.windowId === windowId);
    const moves = [];
    orderedTabs.forEach((t, i) => {
      if (own[i]?.id === t.id) return;
      const from = t.windowId === windowId ? pinnedCount + own.indexOf(t) : t.index;
      moves.push({ tabId: t.id, tab: t, fromWindowId: t.windowId, fromIndex: from, toWindowId: windowId, toIndex: pinnedCount + i });
    });
    return {
      windowId,
      pinnedCount,
      startIndex: pinnedCount,
      blocks: blocks.map(({ tabs, ...b }) => ({ ...b, tabIds: tabs.map((t) => t.id) })),
      orderedTabIds: orderedTabs.map((t) => t.id),
      orderedTabs,
      changed: moves.length > 0,
      moves,
    };
  }

  /**
   * Plan sorting tabs (per window, or consolidated into one window). Pinned tabs
   * stay in front. Groups stay whole and in their order, with their tabs sorted
   * inside; the loose tabs are sorted after them (or before: singletonPlacement).
   * With sortUngroup the groups go, and all tabs are sorted as one list.
   */
  function planSort(tabs, opts = {}) {
    const windowPlans = [];
    for (const [windowId, { pinned, unpinned }] of tabsByWindow(tabs, opts)) {
      const groups = new Map();
      const loose = [];
      for (const t of unpinned) {
        if (!isGrouped(t) || opts.sortUngroup) loose.push(t);
        else if (groups.has(t.groupId)) groups.get(t.groupId).push(t);
        else groups.set(t.groupId, [t]);
      }
      loose.sort(makeTabComparator(loose, opts));
      const blocks = [...groups].map(([groupId, list]) => ({ groupId, tabs: list.sort(makeTabComparator(list, opts)) }));
      if (opts.singletonPlacement === "start") blocks.unshift({ tabs: loose });
      else blocks.push({ tabs: loose });
      windowPlans.push(windowPlan(windowId, pinned.length, blocks, unpinned));
    }
    const ungroupTabIds = opts.sortUngroup ? windowPlans.flatMap((w) => w.orderedTabs.filter(isGrouped).map((t) => t.id)) : [];
    return {
      windowPlans,
      ungroupTabIds,
      summary: {
        windowsAffected: windowPlans.filter((w) => w.changed).length,
        movedCount: windowPlans.reduce((s, w) => s + w.moves.length, 0),
        totalConsidered: (tabs || []).filter((t) => !t.pinned).length,
      },
    };
  }

  /**
   * Plan native browser tab groups by domain, domain+keyword, exact host, or URL
   * prefix, and the order that puts each group's tabs together.
   *
   * preserveExistingGroups keeps the groups that are there, with their names and
   * colors: loose tabs join the one that matches (its title is the key, or most
   * of its tabs have it) and only the rest make new groups.
   *   groupsById      the browser's groups ({ id: { title, color } })
   *   groupNames      saved names: { key: { title, color } }
   *   skipGroupKeys   keys not to group this time
   */
  function planGroups(tabs, opts = {}) {
    const groupBy = opts.groupBy || "domain";
    const minGroupSize = Math.max(1, Number(opts.minGroupSize) || 2);
    const sortGroupsBy = opts.sortGroupsBy || "count";
    const sortWithinGroup = opts.sortWithinGroup || "url";
    const preserveExisting = !!opts.preserveExistingGroups;
    const excludeInternal = opts.excludeInternal !== false;
    const mergeKeywordGroups = opts.mergeKeywordGroups !== false;
    const groupExcludeDomains = parseDomainList(opts.groupExcludeDomains);
    const groupsById = opts.groupsById || {};
    const groupNames = opts.groupNames || {};
    const skip = new Set(opts.skipGroupKeys || []);
    const titleOf = (key) => groupNames[key]?.title || key;
    const byIndex = (a, b) => (a.index || 0) - (b.index || 0);

    const allGroups = [];
    const skippedGroups = [];
    const ungroupTabIds = [];
    const windowPlans = [];
    let singletonCount = 0;

    for (const [windowId, { pinned, unpinned }] of tabsByWindow(tabs, opts)) {
      const keptLoose = []; // our own page and browser pages stay where they were, in front
      const excludedTabs = [];
      const candidates = [];
      const existing = new Map(); // groupId -> tabs

      for (const t of unpinned) {
        const url = t.url || t.pendingUrl;
        if (preserveExisting && isGrouped(t)) {
          if (existing.has(t.groupId)) existing.get(t.groupId).push(t);
          else existing.set(t.groupId, [t]);
        } else if ((opts.selfTabId != null && t.id === opts.selfTabId) || (excludeInternal && isInternalUrl(url))) {
          keptLoose.push(t);
        } else if (groupExcludeDomains.length && domainMatchesList(url, groupExcludeDomains)) {
          excludedTabs.push(t);
        } else {
          candidates.push(t);
        }
      }

      const keyed = [...candidates, ...[...existing.values()].flat()];
      const needKwInfo = groupBy === "domain-keyword" || sortGroupsBy === "keyword";
      const kwInfo = needKwInfo ? resolveGroupingKeys(keyed, opts) : null;
      const keyOf = (t) => {
        const url = t.url || t.pendingUrl;
        if (groupBy !== "domain-keyword") return domainKey(url, groupBy);
        return (mergeKeywordGroups && kwInfo.get(t)?.keywordCluster) || domainKey(url, "domain");
      };
      const clusterOf = (list, key) => (kwInfo && kwInfo.get(list[0])?.sortCluster) || key;

      const winGroups = [];
      const byTitle = new Map();
      const byMajority = new Map();
      for (const [groupId, list] of existing) {
        const counts = new Map();
        for (const t of list) counts.set(keyOf(t), (counts.get(keyOf(t)) || 0) + 1);
        const [topKey, n] = [...counts].sort((a, b) => b[1] - a[1])[0];
        const info = groupsById[groupId] || {};
        const g = {
          windowId,
          groupId,
          key: topKey,
          title: info.title || "",
          sortCluster: clusterOf(list, topKey),
          color: info.color || "grey",
          tabs: list,
          firstIndex: Math.min(...list.map((t) => unpinned.indexOf(t))),
          joinCount: 0,
        };
        winGroups.push(g);
        const title = g.title.toLowerCase();
        if (title && !byTitle.has(title)) byTitle.set(title, g);
        if (n * 2 > list.length && !byMajority.has(topKey)) byMajority.set(topKey, g);
      }

      const keyBuckets = new Map();
      for (const t of candidates) {
        const key = keyOf(t);
        if (keyBuckets.has(key)) keyBuckets.get(key).push(t);
        else keyBuckets.set(key, [t]);
      }

      const singletons = [...excludedTabs];
      for (const [key, items] of keyBuckets) {
        const title = titleOf(key);
        const home = byTitle.get(title.toLowerCase()) || byTitle.get(key.toLowerCase()) || byMajority.get(key);
        if (!home && items.length < minGroupSize) {
          singletons.push(...items);
          continue;
        }
        if (skip.has(key)) {
          singletons.push(...items);
          skippedGroups.push({ windowId, key, title, color: groupNames[key]?.color || colorForKey(key), skipped: true, tabs: items, tabIds: items.map((t) => t.id) });
          continue;
        }
        if (home) {
          home.tabs = [...home.tabs, ...items];
          home.joinCount += items.length;
          home.joinKeys = [...(home.joinKeys || []), key];
          continue;
        }
        winGroups.push({
          windowId,
          groupId: null,
          key,
          title,
          sortCluster: clusterOf(items, key),
          color: groupNames[key]?.color || colorForKey(key),
          collapsed: opts.collapseGroups !== false,
          tabs: items,
          firstIndex: Math.min(...items.map((t) => unpinned.indexOf(t))),
          joinCount: 0,
        });
      }

      for (const g of winGroups) {
        if (sortWithinGroup !== "keep") {
          const withinBy = groupBy === "domain-keyword" && sortWithinGroup === "url" ? "domain" : sortWithinGroup;
          g.tabs.sort(makeTabComparator(g.tabs, { sortBy: withinBy, direction: "asc" }));
        }
        g.tabIds = g.tabs.map((t) => t.id);
      }

      const keepClusterAdjacent = sortGroupsBy === "keyword" || (groupBy === "domain-keyword" && !mergeKeywordGroups);
      const byName = (a, b) => (a.title || a.key).localeCompare(b.title || b.key);
      const bySize = (a, b) => b.tabs.length - a.tabs.length || byName(a, b);
      if (sortGroupsBy === "current") {
        winGroups.sort((a, b) => a.firstIndex - b.firstIndex);
      } else if (keepClusterAdjacent) {
        const totals = new Map();
        for (const g of winGroups) {
          const ck = g.sortCluster.toLowerCase();
          totals.set(ck, (totals.get(ck) || 0) + g.tabs.length);
        }
        winGroups.sort((a, b) => {
          const ca = a.sortCluster.toLowerCase();
          const cb = b.sortCluster.toLowerCase();
          if (sortGroupsBy === "count") return totals.get(cb) - totals.get(ca) || ca.localeCompare(cb) || bySize(a, b);
          return ca.localeCompare(cb) || byName(a, b);
        });
      } else {
        winGroups.sort(sortGroupsBy === "name" ? byName : bySize);
      }

      if (sortWithinGroup !== "keep") {
        const singleSortBy = groupBy === "domain-keyword" || sortGroupsBy === "keyword" ? "domain-keyword" : "domain";
        singletons.sort(makeTabComparator(singletons, { ...opts, sortBy: singleSortBy, direction: "asc" }));
      } else {
        singletons.sort(byIndex);
      }
      for (const t of [...keptLoose, ...singletons]) if (isGrouped(t)) ungroupTabIds.push(t.id);

      const blocks = winGroups.map((g) =>
        g.groupId != null ? { groupId: g.groupId, tabs: g.tabs } : { groupId: null, title: g.title, color: g.color, collapsed: g.collapsed, tabs: g.tabs },
      );
      const loose = { tabs: singletons };
      windowPlans.push(windowPlan(windowId, pinned.length, [{ tabs: keptLoose }, ...(opts.singletonPlacement === "start" ? [loose, ...blocks] : [...blocks, loose])], unpinned));
      singletonCount += singletons.length;
      allGroups.push(...winGroups);
    }

    // For the preview: the groups that change. Existing ones only when tabs join.
    const groups = allGroups.filter((g) => g.groupId == null || g.joinCount > 0);
    const created = groups.filter((g) => g.groupId == null);
    return {
      groups,
      skippedGroups,
      ungroupTabIds,
      windowPlans,
      summary: {
        groupCount: created.length,
        groupedTabCount: created.reduce((s, g) => s + g.tabs.length, 0),
        joinedCount: groups.reduce((s, g) => s + g.joinCount, 0),
        keptGroupCount: allGroups.length - created.length,
        singletonCount,
        ungroupCount: ungroupTabIds.length,
        movedCount: windowPlans.reduce((s, w) => s + w.moves.length, 0),
      },
    };
  }

  /**
   * "Auto-group new tabs": where a loose tab that just opened a page belongs.
   * Returns { groupId, tabIds } to join a group, { groupId: null, title, color,
   * tabIds } to start one with its loose siblings, or null.
   */
  function planAutoGroup(tab, tabs, opts = {}) {
    if (!tab || tab.pinned || isGrouped(tab) || !/^https?:/i.test(tab.url || "")) return null;
    const own = (tabs || []).filter((t) => t.windowId === tab.windowId);
    const plan = planGroups(own, { ...opts, preserveExistingGroups: true, consolidateToWindowId: null, skipGroupKeys: [] });
    const g = plan.groups.find((x) => x.tabIds.includes(tab.id));
    if (!g) return null;
    if (g.groupId != null) return { groupId: g.groupId, tabIds: [tab.id] };
    return { groupId: null, title: g.title, color: g.color, tabIds: g.tabs.slice().sort((a, b) => a.index - b.index).map((t) => t.id) };
  }

  /** The Tab Manager's stored grouping options as planner options (Tab Manager page and background). */
  function groupingOptions(o = {}) {
    return {
      groupBy: o.groupBy || "domain",
      minGroupSize: Math.max(1, Number(o.minGroupSize) || 2),
      sortGroupsBy: o.sortGroupsBy,
      sortWithinGroup: o.sortWithin,
      collapseGroups: o.collapseGroups !== false,
      preserveExistingGroups: o.keepGroups !== false,
      groupKeywords: o.groupKeywords || "",
      keywordScope: o.keywordScope,
      singletonPlacement: o.singletonPlacement,
      autoClusterSimilar: o.autoClusterSimilar !== false,
      mergeKeywordGroups: o.mergeKeywordGroups !== false,
      groupExcludeDomains: o.groupExcludeDomains || "",
      groupNames: o.groupNames || {},
    };
  }

  /** Plan ungrouping all grouped tabs in scope. */
  function planUngroupAll(tabs) {
    const ungroupTabIds = (tabs || [])
      .filter((t) => t.groupId != null && t.groupId >= 0)
      .map((t) => t.id);
    return {
      ungroupTabIds,
      summary: { ungroupCount: ungroupTabIds.length },
    };
  }

  /**
   * Plan closing tabs by age (stale multi-day tabs), domain filter, or query.
   */
  function planCloseStale(tabs, opts = {}) {
    const now = opts.now ?? Date.now();
    const olderThanDays = Number(opts.olderThanDays) || 0;
    const cutoff = olderThanDays > 0 ? now - olderThanDays * 86400 * 1000 : null;
    const domainFilter = parseDomainList(opts.onlyDomains);
    const query = String(opts.query || "").trim().toLowerCase();
    const onlyDiscarded = !!opts.onlyDiscarded;

    const toClose = [];
    const protectedSkipped = [];

    for (const tab of tabs || []) {
      const url = tab.url || tab.pendingUrl || "";
      if (opts.selfTabId != null && tab.id === opts.selfTabId) continue;

      let matched = true;
      const reasons = [];

      if (cutoff != null) {
        if (!tab.lastAccessed || tab.lastAccessed > cutoff) matched = false;
        else {
          const days = Math.floor((now - tab.lastAccessed) / (86400 * 1000));
          reasons.push(`Inactive ${days}d`);
        }
      }
      if (matched && domainFilter.length) {
        if (!domainMatchesList(url, domainFilter)) matched = false;
        else reasons.push(`Matches domain`);
      }
      if (matched && query) {
        const hay = `${tab.title || ""} ${url}`.toLowerCase();
        if (!hay.includes(query)) matched = false;
        else reasons.push(`Matches "${query}"`);
      }
      if (matched && onlyDiscarded) {
        if (!tab.discarded) matched = false;
        else reasons.push("Sleeping");
      }

      if (!matched || reasons.length === 0) continue;

      const whyProtected = protectionReason(tab, opts);
      if (whyProtected) {
        protectedSkipped.push({ tab, reason: whyProtected });
        continue;
      }
      toClose.push({
        tab,
        tabId: tab.id,
        reason: reasons.join(" · "),
      });
    }

    return {
      toClose,
      protectedSkipped,
      summary: {
        closeCount: toClose.length,
        protectedCount: protectedSkipped.length,
      },
    };
  }

  /** Plan unloading (discarding) inactive tabs to reclaim RAM. */
  function planDiscard(tabs, opts = {}) {
    const now = opts.now ?? Date.now();
    const olderThanHours = Number(opts.olderThanHours) || 0;
    const cutoff = olderThanHours > 0 ? now - olderThanHours * 3600 * 1000 : null;
    const toDiscard = [];

    for (const tab of tabs || []) {
      if (tab.active || tab.discarded) continue;
      if (opts.selfTabId != null && tab.id === opts.selfTabId) continue;
      if (opts.protectPinned !== false && tab.pinned) continue;
      if (opts.protectAudible !== false && tab.audible) continue;
      if (isInternalUrl(tab.url || tab.pendingUrl)) continue;
      if (cutoff != null && tab.lastAccessed && tab.lastAccessed > cutoff) continue;
      toDiscard.push({
        tab,
        tabId: tab.id,
        reason: olderThanHours > 0 ? `Inactive > ${olderThanHours}h` : "Loaded background tab",
      });
    }

    return {
      toDiscard,
      summary: { discardCount: toDiscard.length },
    };
  }

  /**
   * Build a unified, dry-runnable execution plan from one or more steps:
   *   actions: { dedupe, closeStale, sort, group, ungroupAll, discard }
   * Each subsequent step runs on the simulated surviving tabs so the preview
   * reflects the exact end result before touching the browser.
   */
  function planPipeline(tabs, actions = {}, opts = {}) {
    const initialTabs = (tabs || []).slice();
    const closeMap = new Map(); // tabId -> closeEntry
    const warnings = [];
    let dedupeResult = null;
    let staleResult = null;

    const exemptCloseIds = new Set(opts.exemptCloseIds || []);
    const allStaleCandidates = [];
    if (actions.dedupe) {
      dedupeResult = findDuplicates(initialTabs, opts);
      for (const c of dedupeResult.toClose) closeMap.set(c.tabId, c);
    }

    let surviving = initialTabs.filter((t) => !closeMap.has(t.id));

    if (actions.closeStale) {
      staleResult = planCloseStale(surviving, opts);
      for (const c of staleResult.toClose) {
        const entry = { ...c, exempt: exemptCloseIds.has(c.tabId) };
        allStaleCandidates.push(entry);
        if (!entry.exempt && !closeMap.has(c.tabId)) closeMap.set(c.tabId, entry);
      }
      staleResult = {
        ...staleResult,
        toClose: allStaleCandidates,
        summary: {
          ...staleResult.summary,
          closeCount: allStaleCandidates.filter((c) => !c.exempt).length,
        },
      };
      surviving = surviving.filter((t) => !closeMap.has(t.id));
    }

    let sortResult = null;
    let groupResult = null;
    let ungroupResult = null;

    if (actions.ungroupAll) {
      ungroupResult = planUngroupAll(surviving);
    } else if (actions.group) {
      // Grouping computes both contiguous ordering and native groups.
      groupResult = planGroups(surviving, opts);
    } else if (actions.sort) {
      sortResult = planSort(surviving, opts);
    }

    let discardResult = null;
    if (actions.discard) {
      discardResult = planDiscard(surviving, opts);
    }

    const toClose = [...closeMap.values()];
    const windowPlans = groupResult?.windowPlans || sortResult?.windowPlans || [];
    const movedCount = windowPlans.reduce((s, w) => s + w.moves.length, 0);
    const groups = groupResult?.groups || [];
    const ungroupTabIds = ungroupResult?.ungroupTabIds || groupResult?.ungroupTabIds || sortResult?.ungroupTabIds || [];
    const toDiscard = discardResult?.toDiscard || [];

    warnings.push(...closeWarnings(toClose));
    if (opts.matchMode === "domain" && actions.dedupe) {
      warnings.push(`Domain-only matching keeps at most 1 tab per domain — review the Closures list carefully.`);
    }
    if (opts.matchMode === "no-query" && actions.dedupe) {
      warnings.push(`Ignore-all-query matching merges URLs with different query parameters (e.g. search results or video IDs).`);
    }

    return {
      createdAt: Date.now(),
      initialTabCount: initialTabs.length,
      initialTabIds: initialTabs.map((t) => t.id),
      actions: { ...actions },
      options: { ...opts },
      dedupe: dedupeResult,
      stale: staleResult,
      sort: sortResult,
      group: groupResult,
      ungroup: ungroupResult,
      discard: discardResult,
      toClose,
      windowPlans,
      groups,
      ungroupTabIds,
      toDiscard,
      warnings,
      summary: {
        closeCount: toClose.length,
        movedCount,
        groupCount: groupResult?.summary.groupCount || 0,
        groupedTabCount: groupResult?.summary.groupedTabCount || 0,
        joinedCount: groupResult?.summary.joinedCount || 0,
        ungroupCount: ungroupTabIds.length,
        discardCount: toDiscard.length,
        protectedCount: (dedupeResult?.summary.protectedCount || 0) + (staleResult?.summary.protectedCount || 0),
        hasChanges:
          toClose.length > 0 ||
          movedCount > 0 ||
          groups.length > 0 ||
          ungroupTabIds.length > 0 ||
          toDiscard.length > 0,
      },
    };
  }

  /**
   * Apply user exemptions (tabIds unchecked in the Dry Run preview) to a plan
   * without mutating the original plan.
   */
  function applyExemptions(plan, exemptCloseIds) {
    const exempt = new Set(exemptCloseIds || []);
    if (!exempt.size) return plan;
    const toClose = plan.toClose.filter((c) => !exempt.has(c.tabId));
    return {
      ...plan,
      toClose,
      summary: {
        ...plan.summary,
        closeCount: toClose.length,
        hasChanges:
          toClose.length > 0 ||
          plan.summary.movedCount > 0 ||
          plan.summary.groupCount > 0 ||
          plan.summary.joinedCount > 0 ||
          plan.summary.ungroupCount > 0 ||
          plan.summary.discardCount > 0,
      },
    };
  }

  /** Warnings for a plan that closes these entries ({ tab }). */
  function closeWarnings(toClose) {
    const out = [];
    if (toClose.length >= 50) {
      out.push(`This plan closes ${toClose.length} tabs. A snapshot will be saved automatically before applying.`);
    }
    const priv = toClose.filter((c) => c.tab?.incognito).length;
    if (priv) {
      out.push(`${priv} private ${priv === 1 ? "tab is" : "tabs are"} not saved in the backup, so closing ${priv === 1 ? "it" : "them"} can't be undone here.`);
    }
    return out;
  }

  /**
   * Build a compact, restorable session snapshot of tabs (and optional closed list).
   * Private tabs are always left out: snapshots are written to disk.
   * kind: "manual" (kept until deleted) | "auto" (the backup before an apply)
   */
  function createSnapshot(allTabs, { label = "Manual snapshot", groupsById = {}, closedTabs: allClosed = [], kind = "manual" } = {}) {
    const tabs = (allTabs || []).filter((t) => !t.incognito);
    const closedTabs = (allClosed || []).filter((t) => !t.incognito);
    const pack = (t) => ({
      url: t.url || t.pendingUrl || "",
      title: (t.title || "").slice(0, 160),
      windowId: t.windowId,
      index: t.index,
      pinned: !!t.pinned,
      group: t.groupId != null && t.groupId >= 0 && groupsById[t.groupId]
        ? { title: groupsById[t.groupId].title || "", color: groupsById[t.groupId].color || "grey" }
        : null,
    });
    return {
      id: `snap_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      at: Date.now(),
      kind,
      label,
      tabCount: tabs.length,
      closedCount: closedTabs.length,
      closedTabs: closedTabs.map(pack),
      tabs: tabs.map(pack),
    };
  }

  /** Whether a snapshot is an automatic backup (0.5.1 and older only said so in the label). */
  function isAutoSnapshot(snap) {
    return snap?.kind ? snap.kind === "auto" : String(snap?.label || "").startsWith("Before: ");
  }

  /**
   * Drop old automatic backups (newest first in `snaps`): at most `maxAuto`, and
   * fewer while the list is over `maxBytes`. The newest backup and every manual
   * snapshot always stay.
   */
  function retainSnapshots(snaps, { maxAuto = 5, maxBytes = Infinity } = {}) {
    let autos = 0;
    const kept = (snaps || []).filter((s) => !isAutoSnapshot(s) || ++autos <= maxAuto);
    const sizes = new Map(kept.map((s) => [s, JSON.stringify(s).length]));
    let total = [...sizes.values()].reduce((a, b) => a + b, 0);
    const old = kept.filter(isAutoSnapshot).slice(1);
    while (total > maxBytes && old.length) {
      const s = old.pop();
      kept.splice(kept.indexOf(s), 1);
      total -= sizes.get(s);
    }
    return kept;
  }

  /** Check an imported snapshot file and keep only the fields we know. Throws when it has no usable tabs. */
  function normalizeSnapshot(data, fallbackLabel = "file") {
    if (!Array.isArray(data?.tabs)) throw new Error("Missing tabs array in JSON");
    const clean = (list) =>
      (Array.isArray(list) ? list : [])
        .filter((t) => t && typeof t.url === "string" && t.url)
        .map((t, i) => ({
          url: t.url,
          title: String(t.title ?? "").slice(0, 160),
          windowId: Number(t.windowId) || 0,
          index: Number.isFinite(t.index) ? t.index : i,
          pinned: !!t.pinned,
          group: t.group && typeof t.group === "object"
            ? { title: String(t.group.title ?? ""), color: GROUP_COLORS.includes(t.group.color) ? t.group.color : "grey" }
            : null,
        }));
    const tabs = clean(data.tabs);
    if (!tabs.length) throw new Error("No tabs with a URL in this file");
    const closedTabs = clean(data.closedTabs);
    return {
      id: `snap_imp_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      at: Number.isFinite(data.at) ? data.at : Date.now(),
      kind: "manual",
      label: `Imported: ${String(data.label || fallbackLabel).slice(0, 200)}`,
      tabCount: tabs.length,
      closedCount: closedTabs.length,
      closedTabs,
      tabs,
    };
  }

  /** Export tabs as readable Markdown grouped by domain. */
  function exportMarkdown(tabs) {
    const byDomain = new Map();
    for (const t of tabs || []) {
      const d = domainKey(t.url || t.pendingUrl, "domain");
      let arr = byDomain.get(d);
      if (!arr) {
        arr = [];
        byDomain.set(d, arr);
      }
      arr.push(t);
    }
    const entries = [...byDomain.entries()].sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]));
    const lines = [`# Browser Tabs (${(tabs || []).length} tabs across ${entries.length} domains)`, `_Exported ${new Date().toISOString()}_`, ""];
    for (const [domain, list] of entries) {
      lines.push(`## ${domain} (${list.length})`);
      for (const t of list) {
        const title = String(t.title || t.url || "Untitled").replace(/[\[\]\r\n]/g, " ").trim();
        lines.push(`- [${title}](${t.url || t.pendingUrl || ""})`);
      }
      lines.push("");
    }
    return lines.join("\n");
  }

  /** Format relative age ("just now", "12m", "4h", "3d", "2mo") from a timestamp ms. */
  function formatAge(ms, now = Date.now()) {
    if (!ms || !Number.isFinite(ms)) return "";
    const diff = Math.max(0, now - ms);
    const min = Math.floor(diff / 60000);
    if (min < 1) return "now";
    if (min < 60) return `${min}m`;
    const hr = Math.floor(min / 60);
    if (hr < 24) return `${hr}h`;
    const days = Math.floor(hr / 24);
    if (days < 60) return `${days}d`;
    const mo = Math.floor(days / 30);
    return `${mo}mo`;
  }

  /** Domain summary stats for quick overview (popup & header). */
  function summarizeTabs(tabs, dupOpts = {}) {
    const list = tabs || [];
    const windows = new Set();
    const domainCounts = new Map();
    let pinned = 0;
    let discarded = 0;
    let audible = 0;
    let grouped = 0;

    for (const t of list) {
      if (t.windowId != null) windows.add(t.windowId);
      if (t.pinned) pinned++;
      if (t.discarded) discarded++;
      if (t.audible) audible++;
      if (t.groupId != null && t.groupId >= 0) grouped++;
      const d = domainKey(t.url || t.pendingUrl, "domain");
      domainCounts.set(d, (domainCounts.get(d) || 0) + 1);
    }

    const dups = findDuplicates(list, { matchMode: "clean", ...dupOpts });
    const exactDups = dupOpts.matchMode === "exact" ? dups : findDuplicates(list, { ...dupOpts, matchMode: "exact" });
    const topDomains = [...domainCounts.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([domain, count]) => ({ domain, count }));

    return {
      total: list.length,
      windows: windows.size,
      domains: domainCounts.size,
      pinned,
      discarded,
      audible,
      grouped,
      duplicateCount: dups.summary.closeCount,
      duplicateClusters: dups.summary.clusterCount,
      exactDuplicateCount: exactDups.summary.closeCount,
      topDomains,
    };
  }

  return {
    GROUP_COLORS,
    TRACKING_PARAMS,
    parseUrl,
    isInternalUrl,
    isNewTabUrl,
    registrableDomain,
    domainKey,
    parseParamList,
    parseDomainList,
    domainMatchesList,
    parseKeywordRules,
    resolveGroupingKeys,
    canonicalUrl,
    colorForKey,
    protectionReason,
    findDuplicates,
    planAutoCloseDuplicates,
    planSort,
    planGroups,
    planAutoGroup,
    titleCleaner,
    titleCodes,
    orderBySimilarity,
    realTabs,
    windowsShareTabs,
    groupingOptions,
    planUngroupAll,
    planCloseStale,
    planDiscard,
    planPipeline,
    applyExemptions,
    closeWarnings,
    createSnapshot,
    isAutoSnapshot,
    retainSnapshots,
    normalizeSnapshot,
    exportMarkdown,
    formatAge,
    summarizeTabs,
  };
})();
