// What the window knows about the conversation in progress. Pure: no DOM and no timers.
// Privacy rule (§12, §32): the screen belongs to one person at a time. When the profile changes everything is dropped,
// and an event that belongs to someone else is never shown.

const HOLD_MS = 8000;
const MAX_ENTRIES = 80;

export class Session {
  constructor({ now = Date.now } = {}) {
    this.now = now;
    this.seq = 0;
    /** undefined until the engine says who is active. */
    this.userId = undefined;
    this.reset();
    this.held = [];
    /** Answers that finished, were stopped or belonged to the previous person: their late pieces are not shown. */
    this.ended = new Set();
  }

  reset() {
    /** @type {Array<{ id: number, kind: "user" | "ev", text: string, at: number, status?: "sending" | "failed" | "silent" }>} */
    this.entries = [];
    this.activity = [];
    this.stream = null;
    this.lastReply = null;
  }

  /**
   * Sets who is active. When it changes, the previous conversation is forgotten and the held events of the new
   * person come back.
   */
  setUser(userId) {
    const next = userId ?? null;
    if (next === this.userId) return { changed: false, released: [] };
    const known = this.userId !== undefined;
    this.userId = next;
    // The writing in progress belongs to the previous person, even when it still arrives after the change
    this.dropStream();
    if (known) this.reset();
    const released = this.held.filter((h) => h.event.userId === next && this.now() - h.at < HOLD_MS).map((h) => h.event);
    this.held = [];
    return { changed: known, released };
  }

  /** False when the event belongs to another person. It waits a moment in case the profile change is still on its way. */
  accepts(event) {
    const owner = event.userId ?? null;
    if (owner === null || this.userId === undefined || owner === this.userId) return true;
    this.held = [...this.held.slice(-4), { event, at: this.now() }];
    return false;
  }

  add(kind, text, status) {
    const entry = { id: ++this.seq, kind, text, at: this.now(), ...(status ? { status } : {}) };
    this.entries = [...this.entries, entry].slice(-MAX_ENTRIES);
    return entry;
  }

  /** The user's sentence, once the engine confirms it. A typed one is already on screen. */
  heard(text) {
    const waiting = this.entries.find((e) => e.status && e.status !== "failed" && e.text === text);
    if (!waiting) return this.add("user", text);
    delete waiting.status;
    return waiting;
  }

  mark(id, status) {
    const entry = this.entries.find((e) => e.id === id && e.status);
    if (entry) entry.status = status;
    return entry ?? null;
  }

  /**
   * The link with the engine was lost: marks what it did not confirm. One that `closed` never got it, but a busy one
   * may still read it and go on with its answer. Returns the affected entries.
   */
  failUnconfirmed(closed = true) {
    const waiting = this.entries.filter((e) => e.status === "sending" || e.status === "silent");
    for (const entry of waiting) entry.status = closed ? "failed" : "silent";
    this.dropStream();
    if (closed) this.ended.clear(); // Another engine numbers its answers from the start
    return waiting;
  }

  /** Adds a piece of the answer in progress. Returns the text so far, or null for the answer of another person. */
  delta({ id, text }) {
    if (this.ended.has(id)) return null;
    this.stream = this.stream?.id === id ? { id, text: this.stream.text + text } : { id, text };
    return this.stream.text;
  }

  /** `id` is the answer in progress that this reply completes. A reminder has none and does not end it. */
  reply(text, id = null) {
    if (id !== null) {
      this.ended.add(id);
      if (this.stream?.id === id) this.stream = null;
    }
    this.lastReply = this.add("ev", text);
    return this.lastReply;
  }

  /** The answer in progress was cut. Returns whether there was one. */
  dropStream() {
    if (!this.stream) return false;
    this.ended.add(this.stream.id);
    this.stream = null;
    return true;
  }

  log(text, kind = "work") {
    const last = this.activity[0];
    if (last && last.text === text && this.now() - last.at < 2000) return;
    this.activity = [{ text, kind, at: this.now() }, ...this.activity].slice(0, 100);
  }
}
