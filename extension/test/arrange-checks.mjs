// Grouping, sorting, undo, drag and drop and auto-grouping, run inside the Tab
// Manager page by tabs-e2e.mjs (Chromium) and tabs-e2e-firefox.mjs (Zen & co).
//   run(body)          evaluates an async function body in the page (`api`, `state`, … in scope)
//   site(host, path)   a page on the test server
export async function arrangeChecks({ run, site, check, until, sleep, oneStrip = false }) {
  // Only our pages, so each check starts from a known strip.
  const reset = async (opts = {}) => {
    await run(`
      await api.storage.local.set({ tabMgrOpts: ${JSON.stringify({ autoCloseDups: false, collapseGroups: false, ...opts })} });
      state.opts = { ...DEFAULT_OPTS, sortBy: "domain", ...${JSON.stringify({ collapseGroups: false, ...opts })} };
      for (const w of await api.windows.getAll({})) if (w.id !== state.selfWindowId) await api.windows.remove(w.id);
      const rest = (await api.tabs.query({})).filter(t => t.id !== state.selfTabId).map(t => t.id);
      if (rest.length) await api.tabs.remove(rest);`);
    await sleep(300);
  };
  const setup = (first, second = []) => run(`
      const here = state.selfWindowId;
      const mk = async (url, windowId) => (await api.tabs.create({ url, windowId, active: false, index: 999 })).id; // Zen opens new tabs at the top
      const ids = [];
      for (const u of ${JSON.stringify(first)}) ids.push(await mk(u, here));
      const g = await api.tabs.group({ tabIds: [ids[1], ids[2]], createProperties: { windowId: here } });
      await api.tabGroups.update(g, { title: "Mine", color: "red" });
      const second = ${JSON.stringify(second)};
      if (second.length) {
        const w = await api.windows.create({ url: second[0], focused: false });
        for (const u of second.slice(1)) await mk(u, w.id);
      }
      return null;`);
  const loaded = (n) => until(() => run(`const t = Ops.realTabs(await api.tabs.query({})).filter(t => t.url.startsWith("http") && t.status === "complete"); return t.length === ${n};`), 15000, `${n} tabs`);
  // One line per window: tab paths in strip order with their group's name and color.
  const strip = () => run(`
      const groups = Object.fromEntries((await api.tabGroups.query({})).map(g => [g.id, g.title + "/" + g.color]));
      const by = {};
      for (const t of Ops.realTabs(await api.tabs.query({})).sort((a, b) => a.index - b.index)) {
        const u = t.url.startsWith("http") ? new URL(t.url) : null;
        (by[t.windowId === state.selfWindowId ? "here" : "other"] ??= []).push(u ? u.hostname[0] + u.pathname.slice(1) + (groups[t.groupId] ? "[" + groups[t.groupId] + "]" : "") : "*");
      }
      return Object.entries(by).sort().map(([w, l]) => w + ": " + l.join(" ")).join(" | ");`);
  const click = (id) => run(`document.getElementById("${id}").click(); return null;`);
  const settle = () => until(() => run(`return !state.executing && !document.getElementById("banner").hidden;`), 15000, "the change to finish");
  const act = async (id) => {
    await run(`hideBanner(); return null;`);
    await click(id);
    await sleep(100);
    await settle();
    return strip();
  };
  const undo = async () => {
    await run(`hideBanner(); document.querySelector("#bannerActions button").click(); return null;`);
    await sleep(100);
    await settle();
    return strip();
  };
  // Zen's windows all show the same tabs: no second window there.
  const only = (want) => (oneStrip ? want.replace(/ \| other: .*/, "") : want);
  const same = (got, wanted, what, want = only(wanted)) => check(got === want, got === want ? what : `${what}\n        got  ${got}\n        want ${want}`);

  const A = [site("d", "/1"), site("b", "/1"), site("a", "/1"), site("a", "/2"), site("d", "/2"), site("a", "/3")];
  const C = [site("c", "/2"), site("c", "/1")];
  await reset();
  await setup(A, oneStrip ? [] : C);
  await loaded(oneStrip ? 6 : 8);
  await run(`await loadTabs(); return null;`);
  const start = await strip();
  same(start, "here: * d1 b1[Mine/red] a1[Mine/red] a2 d2 a3 | other: c2 c1", "arrange: start");

  // Where the Tab Manager's own tab sorts depends on the browser's extension address.
  const sorted = await act("btnSortNow");
  same(sorted.replace(" *", ""), "here: a1[Mine/red] b1[Mine/red] a2 a3 d1 d2 | other: c1 c2", "sort keeps the group whole and sorts inside it");
  same(await undo(), start, "undo puts the order back");

  await run(`state.opts.sortUngroup = true; return null;`);
  const flat = await act("btnSortNow");
  same(flat.replace(" *", ""), "here: a1 a2 a3 b1 d1 d2 | other: c1 c2", "sort without groups");
  same(await undo(), start, "undo brings the groups back too");
  await run(`state.opts.sortUngroup = false; return null;`);

  const grouped = await act("btnGroupNow");
  check(/a1\[Mine\/red\]/.test(grouped) && /b1\[Mine\/red\]/.test(grouped) && /a2\[a\.localhost\/\w+\] a3\[a\.localhost/.test(grouped) && (oneStrip || /other: c1\[c\.localhost\/\w+\] c2\[c\.localhost/.test(grouped)), `grouping keeps "Mine" and each window's tabs: ${grouped}`);
  same(await undo(), start, "undo removes the new groups");

  await run(`state.opts.keepGroups = false; return null;`);
  const rebuilt = await act("btnGroupNow");
  check(!rebuilt.includes("Mine") && /a1\[a\.localhost.* a2\[a\.localhost.* a3\[a\.localhost/.test(rebuilt), `rebuilding replaces it: ${rebuilt}`);
  same(await undo(), start, "undo brings the replaced group back, with its name and color");

  await run(`state.opts.keepGroups = true; return null;`);
  if (!oneStrip) {
  await run(`state.opts.consolidateWin = String(state.selfWindowId); return null;`);
  const one = await act("btnGroupNow");
  check(!one.includes("other") && /c1\[c\.localhost.* c2\[c\.localhost/.test(one), `all windows into one: ${one}`);
  same(await undo(), start, "undo gives the second window back");
  await run(`state.opts.consolidateWin = ""; return null;`);
  }

  await act("btnUngroupNow");
  same(await undo(), start, "undo after ungrouping everything");

  // Names given in the preview are used and remembered; unchecked groups are skipped.
  await click("btnDryGroup");
  await run(`
      const cards = [...document.querySelectorAll(".dr-group-card")];
      const i = cards.find(c => c.querySelector("input.gr-name")?.value === "a.localhost").querySelector("input.gr-name");
      i.value = "Alpha"; i.dispatchEvent(new Event("change")); return null;`);
  await run(`
      const card = [...document.querySelectorAll(".dr-group-card")].find(c => c.querySelector("input.gr-name")?.value === "d.localhost");
      card.querySelector("input[type=checkbox]").click(); return null;`);
  const named = await act("btnDrApply");
  check(/a2\[Alpha/.test(named) && !/d1\[/.test(named), `preview: renamed and skipped groups: ${named}`);
  check(await until(() => run(`return (await api.storage.local.get("tabMgrOpts")).tabMgrOpts.groupNames?.["a.localhost"]?.title === "Alpha";`), 3000, "saved name"), "the name is remembered");
  same(await undo(), start, "undo again");

  // Real drag events on the rows of the Groups view.
  await run(`await loadTabs(); setView("groups"); return null;`);
  const drag = async (from, to, part) => {
    await run(`hideBanner();
      const rows = [...document.querySelectorAll("#listRows .vrow")];
      const find = (s) => rows.find(r => (r.querySelector(".tab-url")?.textContent.replace(/^https?:../, "") ?? r.querySelector(".group-name")?.textContent ?? "").includes(s));
      const src = find(${JSON.stringify(from)}), dst = find(${JSON.stringify(to)});
      if (!src || !dst) throw new Error("row not shown: " + (src ? ${JSON.stringify(to)} : ${JSON.stringify(from)}));
      const dataTransfer = new DataTransfer();
      const box = dst.getBoundingClientRect();
      const ev = (type, el) => el.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer, clientX: box.left + 20, clientY: box.top + box.height * ${part} }));
      ev("dragstart", src); ev("dragover", dst); ev("drop", dst); return null;`);
    await settle();
    await sleep(200);
    return strip();
  };
  const path = (u) => u.replace(/^https?:\/\//, "");
  same(await drag(path(site("d", "/2")), "Mine", 0.7), "here: * d1 b1[Mine/red] a1[Mine/red] d2[Mine/red] a2 a3 | other: c2 c1", "drag a tab onto a group");
  same(await undo(), start, "undo the drag");
  same(await drag(path(site("a", "/3")), path(site("d", "/1")), 0.2), "here: * a3 d1 b1[Mine/red] a1[Mine/red] a2 d2 | other: c2 c1", "drag a tab before another");
  same(await drag(path(site("b", "/1")), path(site("a", "/2")), 0.8), "here: * a3 d1 a1[Mine/red] a2 b1 d2 | other: c2 c1", "drag a tab out of its group");
  same(await drag("Mine", path(site("d", "/2")), 0.8), "here: * a3 d1 a2 b1 d2 a1[Mine/red] | other: c2 c1", "drag a whole group");
  if (!oneStrip) same(await drag(path(site("b", "/1")), path(site("c", "/1")), 0.8), "here: * a3 d1 a2 d2 a1[Mine/red] | other: c2 c1 b1", "drag a tab to another window");

  // Buttons on a group's header, and the selection bar's Group menu.
  await reset();
  await setup(A);
  await loaded(6);
  await run(`await loadTabs(); setView("groups"); return null;`);
  const before = await strip();
  const rowButton = async (text) => {
    await run(`hideBanner(); const row = [...document.querySelectorAll(".group-row")].find(r => r.querySelector(".group-name")?.textContent.startsWith("Mine"));
      [...row.querySelectorAll(".group-acts button")].find(b => b.textContent === ${JSON.stringify(text)}).click(); return null;`);
    await settle();
    await sleep(200);
    return strip();
  };
  same(await rowButton("Sort"), "here: * d1 a1[Mine/red] b1[Mine/red] a2 d2 a3", "sort one group");
  same(await undo(), before, "undo that");
  same(await rowButton("Ungroup"), "here: * d1 b1 a1 a2 d2 a3", "ungroup one group");
  same(await undo(), before, "undo brings the group back");
  const pick = async (paths, value) => {
    await run(`hideBanner(); state.selectedIds = new Set(state.allTabs.filter(t => ${JSON.stringify(paths)}.includes(t.url)).map(t => t.id)); updateSelectionBar();
      const sel = document.getElementById("bulkGroupTo"); sel.value = ${value}; sel.dispatchEvent(new Event("change")); return null;`);
    await settle();
    await sleep(200);
    return strip();
  };
  same(await pick([site("a", "/2"), site("d", "/2")], `Object.keys(state.groupsById)[0]`), "here: * d1 b1[Mine/red] a1[Mine/red] a2[Mine/red] d2[Mine/red] a3", "add selected tabs to a group");
  same(await undo(), before, "undo that too");
  same(await pick([site("a", "/1")], `"none"`), "here: * d1 b1[Mine/red] a1 a2 d2 a3", "take a tab out of its group");
  await undo();
  const fresh = await pick([site("a", "/2"), site("a", "/3")], `"new"`);
  check(/a2\[a\.localhost\/\w+\] a3\[a\.localhost/.test(fresh), `group selected tabs: ${fresh}`);
  await run(`const g = Object.values(state.groupsById).find(g => g.title === "a.localhost"); editGroup(g.id);
    const i = document.querySelector(".group-edit input"); i.value = "Docs"; i.dispatchEvent(new Event("input"));
    i.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); return null;`);
  await until(async () => (await strip()).includes("a2[Docs/"), 3000, "the new name");
  check(true, "rename a group in its header");

  // Similar titles: codes in order across sites, the rest after them.
  await reset({ sortBy: "similar" });
  await setup([site("d", "/XYZ-303"), site("a", "/plain"), site("b", "/XYZ-202"), site("a", "/XYZ-101"), site("b", "/other"), site("a", "/ABC-900")]);
  await loaded(6);
  await run(`state.opts.sortUngroup = true; await loadTabs(); return null;`);
  const jumbled = await strip();
  const similar = await act("btnSortNow");
  check(similar.replace(" *", "").startsWith("here: aABC-900 aXYZ-101 bXYZ-202 dXYZ-303 "), `similar titles end up side by side: ${similar}`);
  same(await undo(), jumbled, "undo that sort");

  // Auto-group new tabs.
  await reset({ autoGroup: true });
  const inGroup = (id) => run(`const t = await api.tabs.get(${id}); return t.groupId >= 0 ? (await api.tabGroups.get(t.groupId)).title : "";`);
  const open = (url) => run(`return (await api.tabs.create({ url: ${JSON.stringify(url)}, active: false })).id;`);
  const t1 = await open(site("a", "/1"));
  await loaded(1);
  await sleep(400);
  check((await inGroup(t1)) === "", "auto-group: one tab alone stays loose");
  const t2 = await open(site("a", "/2"));
  await until(async () => (await inGroup(t2)) === "a.localhost" && (await inGroup(t1)) === "a.localhost", 5000, "a new group");
  await run(`const t = await api.tabs.get(${t1}); await api.tabGroups.update(t.groupId, { title: "Renamed" }); return null;`);
  const t3 = await open(site("a", "/3"));
  await until(async () => (await inGroup(t3)) === "Renamed", 5000, "to join the renamed group");
  check(true, "auto-group: starts a group, and later tabs join it even renamed");
  await run(`await api.tabs.ungroup([${t3}]); await api.tabs.update(${t3}, { url: ${JSON.stringify(site("a", "/4"))} }); return null;`);
  await sleep(1200);
  check((await inGroup(t3)) === "", "auto-group: a tab taken out stays out on the same site");
  await reset();
}
