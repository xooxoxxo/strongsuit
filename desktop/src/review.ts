/**
 * The review screen: what waits for approval, listed on the left with the full
 * text of the selected entry beside it. An entry is answered only below its own
 * text. Everything from the plan is untrusted: it is shown as plain text, never
 * formatted, with what cannot be seen spelled out.
 */

import { type JobDone, type JobProgress } from "./api";
import { type ListRow } from "./grid";
import { icon, type IconName } from "./icons";
import { plain, plainText } from "./markdown";
import { patchChildren } from "./patch";
import { el, KIND_ICONS } from "./render";
import { describeEntry, groups, type PlanEntry, type Ready, type Reason, ReviewState } from "./review-state";
import { STATE_WORDS } from "./view";

export interface ReviewDeps {
  /** Resolves once the writes under way are done, so the plan is made after them. */
  settled(): Promise<void>;
  /** `suit review <suit> --plan` as a job. */
  start(suit: string): Promise<number>;
  progress(id: number, run: (event: JobProgress) => void): void;
  done(id: number, run: (event: JobDone) => void): void;
  cancel(id: number): Promise<void>;
  /** `suit review <suit> --answer`, with `input` as the answers. */
  send(suit: string, input: string): Promise<unknown>;
  /** The suit's state in the library; `undefined` when the last read failed. */
  stateOf(suit: string): ListRow["state"] | undefined;
  opened(): void;
  closed(suit: string): void;
  /** Answers were sent: what else is on screen reads again. */
  sent(): void;
  /** Milliseconds, only ever going up. */
  now(): number;
  /** Asks before answers are thrown away. */
  confirmLeave(): Promise<boolean>;
  /** Whether there are answers that closing the app would throw away. */
  answering(any: boolean): void;
}

const OPENING = "Skills and MCP servers can run commands on your Mac. Strongsuit only starts this suit after you approve what is in it.";

const CHANGE_WORDS: Record<PlanEntry["change"], string> = { new: "New", changed: "Changed", removed: "Removed" };

function entryIcon(e: PlanEntry): IconName {
  if (e.type === "file") return KIND_ICONS[e.key.slice(0, e.key.indexOf(":")) as keyof typeof KIND_ICONS] ?? "doc";
  return e.type === "mcp" ? "MCP servers" : e.type === "permissions" ? "lock" : "Commands";
}

/** Sooner than this after an entry appears, a click was aimed at what was there before. */
const SETTLE_MS = 400;
const ANSWERS = new Set(["approve", "leave-out", "finish"]);

const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const count = (n: number): string => (n === 1 ? "1 entry still needs an answer" : `${n} entries still need an answer`);

type Attrs = Record<string, string | boolean | undefined>;

function action(name: string, words: string, attrs: Attrs = {}, ...before: Node[]): HTMLElement {
  return el("button", { type: "button", "data-key": name, "data-action": name, ...attrs }, ...before, words);
}

export class ReviewScreen {
  private state: ReviewState | undefined;
  private job: number | undefined;
  /** What was last drawn, so that focus moves only when the screen turns. */
  private drawn = "";
  /** The entry on screen, and when it was first drawn. */
  private entryShown = { key: "", at: 0 };
  private asking = false;

  constructor(
    private readonly host: HTMLElement,
    private readonly deps: ReviewDeps,
  ) {}

  get isOpen(): boolean {
    return this.state !== undefined;
  }

  open(suit: string): void {
    if (this.state !== undefined) return;
    this.state = new ReviewState(suit);
    this.drawn = "";
    this.entryShown = { key: "", at: 0 };
    this.deps.opened();
    void this.plan();
  }

  /** Back to the library. Not while the answers are on their way. */
  leave(): void {
    const state = this.state;
    if (state === undefined || !state.close()) return;
    this.cancel();
    this.state = undefined;
    patchChildren(this.host, []);
    this.deps.answering(false);
    this.deps.closed(state.target);
  }

  /**
   * The window's keydown while the screen is open. An Esc that is taken is used
   * up: left alone, it would go on to cancel the dialog opened here.
   */
  escapeKey(event: KeyboardEvent): void {
    if (event.key !== "Escape" || event.defaultPrevented || event.repeat) return;
    // Its own dialog has its own use for Esc.
    if ((event.target as Element).closest("dialog") !== null) return;
    event.preventDefault();
    this.escape();
  }

