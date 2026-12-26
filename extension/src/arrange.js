// Puts tabs and native tab groups where a plan says, and can put them back.
// Used by the Tab Manager page. Plans come from tabops.js (windowPlan's blocks).
globalThis.HurtleArrange = (() => {
  const api = globalThis.browser ?? globalThis.chrome;
  const CHUNK = 50;
  const isGrouped = (t) => t.groupId != null && t.groupId >= 0;
  const stripOf = async (windowId) => (await api.tabs.query({ windowId })).sort((a, b) => a.index - b.index);
  // Zen has a hidden tab after the pinned ones that still counts, so a place in the strip isn't an index.
  const baseOf = (strip) => {
    const pinned = strip.filter((t) => t.pinned).length;
    return strip[pinned] ? strip[pinned].index - pinned : 0;
  };
  const groupsSupported = typeof api.tabs?.group === "function" && typeof api.tabGroups?.update === "function";

  /** Run fn on chunks of ids; a chunk that fails is retried one by one. Returns how many failed. */
  async function inChunks(ids, fn) {
    let failed = 0;
    for (let i = 0; i < ids.length; i += CHUNK) {
      const chunk = ids.slice(i, i + CHUNK);
      try {
        await fn(chunk, i);
      } catch {
        for (let j = 0; j < chunk.length; j++) await fn([chunk[j]], i + j).catch(() => failed++);
      }
    }
    return failed;
  }

  /** Where every tab and group is now, for undo. In Zen, whose windows share their tabs, in the given window. */
  async function capture(homeWindowId) {
    const [all, groups] = await Promise.all([api.tabs.query({}), groupsSupported ? api.tabGroups.query({}) : []]);
    const shared = globalThis.HurtleTabOps.windowsShareTabs(all);
    const tabs = shared ? all.filter((t) => t.windowId === homeWindowId && !(t.discarded && t.url === "about:blank")) : all;
    return {
      tabs: tabs.map(({ id, windowId, index, pinned, groupId }) => ({ id, windowId, index, pinned, groupId: groupId ?? -1 })),
      groups: Object.fromEntries(groups.map(({ id, title, color, collapsed }) => [id, { title, color, collapsed }])),
    };
  }

  /** Move ids so they sit in this order from index `at`; `strip` mirrors the window's tab ids. */
  async function place(ids, windowId, at, strip, base) {
    return inChunks(ids, async (chunk, i) => {
      let skip = 0;
      while (skip < chunk.length && strip[at + i + skip] === chunk[skip]) skip++;
      const rest = chunk.slice(skip);
      if (!rest.length) return;
      // Everything left of here is final, so sources are all to the right (or in another window).
      await api.tabs.move(rest, { windowId, index: base + at + i + skip });
      const moved = new Set(rest);
      const left = strip.filter((id) => !moved.has(id));
      strip.splice(0, strip.length, ...left.slice(0, at + i + skip), ...rest, ...left.slice(at + i + skip));
    });
  }

  /**
   * Arrange windows as planned: [{ windowId, blocks }]. Blocks are placed from
   * left to right, so each lands on a border and never inside another group.
   * Tabs that closed meanwhile are skipped; ones opened meanwhile end up last.
   */
  async function apply(windowPlans, { onProgress = () => {}, cancelled = () => false } = {}) {
    const out = { created: 0, errors: 0 };
    const total = windowPlans.reduce((s, w) => s + w.blocks.length, 0) || 1;
    const collapse = [];
    let done = 0;
    for (const wp of windowPlans) {
      const live = new Map((await api.tabs.query({})).map((t) => [t.id, t]));
      // By their tabs: Firefox lists an emptied group for a while.
      const groupIds = new Set([...live.values()].filter(isGrouped).map((t) => t.groupId));
      const blocks = wp.blocks
        .map((b) => ({ ...b, tabIds: b.tabIds.filter((id) => live.has(id) && !live.get(id).pinned) }))
        .filter((b) => b.tabIds.length);
      if (!blocks.length) continue;
      const isGroup = (b) => groupsSupported && b.groupId !== undefined;
      const alive = (b) => b.groupId != null && groupIds.has(b.groupId);

      if (groupsSupported) {
        // Members first: join the kept groups, then leave the wrong ones (a group whose last tab leaves is gone).
        for (const b of blocks.filter(alive)) {
          const here = [...live.values()].some((t) => t.groupId === b.groupId && t.windowId === wp.windowId);
          if (!here) await api.tabGroups.move(b.groupId, { windowId: wp.windowId, index: -1 }).catch(() => out.errors++);
          const joining = b.tabIds.filter((id) => live.get(id).groupId !== b.groupId);
          out.errors += await inChunks(joining, (ids) => api.tabs.group({ groupId: b.groupId, tabIds: ids }));
        }
        const leaving = blocks.flatMap((b) => (alive(b) ? [] : b.tabIds.filter((id) => isGrouped(live.get(id)))));
        out.errors += await inChunks(leaving, (ids) => api.tabs.ungroup(ids));
      }

      const tabs = await stripOf(wp.windowId).catch(() => []);
      if (!tabs.length) continue; // window closed
      const strip = tabs.map((t) => t.id);
      const base = baseOf(tabs);
      let at = tabs.filter((t) => t.pinned).length;
      for (const b of blocks) {
        if (cancelled()) return out;
        onProgress(done++ / total);
        let ids = b.tabIds;
        if (alive(b)) {
          // Tabs that joined the group since the plan was made stay in it, last.
          const members = (await stripOf(wp.windowId)).filter((t) => t.groupId === b.groupId).map((t) => t.id);
          ids = [...ids, ...members.filter((id) => !ids.includes(id))];
          if (strip.indexOf(ids.find((id) => strip.indexOf(id) >= 0)) !== at || !members.every((id) => strip.indexOf(id) < at + ids.length)) {
            await api.tabGroups.move(b.groupId, { windowId: wp.windowId, index: base + at }).catch(() => out.errors++);
            strip.splice(0, strip.length, ...(await stripOf(wp.windowId)).map((t) => t.id));
          }
        }
        out.errors += await place(ids, wp.windowId, at, strip, base);
        at += ids.length;
        if (groupsSupported && !alive(b)) {
          // In Firefox a tab put where a group starts joins it. Out again from the
          // front, one after the other, they keep their places.
          const joined = (await stripOf(wp.windowId)).filter((t) => ids.includes(t.id) && isGrouped(t)).map((t) => t.id);
          if (joined.length) await api.tabs.ungroup(joined).catch(() => out.errors++);
        }
        if (!isGroup(b)) continue;
        if (alive(b)) {
          // Reordering inside a group can drop its edge tabs out of it.
          const lost = (await stripOf(wp.windowId)).filter((t) => ids.includes(t.id) && t.groupId !== b.groupId).map((t) => t.id);
          if (lost.length) {
            await api.tabs.group({ groupId: b.groupId, tabIds: lost }).catch(() => out.errors++);
            strip.splice(0, strip.length, ...(await stripOf(wp.windowId)).map((t) => t.id));
          }
          if (b.collapsed !== undefined) collapse.push([b.groupId, b.collapsed]);
          continue;
        }
        try {
          // Without a windowId the browser would pull the tabs into the current window.
          const id = await api.tabs.group({ tabIds: ids, createProperties: { windowId: wp.windowId } });
          out.created++;
          await api.tabGroups.update(id, { title: b.title || "", color: b.color || "grey" });
          collapse.push([id, !!b.collapsed]);
        } catch {
          out.errors++;
        }
      }
    }
    // Last, and never the group being looked at.
    for (const [id, collapsed] of collapse) {
      const hasActive = collapsed && (await api.tabs.query({ groupId: id })).some((t) => t.active);
      await api.tabGroups.update(id, { collapsed: collapsed && !hasActive }).catch(() => {});
    }
    return out;
  }

  /** Put tabs back where capture() saw them. idMap: closed tab id → id of its reopened copy. */
  async function undo(layout, idMap = new Map()) {
    const live = new Set((await api.tabs.query({})).map((t) => t.id));
    const windows = new Set((await api.windows.getAll({})).map((w) => w.id));
    const byWindow = new Map();
    for (const t of layout.tabs) {
      const id = idMap.get(t.id) ?? t.id;
      if (t.pinned || !live.has(id)) continue;
      if (!byWindow.has(t.windowId)) byWindow.set(t.windowId, []);
      byWindow.get(t.windowId).push({ ...t, id });
    }
    const plans = [];
    for (let [windowId, tabs] of byWindow) {
      tabs.sort((a, b) => a.index - b.index);
      if (!windows.has(windowId)) windowId = (await api.windows.create({ tabId: tabs[0].id, focused: false })).id;
      const blocks = [];
      for (const t of tabs) {
        const last = blocks.at(-1);
        const g = t.groupId >= 0 ? layout.groups[t.groupId] : null;
        if (last && last.from === t.groupId) last.tabIds.push(t.id);
        else blocks.push({ from: t.groupId, ...(g ? { groupId: t.groupId, ...g } : {}), tabIds: [t.id] });
      }
      plans.push({ windowId, blocks });
    }
    return apply(plans);
  }

  /**
   * Put tabs before `beforeId` (null: at the window's end), in the group
   * `groupId` or in none (-1). beforeId undefined: at the end of that group.
   */
  async function moveTabs(ids, { windowId, beforeId, groupId = -1 }) {
    const live = new Map((await api.tabs.query({})).map((t) => [t.id, t]));
    ids = ids.filter((id) => live.has(id) && !live.get(id).pinned);
    if (!ids.length) return;
    const setGroup = async () => {
      const now = new Map((await api.tabs.query({})).map((t) => [t.id, t]));
      const wrong = ids.filter((id) => (now.get(id)?.groupId ?? -1) !== groupId);
      if (!wrong.length || !groupsSupported) return;
      if (groupId >= 0) await api.tabs.group({ groupId, tabIds: wrong });
      else await api.tabs.ungroup(wrong);
    };
    await setGroup();
    if (beforeId === undefined) return;
    const moving = new Set(ids);
    const tabs = await stripOf(windowId);
    let strip = tabs.map((t) => t.id);
    if (moving.has(beforeId)) beforeId = strip.slice(strip.indexOf(beforeId)).find((id) => !moving.has(id)) ?? null;
    let prev = null;
    for (const id of ids) {
      const from = strip.indexOf(id);
      strip = strip.filter((x) => x !== id);
      const to = prev != null ? strip.indexOf(prev) + 1 : beforeId == null ? strip.length : strip.indexOf(beforeId);
      if (from !== to) await api.tabs.move(id, { windowId, index: baseOf(tabs) + to });
      strip.splice(to, 0, id);
      prev = id;
    }
    await setGroup();
  }

  /** Put a whole group before `beforeId` (null: at the window's end). */
  async function moveGroup(groupId, { windowId, beforeId }) {
    const members = new Set((await api.tabs.query({ groupId })).map((t) => t.id));
    if (members.has(beforeId)) return;
    const tabs = await stripOf(windowId);
    const strip = tabs.map((t) => t.id).filter((id) => !members.has(id));
    await api.tabGroups.move(groupId, { windowId, index: beforeId == null ? -1 : baseOf(tabs) + strip.indexOf(beforeId) });
  }

  return { groupsSupported, capture, apply, undo, moveTabs, moveGroup };
})();
