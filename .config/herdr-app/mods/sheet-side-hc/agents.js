import { div, image, svg } from "gpui-kit";
import { h_flex } from "gpui-base";
import { agents, terminals, panes, focused, spaces, hc, home, run, shared, setAgentOrder, window, layoutOptions } from "herdr";

const rank = { blocked: 4, done: 3, working: 2, idle: 1 };
const urgency = status => rank[status] ?? 0;
const sections = { blocked: "Needs you", done: "Done", working: "Working", idle: "Idle" };
export const groupedBySpace = () => shared("agents.sort") === "grouped";

// Keep the same title rules as the shipped Agents list.
const clean = s => (s ?? "").replace(/^(?:\[ [!.] \] |[✋⏳]\uFE0F?(?=\s)|(?!(?:\p{Emoji}\uFE0F|[#*]\u20E3))[^\p{L}\p{N}\p{Ps}\p{Pi}\p{Emoji_Presentation}])+/u, "").trim();

function hex32() {
  let s = "";
  for (let i = 0; i < 32; i++) s += Math.floor(Math.random() * 16).toString(16);
  return s;
}

function shortDir(path, local) {
  if (!path) return "";
  const p = path.replace(/\\/g, "/");
  if (!local) return path;
  const h = home().replace(/\\/g, "/").replace(/\/$/, "");
  if (p === h) return "~";
  if (p.startsWith(h + "/")) return "~" + p.slice(h.length);
  return p;
}

function orphanStatus(t) {
  if (t.status === "working" || t.status === "blocked" || t.status === "done" || t.status === "idle") return t.status;
  if (t.status === "error") return "blocked";
  return "idle";
}

function normDir(path) {
  if (!path) return "";
  let p = String(path).replace(/\\/g, "/");
  if (p.length > 1) p = p.replace(/\/+$/, "");
  return p;
}

// Live core terminals that Herdr does not show: no pane, no herdr.space/tab
// labels, and no ancestor Herdr already shows (sub-agents follow their parent).
export function orphanAgents() {
  const all = terminals();
  const byAddr = new Map(all.map(t => [t.address, t]));
  const inPane = new Set(panes().map(p => p.terminal).filter(Boolean));
  const shownAncestor = t => {
    const seen = new Set();
    let parent = t.parent ? byAddr.get(t.parent) : null;
    while (parent && !seen.has(parent.address)) {
      seen.add(parent.address);
      if (inPane.has(parent.address) || parent.labels?.["herdr.space"] || parent.labels?.["herdr.tab"]) return true;
      parent = parent.parent ? byAddr.get(parent.parent) : null;
    }
    return false;
  };
  return all
    .filter(t =>
      t.state === "live" &&
      !inPane.has(t.address) &&
      !t.labels?.["herdr.space"] &&
      !t.labels?.["herdr.tab"] &&
      !shownAncestor(t))
    .map(t => {
      const machine = t.address.includes("/") ? t.address.split("/")[0] : null;
      const liveCwd = t.foreground?.cwd || t.cwd || null;
      const where = shortDir(liveCwd, !machine) || "~";
      return {
        address: t.address,
        pane: null,
        space: `hc:${machine ? `${machine}:` : ""}${where}`,
        space_name: where,
        tab: undefined,
        tab_index: 0,
        tab_name: "",
        status: orphanStatus(t),
        since: null,
        app: t.report?.app ?? null,
        program: t.program ?? null,
        title: `hc · ${t.address}`,
        pane_name: null,
        seq: 0,
        pinned: Boolean(t.labels?.["herdr.pinned"]),
        focused: false,
        orphan: true,
        cwd: liveCwd,
        name: t.name ?? null,
      };
    });
}

function labelsFor(list) {
  const leads = new Map();
  for (const pane of panes()) {
    if (!pane.terminal) continue;
    const lead = leads.get(pane.tab);
    if (!lead || (!lead.program?.agent && (pane.program?.agent || (!lead.focused && pane.focused)))) leads.set(pane.tab, pane);
  }
  const tabs = new Map(spaces().flatMap(s => s.tabs).map(tab => [tab.id, tab]));
  const counts = new Map();
  for (const a of list) counts.set(a.tab, (counts.get(a.tab) ?? 0) + 1);
  const labels = new Map();
  const seen = new Map();
  for (const a of list) {
    const tab = tabs.get(a.tab);
    const many = counts.get(a.tab) > 1;
    const lead = many ? a : leads.get(a.tab);
    const program = lead?.program?.name;
    const live = clean(lead?.title);
    const path = /^[~/]|^[A-Za-z]:\\/.test((lead?.title ?? "").replace(/^[^\p{L}\p{N}~/]+/u, ""));
    const telling = live && live !== (lead?.terminal ?? lead?.address) && live !== program && !path && !live.includes("@") && live.toLowerCase() !== lead?.program?.key;
    const label = tab ? ((tab.name === program || !tab.named || many) && telling ? live : tab.name) : a.title || a.program?.name || "";
    const detail = /^\d+$/.test(label) ? null : label;
    const key = JSON.stringify([a.space_name, detail]);
    seen.set(key, (seen.get(key) ?? 0) + 1);
    labels.set(a.address, { label, detail, key });
  }
  for (const entry of labels.values()) {
    if (entry.detail === null && seen.get(entry.key) > 1) entry.detail = entry.label;
  }
  return labels;
}

function age(ms) {
  const minutes = Math.floor(ms / 60000);
  if (minutes < 1) return "<1m";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours}h` : `${Math.floor(hours / 24)}d`;
}

function appIcon(program, size, t) {
  if (!program?.icon) return null;
  return program.tint
    ? svg(program.icon).size(size).flex_none().text_color(t.foreground)
    : image(program.icon).size(size).flex_none();
}

function mark(t, status, compact = false) {
  if (status === "blocked") return h_flex().h(18).px(compact ? 4 : 6).flex_none().items_center().justify_center().rounded(5)
    .bg(t.blocked + "26").text_color(t.blocked).text_size(10.5).font_semibold().child(compact ? "!" : "Needs you");
  const slot = h_flex().w(14).flex_none().items_center().justify_center();
  if (status === "working") return slot.child(svg("mods/workspace-chrome/spinner.svg").size(12).text_color(t.working).spin(900));
  const dot = div().size(7).rounded_full();
  if (status === "idle") return slot.child(dot.border(1.5).border_color(t.idle ?? t.dim));
  return status === "done" ? slot.child(dot.bg(t.done)) : slot;
}

// Agent address -> helpers folded (true) or shown (false), as the person last chose. Read fresh
// each time: several copies of this mod share the store, and none may write over another's click.
function helperChoices() {
  try {
    const value = JSON.parse(localStorage.getItem("helpers.folded") ?? "{}");
    return value && typeof value === "object" && !Array.isArray(value) ? value : {};
  } catch { return {}; }
}
const saveHelperChoices = choices => localStorage.setItem("helpers.folded", JSON.stringify(choices));

export class AgentList {
  constructor(cx, persist) {
    this.persist = persist;
    this.idleOpen = localStorage.getItem("idle.open") === "true";
    this.folded = new Set();
    this.pendingPins = new Map();
    this.writingPins = new Set();
    this.restoringPins = new Set();
    this.orphanPick = null; // orphan address whose space picker is open
    this.orphanBusy = new Set(); // orphan addresses being adopted
    this.orphanErrors = {}; // orphan address -> error text
    this.orphansOpen = localStorage.getItem("orphans.open") !== "false";
    try { this.changed = JSON.parse(localStorage.getItem("agents.changed") ?? "{}"); }
    catch { this.changed = {}; }
    if (!this.changed || typeof this.changed !== "object" || Array.isArray(this.changed)) this.changed = {};

    if (persist) cx.timer.every(30000, cx => { if (window()?.visible && (agents().length || orphanAgents().length)) cx.notify(); });
  }

  restorePins(all) {
    const stored = localStorage.getItem("agents.pendingPins");
    if (!stored) return;
    let pins;
    try { pins = JSON.parse(stored); } catch { return; }
    if (!Array.isArray(pins) || !pins.length) return;

    const live = new Map(all.filter(terminal => terminal.state === "live").map(terminal => [terminal.address, terminal]));
    // The core's label is the confirmation, even if the write was sent earlier.
    const pending = pins.filter(address => {
      if (typeof address !== "string" || !address) return false;
      const terminal = live.get(address);
      if (!terminal || terminal.labels?.["herdr.pinned"]) {
        this.restoringPins.delete(address);
        return !terminal;
      }
      if (!this.restoringPins.has(address)) {
        this.restoringPins.add(address);
        run("terminal.pin", { terminal: address, pinned: true });
      }
      return true;
    });
    if (pending.length !== pins.length) localStorage.setItem("agents.pendingPins", JSON.stringify(pending));
  }

  togglePin(agent, cx) {
    const request = this.pendingPins.get(agent.address);
    this.writePin(agent.address, !(request?.visible ? request.pinned : agent.pinned), cx);
  }

  writePin(address, pinned, cx) {
    const request = { pinned, accepted: false, visible: true };
    this.pendingPins.set(address, request);
    this.hovered = null;
    cx.notify();
    // The feedback can expire while an older request still holds up this one.
    cx.timer.after(4000, cx => {
      if (this.pendingPins.get(address) !== request) return;
      request.visible = false;
      if (request.accepted) this.pendingPins.delete(address);
      cx.notify();
    });

    // Use the same core label as terminal.pin, with a result we can check.
    // Serialize clicks on one row so a slow pin cannot overwrite a newer unpin.
    if (this.writingPins.has(address)) return;
    this.writingPins.add(address);
    cx.spawn(async cx => {
      try {
        for (let next = this.pendingPins.get(address); next; next = this.pendingPins.get(address)) {
          let accepted = false;
          try {
            const result = await hc(["label", address, `herdr.pinned=${next.pinned ? "1" : ""}`]);
            accepted = result.code === 0;
          } catch {}
          if (this.pendingPins.get(address) !== next) continue;
          if (accepted && next.visible) next.accepted = true;
          else this.pendingPins.delete(address);
          cx.notify();
          break;
        }
      } finally {
        this.writingPins.delete(address);
      }
    });
  }

  track(list, now) {
    let dirty = false;
    for (const a of list) {
      const status = a.status === "done" ? "idle" : a.status;
      const previous = this.changed[a.address];
      if ((previous?.s ?? previous?.status) === status) continue;
      this.changed[a.address] = { s: status, at: now };
      dirty = true;
    }
    if (!dirty) return;
    const addresses = new Set(list.map(a => a.address));
    for (const [address, entry] of Object.entries(this.changed)) {
      if (!addresses.has(address) && now - entry.at > 30 * 86400000) {
        delete this.changed[address];
      }
    }
    // A fold outlives its agent only as long as the agent's age record does.
    if (this.persist) {
      const choices = helperChoices();
      const stale = Object.keys(choices).filter(a => !addresses.has(a) && !(a in this.changed));
      if (stale.length) { for (const a of stale) delete choices[a]; saveHelperChoices(choices); }
    }
    if (this.persist) localStorage.setItem("agents.changed", JSON.stringify(this.changed));
  }

  matchingSpace(agent) {
    const cwd = normDir(agent.cwd);
    if (!cwd) return null;
    const machine = agent.address.includes("/") ? agent.address.split("/")[0] : null;
    const allPanes = panes();
    for (const s of spaces()) {
      if ((s.machine ?? null) !== machine) continue;
      const tabs = new Set(s.tabs.map(tab => tab.id));
      const dirs = allPanes.filter(p => tabs.has(p.tab) && p.cwd).map(p => normDir(p.cwd)).filter(Boolean);
      const candidates = dirs.length ? dirs : [normDir(s.folder)].filter(Boolean);
      if (candidates.includes(cwd)) return s;
    }
    return null;
  }

  adoptDefault(agent, cx) {
    const match = this.matchingSpace(agent);
    this.adoptOrphan(agent, match?.id ?? null, cx);
  }

  adoptOrphan(agent, spaceId, cx) {
    const address = agent.address;
    if (this.orphanBusy.has(address)) return;
    this.orphanBusy.add(address);
    delete this.orphanErrors[address];
    this.orphanPick = null;
    cx.notify();
    const machine = address.includes("/") ? address.split("/")[0] : null;
    let sp = spaceId ?? `sp${hex32()}`;
    if (machine && sp.startsWith(`${machine}/`)) sp = sp.slice(machine.length + 1);
    const tb = `tb${hex32()}`;
    cx.spawn(async cx => {
      const r = await hc(["label", address, `herdr.space=${sp}`, `herdr.tab=${tb}`]).catch(e => ({ code: 1, stdout: "", stderr: String(e) }));
      this.orphanBusy.delete(address);
      if (r.code !== 0) {
        const lines = `${r.stderr || ""}\n${r.stdout || ""}`.trim().split("\n").filter(Boolean);
        this.orphanErrors[address] = lines[lines.length - 1] || "hc label failed";
      }
      cx.notify();
    });
  }

  orphanSpaces(agent) {
    const machine = agent.address.includes("/") ? agent.address.split("/")[0] : null;
    return spaces().filter(s => (s.machine ?? null) === machine);
  }

  orphanErrorRow(t, agent) {
    return div().id(`orphan-error-${agent.address}`).px(28).pb(2).text_size(11).text_color(t.blocked)
      .child(this.orphanErrors[agent.address]);
  }

  orphanPickRows(t, agent) {
    const machine = agent.address.includes("/") ? agent.address.split("/")[0] : null;
    const destinations = this.orphanSpaces(agent);
    const pick = (id, label, detail, onClick, glyph) =>
      h_flex().id(id).h(26).pl(28).pr(8).gap(7).rounded(7).flex_none().items_center()
        .hover(s => s.bg(t.hover)).cursor_pointer()
        .on_click((_e, cx) => { cx.stop_propagation(); onClick(cx); })
        .child(svg(`mods/workspace-chrome/${glyph}.svg`).size(11).flex_none().text_color(t.dim))
        .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.foreground).child(label))
        .when(Boolean(detail), el => el.child(div().flex_none().text_size(11).text_color(t.dim).child(detail)));
    const rows = [pick(`orphan-new-${agent.address}`, "New space", "", cx => this.adoptOrphan(agent, null, cx), "plus")];
    if (destinations.length === 0) rows.push(div().px(28).py(4).text_size(11).text_color(t.dim).child("No spaces on this machine."));
    for (const s of destinations) {
      const where = shortDir(s.folder, !machine);
      rows.push(pick(`orphan-space-${agent.address}-${s.id}`, s.name, where, cx => this.adoptOrphan(agent, s.id, cx), "folder"));
    }
    return rows;
  }

  row(t, a, { label, detail }, members, now, byPriority, folded, forced) {
    const toggle = (_e, cx) => {
      cx.stop_propagation();
      saveHelperChoices({ ...helperChoices(), [a.address]: !folded });
      cx.notify();
    };
    const duration = age(now - this.changed[a.address].at);
    const machine = a.address.includes("/") ? a.address.split("/")[0] : null;
    const pic = appIcon(a.program, 15, t);
    const full = byPriority || a.pinned || a.orphan;
    const title = full ? a.space_name || label : detail ?? (/^\d+$/.test(label) ? a.program?.name || label : label);
    const helperStatus = members.reduce((top, kid) => urgency(kid.status) > urgency(top) ? kid.status : top, null);
    const busy = this.orphanBusy.has(a.address);
    const match = a.orphan ? this.matchingSpace(a) : null;
    const tip = [a.space_name, detail, machine].filter(Boolean).join(" · ") +
      (a.orphan ? (match ? ` · click to adopt into ${match.name}` : " · click to adopt into a new space") : "");
    return h_flex().id(`agent-${a.address}`).h(30).px(8).gap(7).rounded(7).flex_none().items_center()
      .when(a.focused, el => el.bg(t.selected))
      .hover(s => s.bg(t.hover)).cursor_pointer()
      .tooltip(tip)
      .on_hover((over, cx) => {
        if (over) this.hovered = a.address;
        else if (this.hovered === a.address) this.hovered = null;
        cx.notify();
      })
      .on_click((_e, cx) => {
        if (a.orphan) this.adoptDefault(a, cx);
        else run("pane.focus", { pane: a.pane });
      })
      .when(Boolean(pic), el => el.child(div().id(`agent-icon-${a.address}`).flex_none().child(pic)
        .when(members.length > 0 && !forced, icon => icon.on_click(toggle))))
      .child(h_flex().flex_1().min_w(0).items_center().gap(5)
        .child(div().min_w(0).max_w(full && detail ? 112 : 200).truncate().text_color(a.status === "idle" && !a.focused ? t.muted : t.foreground).child(title))
        .when(full && Boolean(detail), el => el.child(div().flex_1().min_w(0).truncate().text_color(t.dim).child(`· ${detail}`))))
      .when(Boolean(machine), el => el.child(div().text_size(10).text_color(t.dim).child(machine)))
      .when(members.length > 0, el => el.child(h_flex().id(`helper-fold-${a.address}`).gap(2).flex_none().items_center()
        .text_size(11.5).text_color(folded ? t[helperStatus] ?? t.dim : t.dim)
        .when(!forced, btn => btn.h(18).px(3).rounded(4).cursor_pointer()
          .hover(s => s.bg(t.hover).text_color(t.foreground))
          .on_click(toggle).tooltip(folded ? "Show helpers" : "Hide helpers"))
        .child(svg(`mods/workspace-chrome/chevron-${folded ? "right" : "down"}.svg`).size(11))
        .when(folded, btn => btn.child(String(members.length)))))
      .when(a.orphan && (this.hovered === a.address || this.orphanPick === a.address), el => el.child(
        div().id(`orphan-pick-${a.address}`).p(2).rounded(4).flex_none()
          .text_color(this.orphanPick === a.address ? t.foreground : t.dim).cursor_pointer()
          .hover(s => s.bg(t.hover).text_color(t.foreground))
          .tooltip("Adopt into a space…")
          .on_click((_e, cx) => {
            cx.stop_propagation();
            this.orphanPick = this.orphanPick === a.address ? null : a.address;
            cx.notify();
          })
          .child(svg("mods/workspace-chrome/chevron-down.svg").size(12))))
      .when(this.hovered === a.address, el => el.child(
        div().id(`pin-${a.address}`).p(2).rounded(4).flex_none().text_color(t.dim).cursor_pointer()
          .hover(s => s.bg(t.hover).text_color(t.foreground))
          .tooltip(a.pinned ? "Unpin" : "Pin to the top")
          .on_click((_e, cx) => {
            cx.stop_propagation();
            this.togglePin(a, cx);
          })
          .child(svg(`mods/workspace-chrome/${a.pinned ? "pin-off" : "pin"}.svg`).size(13))))
      .when(busy, el => el.child(div().flex_none().text_size(11).text_color(t.dim).child("adopting…")))
      .when(!busy && this.hovered !== a.address, el => el.child(div().flex_none().text_size(11.5).text_color(t.dim).child(duration)))
      .child(mark(t, a.status, byPriority && !a.pinned));
  }

  subRow(t, parent, { terminal: k, status, lines }, shown, listed, byPriority) {
    const pic = appIcon(k.program, 14, t);
    return h_flex().id(`helper-${parent}-${k.address}`).h(26).pl(28).pr(8).rounded(7).flex_none().items_center()
      .when(k.address === shown, el => el.bg(t.selected)).hover(s => s.bg(t.hover)).cursor_pointer()
      .on_click(() => run(listed.has(k.address) ? "pane.focus" : "terminal.peek", { terminal: k.address }))
      .children(lines.map(line => div().self_start().mt(-4).w(9).h(17).mr(4).flex_none()
        .when(Boolean(line), el => el.border_l(1.5).border_color(t.input))
        .when(line === "└" || line === "├", el => el.border_b(1.5).rounded_bl(6))))
      .when(Boolean(pic), el => el.child(div().mr(8).child(pic)))
      .child(div().flex_1().min_w(0).truncate().text_color(k.address === shown ? t.foreground : t.muted).child(k.name || k.template || k.program?.name || k.address))
      .child(mark(t, status, byPriority));
  }

  rows(t, rail) {
    const all = terminals();
    if (this.persist) this.restorePins(all);
    const withPin = agent => {
      const request = this.pendingPins.get(agent.address);
      if (!request?.visible) return agent;
      if (request.accepted && agent.pinned === request.pinned) {
        this.pendingPins.delete(agent.address);
        return agent;
      }
      return { ...agent, pinned: request.pinned };
    };
    const list = agents().map(withPin);
    const orphans = orphanAgents().map(withPin);
    const listed = new Map(list.map(a => [a.address, a.status]));
    const families = new Map();
    for (const k of all) {
      if (!k.parent || k.state !== "live") continue;
      if (!families.has(k.parent)) families.set(k.parent, []);
      families.get(k.parent).push(k);
    }
    const tree = (parent, lead = []) => {
      const members = families.get(parent) ?? [];
      return members.flatMap((k, i) => {
        const last = i === members.length - 1;
        const status = listed.get(k.address) ?? (k.status === "error" ? "blocked" : k.status === "done" ? "idle" : k.status);
        return [{ terminal: k, status, lines: [...lead, last ? "└" : "├"] }, ...tree(k.address, [...lead, last ? "" : "│"])];
      });
    };
    const combined = [...list, ...orphans];
    const helpers = new Map(combined.map(a => [a.address, tree(a.address)]));
    const nested = new Set([...helpers.values()].flatMap(ks => ks.map(k => k.terminal.address)));
    const status = a => [a.status, ...(helpers.get(a.address) ?? []).map(k => k.status === "done" ? "idle" : k.status)]
      .reduce((top, next) => urgency(next) > urgency(top) ? next : top, null);
    const now = Date.now();
    this.track(combined, now);
    const byPriority = !groupedBySpace();
    const top = list.filter(a => rail || a.pinned || !nested.has(a.address)).map(a => ({ agent: a, state: status(a) }));
    if (byPriority) top.sort((a, b) => urgency(b.state) - urgency(a.state)
      || this.changed[b.agent.address].at - this.changed[a.agent.address].at
      || b.agent.seq - a.agent.seq);
    const pinned = top.filter(item => item.agent.pinned);
    const rest = top.filter(item => !item.agent.pinned);

    const ordered = [...pinned, ...rest];
    setAgentOrder(ordered.map(({ agent }) => agent.address));
    const orphanTop = orphans.filter(a => !nested.has(a.address))
      .sort((a, b) => urgency(status(b)) - urgency(status(a)) || this.changed[b.address].at - this.changed[a.address].at);
    // A fixed cell centered in the rail: the rail is wider where window buttons sit above it.
    if (rail) {
      const cell = (a, i) => h_flex().flex_none().justify_center().child(h_flex().id(`agent-${a.address}`).w(36).h(26).px(1).gap(3)
        .rounded(6).flex_none().items_center().when(a.focused, el => el.bg(t.selected)).hover(s => s.bg(t.hover))
        .tooltip(a.orphan ? `${a.space_name} · click to adopt` : `${a.space_name} · ${a.tab_name}`)
        .on_click((_e, cx) => {
          if (a.orphan) this.adoptDefault(a, cx);
          else run("pane.focus", { pane: a.pane });
        })
        .child(h_flex().flex_1().min_w(0).justify_end().child(appIcon(a.program, 15, t) ?? div().text_color(a.focused ? t.foreground : t.muted).child(String(i + 1))))
        .child(mark(t, a.status, true)));
      return [...ordered.map(({ agent: a }, i) => cell(a, i)), ...orphanTop.map((a, i) => cell(a, ordered.length + i))];
    }

    const titles = labelsFor(ordered.map(({ agent }) => agent));
    const shown = focused()?.agent;
    const groups = pinned.length ? [{ id: "pinned", label: "Pinned", members: pinned }] : [];
    for (const item of rest) {
      const { agent, state } = item;
      const section = state ?? "idle";
      const id = byPriority ? `status-${section}` : `space-${agent.space}`;
      if (groups.at(-1)?.id === id) groups.at(-1).members.push(item);
      else groups.push({ id, label: byPriority ? sections[section] : agent.space_name, members: [item], state: byPriority ? section : null });
    }
    const groupRows = groups.flatMap(({ id, label, members, state }) => {
      const idle = state === "idle";
      const open = idle ? this.idleOpen : !this.folded.has(id);
      const top = members.reduce((top, { agent }) => urgency(agent.status) > urgency(top) ? agent.status : top, null);
      const header = h_flex().id(`agent-section-${id}`).mt(4).h(26).px(8).gap(7).flex_none().items_center().text_size(11.5)
        .text_color(idle ? t.muted : t[state] ?? t.dim).child(div().font_medium().truncate().child(label))
        .when(byPriority || !open, el => el.child(div().text_color(t.dim).child(String(members.length))))
        .rounded(7).hover(s => s.bg(t.hover)).cursor_pointer()
        .on_click((_e, cx) => {
          if (idle) {
            this.idleOpen = !open;
            if (this.persist) localStorage.setItem("idle.open", String(this.idleOpen));
          } else if (open) this.folded.add(id);
          else this.folded.delete(id);
          cx.notify();
        })
        .child(div().flex_1())
        .when(!open && !byPriority && top && top !== "idle", el => el.child(mark(t, top, true)))
        .when(!open || idle, el => el.child(svg(`mods/workspace-chrome/chevron-${open ? "down" : "right"}.svg`).size(13).text_color(t.dim)));
      const choices = helperChoices();
      return [header, ...(open ? members.flatMap(({ agent: a }) => {
        const kids = helpers.get(a.address) ?? [];
        const forced = kids.some(k => k.status === "blocked");
        // Until the person chooses, the layout's option decides; a helper that needs you always shows.
        const folded = (choices[a.address] ?? layoutOptions().helpers === "folded") && !forced;
        return [
          this.row(t, a, titles.get(a.address), kids, now, byPriority, folded, forced),
          ...(folded ? [] : kids.map(k => this.subRow(t, a.address, k, shown, listed, byPriority))),
        ];
      }) : [])];
    });

    const orphanRows = [];
    if (orphanTop.length > 0) {
      const open = this.orphansOpen;
      const topOrphan = orphanTop.reduce((best, a) => {
        const st = status(a);
        return best === null || urgency(st) > urgency(best) ? st : best;
      }, null);
      const header = h_flex().id("agent-section-orphans").mt(4).h(26).px(8).gap(7).flex_none().items_center().text_size(11.5)
        .text_color(t.muted)
        .rounded(7).hover(s => s.bg(t.hover)).cursor_pointer()
        .tooltip("Live hc sessions with no herdr.space/herdr.tab label and no pane in Herdr · click to adopt")
        .on_click((_e, cx) => {
          this.orphansOpen = !open;
          if (this.persist) localStorage.setItem("orphans.open", String(this.orphansOpen));
          cx.notify();
        })
        .child(div().font_medium().truncate().child("Orphans"))
        .child(div().text_color(t.dim).child(String(orphanTop.length)))
        .child(div().flex_1())
        .when(!open && topOrphan && topOrphan !== "idle", el => el.child(mark(t, topOrphan, true)))
        .child(svg(`mods/workspace-chrome/chevron-${open ? "down" : "right"}.svg`).size(13).text_color(t.dim));
      orphanRows.push(header);
      if (open) {
        const choices = helperChoices();
        for (const a of orphanTop) {
          const kids = helpers.get(a.address) ?? [];
          const forced = kids.some(k => k.status === "blocked");
          const folded = (choices[a.address] ?? layoutOptions().helpers === "folded") && !forced;
          orphanRows.push(this.row(t, a, { label: a.title, detail: a.title }, kids, now, byPriority, folded, forced));
          if (!folded) for (const k of kids) orphanRows.push(this.subRow(t, a.address, k, shown, listed, byPriority));
          if (this.orphanErrors[a.address]) orphanRows.push(this.orphanErrorRow(t, a));
          if (this.orphanPick === a.address) orphanRows.push(...this.orphanPickRows(t, a));
        }
      }
    }
    return [...groupRows, ...orphanRows];
  }
}