  /** Esc and "Back to library": as `leave`, but answers already given are not thrown away unasked. */
  escape(): void {
    const state = this.state;
    if (state === undefined) return;
    if (!this.hasAnswers) return this.leave();
    void this.mayClose().then((yes) => {
      if (yes && this.state === state) this.leave();
    });
  }

  /** Whether the app may close: asks when answers would be lost. */
  async mayClose(): Promise<boolean> {
    if (!this.hasAnswers) return true;
    if (this.asking) return false;
    this.asking = true;
    const yes = await this.deps.confirmLeave();
    this.asking = false;
    if (yes) this.deps.answering(false);
    return yes;
  }

  private get hasAnswers(): boolean {
    const phase = this.state?.phase;
    return phase?.name === "ready" && phase.answers.size > 0;
  }

  private cancel(): void {
    const id = this.job;
    this.job = undefined;
    if (id !== undefined) void this.deps.cancel(id).catch((e: unknown) => console.error(e));
  }

  private async plan(): Promise<void> {
    const state = this.state!;
    this.cancel();
    const token = state.begin();
    this.render();
    const wanted = (): boolean => this.state === state && state.wants(token);
    try {
      await this.deps.settled();
      if (!wanted()) return;
      const id = await this.deps.start(state.suit);
      if (!wanted()) {
        // Left while it started: nothing will wait for it.
        this.deps.done(id, () => {});
        void this.deps.cancel(id).catch((e: unknown) => console.error(e));
        return;
      }
      this.job = id;
      this.deps.progress(id, ({ read, total }) => {
        if (!wanted()) return;
        state.progress(token, read, total);
        this.render();
      });
      this.deps.done(id, (event) => {
        if (!wanted()) return;
        this.job = undefined;
        if (event.error !== undefined) state.failed(token, event.error);
        else if (state.planned(token, event.value) === "plan") return void this.plan();
        this.render();
      });
    } catch (e) {
      if (!wanted()) return;
      state.failed(token, messageOf(e));
      this.render();
    }
  }

  private finish(): void {
    const state = this.state!;
    const out = state.finish();
    if (out === undefined) return;
    this.render();
    const over = (next: "shown" | "plan" | "ignored"): void => {
      this.deps.sent();
      if (next === "plan") void this.plan();
      else this.render();
    };
    this.deps.send(out.suit, out.input).then(
      (value) => over(state.answered(value)),
      (e: unknown) => {
        state.sendFailed(messageOf(e));
        over("shown");
      },
    );
  }

  /** Clicks and keys of the screen. Esc is the window's: it calls `escape`. */
  on(event: Event): void {
    const state = this.state;
    // A held Enter or Space must not press what appears under the focus.
    const key = event as KeyboardEvent;
    if (event.type === "keydown" && key.repeat && (key.key === "Enter" || key.key === " ")) return event.preventDefault();
    const node = (event.target as Element).closest<HTMLElement>("[data-action]");
    if (state === undefined || node === null) return;
    const { action: what, name = "" } = node.dataset;
    if (event.type === "keydown") return this.arrow(event as KeyboardEvent, what, name);
    if (event.type !== "click") return;
    // WebKit does not focus a button on click.
    node.focus({ preventScroll: true });
    if (state.busy) return;
    // Nor may the second click of a double click, or one that was on its way.
    if (ANSWERS.has(what!) && ((event as MouseEvent).detail > 1 || this.deps.now() - this.entryShown.at < SETTLE_MS)) return;
    if (what === "leave") return this.escape();
    if (what === "finish") return this.finish();
    if (what === "retry") return void this.plan();
    if (what === "next") {
      if (state.next()) void this.plan();
      return;
    }
    if (what === "entry") state.select(name);
    else if (what === "approve") state.answer(name, true);
    else if (what === "leave-out") state.answer(name, false);
    this.render();
  }

