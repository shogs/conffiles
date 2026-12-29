// The Admin panel (layout glass, column "admin-<side>"): this mod is its header ("admin-<side>-head")
// and its stopped placeholder ("admin-<side>-idle", props.idle), above "admin-<side>-term", a
// terminal block that shows the terminal named herdr-admin by name, so no terminal id is ever
// written to the layout. Herdr removes that block when the terminal ends; the header puts it back
// (layout.set) when the terminal is live again, and shows the placeholder meanwhile.
// It keeps one app-wide terminal named herdr-admin running the manager agent: admin/agent.json's
// "command" (default ["claude"]) in admin/, whose AGENTS.md is the agent's brief. Opening the panel
// starts it when none is live; if the agent exits it stays stopped (Start) until asked: no respawn loop.
// The header shows the agent and its status, ↻ restarts it (agent.json re-read, so a new harness
// takes effect), ⇄ moves the panel to the other side, × closes the panel (the agent keeps running).
// my-admin.focus (panel-rail.admin, or pane.go onto the header) gives the terminal the keyboard.
import { View, div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { hc, appHome, readTextFile, checking, theme, run, nextCommand, props, shared, setShared, focused, layout } from "herdr";

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

export const NAME = "herdr-admin";
const DEFAULT = ["claude"];
// Shared between the left and right copies: the live address (or null), and when a start began.
const ADDRESS = "admin.terminal", STARTING = "admin.starting", REQUEST = "admin.request";

// The terminal named herdr-admin, live or finished, or null when there is none.
async function lookup() {
  const r = await hc(["get", NAME, "--json"]).catch(() => null);
  if (!r || r.code !== 0) return null;
  try { return JSON.parse(r.stdout); } catch { return null; }
}

// admin/agent.json's command, with the reason it was ignored if it was.
async function command() {
  const text = await readTextFile(`${appHome()}/admin/agent.json`).catch(() => null);
  if (text == null) return { argv: DEFAULT, error: "admin/agent.json missing: using claude" };
  try {
    const argv = JSON.parse(text)?.command;
    if (Array.isArray(argv) && argv.length && argv.every((x) => typeof x === "string" && x)) return { argv };
    return { argv: DEFAULT, error: "agent.json: \"command\" must be a list of strings: using claude" };
  } catch (e) {
    return { argv: DEFAULT, error: `agent.json: ${e.message}: using claude` };
  }
}

export default class Admin extends View {
  init(_props, cx) {
    this.handle = cx.focus_handle();
    this.info = null;
    if (checking() || props()?.idle) return;
    cx.spawn(async (cx) => {
      for (;;) {
        const c = String(await nextCommand()).replace(/^my-admin\./, "");
        cx.notify();
        if (c === "focus") this.focusTerminal(cx);
        else if (c === "restart") this.restart(cx);
        else if (c === "start") this.start(cx);
        else if (c === "close") this.closePanel();
      }
    });
    // This copy stays loaded while its panel is hidden: opening the panel (hidden → shown)
    // starts the agent when none is live.
    cx.spawn(async (cx) => {
      for (;;) {
        await this.poll(cx);
        const shown = this.shown();
        // The placeholder's Start sets shared "admin.request" (commands may not reach this copy).
        const asked = shared(REQUEST) ?? 0, request = asked !== this.request && this.request !== undefined;
        this.request = asked;
        if (shown && (!this.wasShown || request) && !this.live()) await this.start(cx);
        this.wasShown = shown;
        if (shown) this.fixLayout();
        await new Promise((r) => cx.timer.after(1500, () => r()));
      }
    });
  }

  live() { return this.info?.state === "live"; }

  // This side's panel is on screen: its column and the side column both shown.
  shown() {
    const side = props()?.side === "left" ? "left" : "right", root = layout();
    const column = find(root, `admin-${side}`), outer = find(root, `panel-${side}`);
    return Boolean(column && !column.hidden && outer && !outer.hidden);
  }

  async poll(cx) {
    const info = await lookup();
    const before = JSON.stringify(this.info);
    this.info = info;
    const address = info?.state === "live" ? info.address : null;
    // A new terminal (started, restarted) after this copy's first look: any admin block already in
    // the layout was placed before it existed and never attached (blocks don't retry), so fixLayout
    // takes the blocks out and puts them back.
    if (this.polled && address && address !== this.seen) this.replace = true;
    this.seen = address; this.polled = true;
    if (shared(ADDRESS) !== address) setShared(ADDRESS, address);
    if (JSON.stringify(info) !== before) cx.notify();
  }

  // Both sides: while the agent is live, the terminal block is there (put back after Herdr removed
  // it, so it attaches to the new terminal) and the placeholder hidden; otherwise the block goes
  // (a finished terminal's block stays blank) and the placeholder shows. Only the shown side's
  // header runs this, so the two copies never race on layout.set.
  fixLayout() {
    const live = this.live(), root = layout(), wrong = [];
    for (const side of ["left", "right"]) {
      const column = find(root, `admin-${side}`);
      if (!column) continue;
      const term = find(column, `admin-${side}-term`), idle = find(column, `admin-${side}-idle`);
      if (live !== Boolean(term) || (live && this.replace)) wrong.push(side);
      if (idle && Boolean(idle.hidden) !== live) run(live ? "layout.hide" : "layout.show", { id: idle.id });
    }
    if (!wrong.length) return;
    // Replacing takes two passes: out now, back in on the next poll (a block that leaves and comes
    // back in one layout.set keeps its id and isn't attached again).
    const putBack = !this.replace;
    this.replace = false;
    const copy = JSON.parse(JSON.stringify(root));
    for (const side of wrong) {
      const column = find(copy, `admin-${side}`);
      column.children = column.children.filter((c) => c.id !== `admin-${side}-term`);
      if (live && putBack) column.children.push({ id: `admin-${side}-term`, type: "block", content: { terminal: NAME } });
    }
    run("layout.set", { layout: copy });
  }

  // Start the agent unless it is live or the other copy is starting it (within 15 s).
  async start(cx) {
    if (this.live() || Date.now() - (shared(STARTING) ?? 0) < 15000) return;
    setShared(STARTING, Date.now());
    this.busy = "starting"; cx.notify();
    // A finished herdr-admin keeps its name from a new one: remove it (it has already ended).
    if (this.info && this.info.state !== "live") await hc(["rm", NAME]).catch(() => null);
    const { argv, error } = await command();
    this.error = error ?? null;
    const r = await hc(["run", "--bg", "--keep", "--json", "--no-parent", "--name", NAME, "--label", "herdr.admin=1",
      "--cwd", `${appHome()}/admin`, "--", ...argv]).catch((e) => ({ code: 1, stderr: String(e) }));
    if (r.code !== 0) this.error = (r.stderr || r.stdout || "hc run failed").trim().split("\n").pop();
    setShared(STARTING, 0);
    this.busy = null;
    await this.poll(cx);
    cx.notify();
  }

  // ↻: end the agent and start it again with agent.json as it is now.
  async restart(cx) {
    this.busy = "restarting"; cx.notify();
    try {
      if (this.live()) {
        await hc(["kill", NAME]).catch(() => null);
        for (let i = 0; i < 20 && (await lookup())?.state === "live"; i++) await new Promise((r) => cx.timer.after(150, () => r()));
      }
      await this.poll(cx);
      setShared(STARTING, 0);
      await this.start(cx);
    } finally {
      // start() returns early when the old agent is still live (a slow kill) or another start runs.
      this.busy = null; cx.notify();
    }
  }

  focusTerminal(cx) {
    // The terminal block shows once the panel is shown: try again a moment later. The block names
    // the terminal (herdr-admin), and pane.focus matches blocks by what they name, not the address.
    const go = () => { if (this.info?.state === "live") run("pane.focus", { terminal: NAME }); };
    for (const ms of [0, 150, 400]) cx.timer.after(ms, go);
  }

  // Where the terminal goes while the agent isn't running.
  placeholder(t) {
    const starting = Date.now() - (shared(STARTING) ?? 0) < 15000;
    return v_flex().id("admin-idle").size_full().gap(10).items_center().justify_center().bg(t.background).text_size(13).text_color(t.dim)
      .child(div().child(starting ? "Starting the admin agent…" : "The admin agent isn't running"))
      .when(!starting, (el) => el.child(div().id("admin-idle-start").px(12).py(5).rounded(6).cursor_pointer().bg(t.selected).text_color(t.foreground)
        .hover((s) => s.bg(t.hover)).on_click(() => setShared(REQUEST, Date.now())).child("Start")));
  }

  // ×: close the panel (panel-rail decides what shows); the agent keeps running.
  closePanel() {
    const pane = focused()?.pane;
    run("panel-rail.close-admin");
    if (pane) run("pane.focus", { pane });
  }

  flip() {
    const side = props()?.side === "left" ? "right" : "left";
    setShared("panels.side", { ...shared("panels.side"), admin: side });
  }

  render() {
    const t = theme();
    if (props()?.idle) return this.placeholder(t);
    const info = this.info, live = info?.state === "live";
    // hc reports an agent's state as status.state (working, blocked, idle); a plain program has none.
    const state = live ? info.status?.state ?? null : null;
    const agent = info?.argv?.[0] ?? "";
    const status = this.busy ?? (live ? state ?? "running" : info ? "stopped" : "not started");
    const dot = live ? (state && t[state]) || t.muted : t.dim;
    const button = (id, label, tip, action) => div().id(id).flex_none().px(5).rounded(4).cursor_pointer().text_color(t.muted)
      .hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip(tip)
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => action(cx)).child(label);
    return h_flex().id("admin").size_full().px(14).gap(8).items_center().bg(t.background).text_color(t.foreground).text_size(13)
      .border_b(1).border_color(t.border).track_focus(this.handle)
      .child(div().font_semibold().child("Admin"))
      .child(div().size(6).flex_none().rounded_full().bg(dot))
      .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(this.error ? t.blocked : t.dim)
        .child(this.error ?? [agent, status].filter(Boolean).join(" · ")))
      .when(!live && !this.busy, (el) => el.child(button("admin-start", "Start", "Start the admin agent", (cx) => cx.spawn(async (cx) => this.start(cx)))))
      .child(button("admin-restart", "↻", "Restart the agent (re-reads admin/agent.json)", (cx) => cx.spawn(async (cx) => this.restart(cx))))
      .child(button("admin-side", "⇄", "Open on the other side", () => this.flip()))
      .child(button("admin-close", "×", "Close the panel (the agent keeps running)", () => this.closePanel()));
  }
}