  private arrow(event: KeyboardEvent, what: string | undefined, name: string): void {
    const state = this.state!;
    const step = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
    const at = state.ready;
    if (what !== "entry" || step === 0 || at === undefined || state.busy || event.metaKey || event.ctrlKey || event.altKey) return;
    event.preventDefault();
    const keys = groups(at.plan).flatMap((g) => g.entries.map((e) => e.key));
    const next = keys[keys.indexOf(name) + step];
    if (next === undefined) return;
    state.select(next);
    this.render();
    const row = [...this.host.querySelectorAll<HTMLElement>("[data-action]")].find((n) => n.dataset.action === "entry" && n.dataset.name === next);
    row?.focus();
    row?.scrollIntoView?.({ block: "nearest" });
  }

  render(): void {
    const state = this.state;
    if (state === undefined) return;
    this.deps.answering(this.hasAnswers);
    const { phase, suit, target, notice } = state;
    const turn = `${suit} ${phase.name === "sending" ? "ready" : phase.name} ${state.ready?.plan.fingerprint ?? ""}`;
    const turned = turn !== this.drawn;
    this.drawn = turn;
    const entry = state.ready === undefined ? "" : `${state.ready.plan.fingerprint} ${state.ready.selected ?? ""}`;
    if (entry !== this.entryShown.key) this.entryShown = { key: entry, at: this.deps.now() };

    const bar = el(
      "div",
      { class: "review-bar", "data-key": "bar" },
      action("leave", "Back to library", { class: "back", disabled: state.busy }, icon("back", 17)),
    );
    const title = el(
      "div",
      { class: "review-title", "data-key": "title" },
      el("h1", {}, `Review ${plain(suit)}`),
      el("p", { "data-key": "opening" }, OPENING),
      ...(suit === target ? [] : [el("p", { class: "review-note", "data-key": "parent" }, `${plain(target)} extends ${plain(suit)}, which is reviewed first.`)]),
      ...(notice === undefined ? [] : [el("p", { class: "review-note", "data-key": "notice", role: "status" }, plainText(notice))]),
    );
    patchChildren(this.host, [bar, title, ...this.body(state)]);

    // A node that went took the focus with it; a new screen starts at its mark.
    if (turned || !this.host.contains(document.activeElement)) {
      this.host.querySelectorAll<HTMLElement>("[data-focus]")[0]?.focus({ preventScroll: true });
    }
  }

  private body(state: ReviewState): HTMLElement[] {
    const { phase, suit, target } = state;
    const name = plain(suit);
    const page = (...children: HTMLElement[]) => el("div", { class: "review-page", "data-key": `page ${phase.name}` }, el("div", { class: "review-result" }, ...children));
    const leave = (focus = true) => action("leave", "Back to library", { class: "btn", "data-focus": focus });
    const acts = (...buttons: HTMLElement[]) => el("div", { class: "review-acts", "data-key": "acts" }, ...buttons);
    const unreviewed = suit === target ? [] : [el("p", { "data-key": "target" }, `${plain(target)} was not reviewed.`)];

    switch (phase.name) {
      case "planning": {
        const { progress } = phase;
        return [
          page(
            el("h2", { role: "status" }, `Reading ${name}…`),
            el("p", { "data-key": "why" }, "This can take a few minutes if packages have to be downloaded."),
            el("progress", { "data-key": "bar", "aria-label": `Reading ${name}`, ...(progress === undefined ? {} : { value: String(progress.read), max: String(progress.total) }) }),
            ...(progress === undefined ? [] : [el("p", { class: "dim", "data-key": "count" }, `${progress.read} of ${progress.total}`)]),
            acts(action("leave", "Cancel", { class: "btn", "data-focus": true })),
          ),
        ];
      }
      case "ready":
      case "sending":
        return this.entries(state, phase);
      case "done": {
        const now = this.deps.stateOf(suit);
        // Neither is claimed when the state could not be read.
        const title =
          now === "current" ? `${name} is ready.` : now === undefined ? `Your answers for ${name} were saved.` : `${name} is still blocked: ${STATE_WORDS[now]}.`;
        const named = (title: string, entries: PlanEntry[]) =>
          entries.length === 0
            ? []
            : [el("h3", { "data-key": title }, title), el("ul", { "data-key": `${title} list` }, ...entries.map((e) => this.named(e)))];
        const next = state.upcoming;
        return [
          page(
            el("h2", { role: "status" }, title),
            ...(now === undefined ? [el("p", { "data-key": "unread" }, "Strongsuit could not read whether it is ready now.")] : []),
            ...named("Approved", phase.approved),
            ...named("Approved automatically", phase.automatic),
            ...this.reasons("Left out", phase.leftOut),
            ...this.warnings(phase.warnings),
            acts(
              ...(next === undefined
                ? [leave()]
                : [action("next", `Continue to review ${plain(next)}`, { class: "btn primary", "data-focus": true }), leave(false)]),
            ),
          ),
        ];
      }
      case "refused":
        return [
          page(
            el("h2", { role: "status" }, `${name} is still blocked.`),
            el("p", { "data-key": "same" }, "Nothing was approved. The suit stays as it was."),
            ...this.reasons("Why", phase.reasons),
            ...unreviewed,
            acts(leave()),
          ),
        ];
      case "declined": {
        const entry = [...phase.plan.waiting].find((e) => e.key === phase.key)!;
        const { word, name: what } = describeEntry(entry);
        return [
          page(
            el("h2", { role: "status" }, `${name} was not approved.`),
            el("p", { "data-key": "same" }, "The suit stays as it was."),
            el("p", { class: "dim", "data-key": "what" }, `You did not approve: ${word === what ? word : `${word} ${what}`}`),
            ...unreviewed,
            acts(leave()),
          ),
        ];
      }
      case "error":
        return [
          page(
            el("h2", { role: "alert" }, "The review did not finish."),
            el("pre", { class: "review-error", "data-key": "message" }, plainText(phase.message)),
            acts(action("retry", "Try again", { class: "btn" }), leave()),
          ),
        ];
    }
  }

  private named(e: PlanEntry): HTMLElement {
    const { word, name } = describeEntry(e);
    const removed = e.change === "removed" ? " (removed)" : "";
    return el("li", { "data-key": e.key }, `${word === name ? word : `${word}: ${name}`}${removed}`);
  }

  private reasons(title: string, list: Reason[]): HTMLElement[] {
    if (list.length === 0) return [];
    const items = list.map((r) =>
      el("li", { "data-key": r.key }, el("code", {}, plain(r.key)), ...(r.reason === "" ? [] : [`: ${plainText(r.reason)}`])),
    );
    return [el("h3", { "data-key": title }, title), el("ul", { "data-key": `${title} list` }, ...items)];
  }

  private warnings(list: string[]): HTMLElement[] {
    if (list.length === 0) return [];
    return [el("h3", { "data-key": "Warnings" }, "Warnings"), el("ul", { "data-key": "Warnings list" }, ...list.map((w) => el("li", {}, plainText(w))))];
  }

  private entries(state: ReviewState, at: Ready): HTMLElement[] {
    const { plan, answers, selected } = at;
    const waiting = new Set(plan.waiting.map((e) => e.key));
    const said = (e: PlanEntry): string => {
      if (!waiting.has(e.key)) return [CHANGE_WORDS[e.change], e.hasScripts ? "Contains scripts" : ""].filter((w) => w !== "").join(" · ");
      const yes = answers.get(e.key);
      const answer = state.blocked ? "" : yes === undefined ? "No answer yet" : yes ? "Approve" : "Left out";
      return [CHANGE_WORDS[e.change], answer, e.hasScripts ? "Contains scripts" : ""].filter((w) => w !== "").join(" · ");
    };
    const listed = groups(plan);
    const row = (e: PlanEntry): HTMLElement => {
      const { word, name } = describeEntry(e);
      return el(
        "button",
        {
          type: "button",
          class: "review-row",
          "data-key": e.key,
          "data-action": "entry",
          "data-name": e.key,
          "data-focus": e.key === selected,
          "aria-current": e.key === selected ? "true" : undefined,
          disabled: state.busy,
        },
        icon(entryIcon(e), 16),
        el("span", { class: "stack" }, el("span", { class: "entry-name" }, name), el("span", { class: "dim" }, word === name ? said(e) : `${word} · ${said(e)}`)),
      );
    };
    const list = el(
      "div",
      { class: "review-list", "data-key": "list" },
      ...(listed.length === 0 ? [el("p", { class: "dim", "data-key": "none" }, "There is nothing new to approve.")] : []),
      ...listed.map((g) =>
        el(
          "section",
          { "data-key": g.title },
          el("h3", {}, g.title, el("span", { class: "n" }, String(g.entries.length))),
          ...g.entries.map(row),
        ),
      ),
    );
    const entry = [...plan.waiting, ...plan.automatic].find((e) => e.key === selected);

    const messages = [
      ...this.reasons("This suit can't be approved yet", plan.blockers),
      ...this.reasons("Left out whatever you answer", plan.leftOut),
      ...this.warnings(plan.warnings),
    ];
    const left = state.remaining();
    const foot = state.blocked
      ? []
      : [
          el(
            "div",
            { class: "review-foot", "data-key": "foot" },
            el("span", { role: "status" }, state.busy ? "Sending your answers…" : left === 0 ? "" : count(left)),
            el("span", { class: "fill" }),
            action("finish", "Finish review", { class: "btn primary", disabled: !state.canFinish() }),
          ),
        ];
    return [
      ...(messages.length === 0 ? [] : [el("div", { class: "review-messages", "data-key": "messages" }, ...messages)]),
      el(
        "div",
        { class: "review-columns", "data-key": "columns" },
        list,
        // A node of its own per entry, so it starts at the top and no button is carried over.
        el(
          "div",
          { class: "review-entry", "data-key": `${plan.fingerprint} ${selected ?? ""}`, tabindex: "0" },
          ...(entry === undefined ? [] : this.entry(state, at, entry)),
        ),
      ),
      ...foot,
    ];
  }

  private entry(state: ReviewState, at: Ready, e: PlanEntry): HTMLElement[] {
    const { word, name } = describeEntry(e);
    const waiting = at.plan.waiting.includes(e);
    const notes = [
      ...(waiting ? [] : ["Approved automatically when you finish the review."]),
      ...(e.hasScripts ? ["Contains scripts, which can run on your Mac."] : []),
      ...(e.refusedBefore ? ["You said no to this before."] : []),
      ...(e.leftOutBefore ? ["You approved this before, but it is not in the suit now. Approving it puts it back."] : []),
    ];
    const text = (label: string | undefined, value: string): HTMLElement[] => [
      ...(label === undefined ? [] : [el("h3", { "data-key": label }, label)]),
      el("pre", { "data-key": `text ${label ?? ""}` }, plainText(value)),
    ];
    const texts =
      e.change === "removed"
        ? text("Approved before, now removed", e.text)
        : e.change === "new"
          ? text(undefined, e.text)
          : [
              ...(e.previousText === undefined
                ? [el("p", { class: "review-note", "data-key": "unknown" }, "What was approved before is not known.")]
                : text("Before", e.previousText)),
              ...text("Now", e.text),
            ];
    const nodes = [
      el("div", { class: "kicker", "data-key": "kind" }, icon(entryIcon(e), 18), word, el("span", { class: "fill" }), el("span", { class: "dim" }, CHANGE_WORDS[e.change])),
      el("h2", {}, name),
      el("p", { class: "lead", "data-key": "reason" }, plainText(e.reason)),
      ...notes.map((n) => el("p", { class: "review-note", "data-key": n }, n)),
      ...(waiting && !state.blocked ? [el("p", { class: "dim", "data-key": "where" }, "Your answer goes below the text.")] : []),
      ...texts,
    ];
    if (!waiting || state.blocked) return nodes;
    const answer = at.answers.get(e.key);
    const pick = (what: string, words: string, yes: boolean) =>
      action(what, words, { class: "btn pick", "data-name": e.key, "aria-pressed": String(answer === yes), disabled: state.busy });
    nodes.push(
      el(
        "div",
        { class: "review-answer", "data-key": "answer" },
        pick("approve", "Approve", true),
        pick("leave-out", e.optional ? "Leave out" : "Don't approve", false),
        ...(e.optional ? [] : [el("span", { class: "dim" }, "The suit stays as it was")]),
      ),
    );
    return nodes;
  }
}
