import { afterEach, beforeEach, describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ToolRegistry } from "../../src/tools/registry.js";
import {
  createProductivityTools, NoteStore, reminderAnnouncement, ReminderScheduler, ReminderStore, type Clock, type Reminder,
} from "../../src/tools/productivity/index.js";

const START = Date.parse("2026-12-22T16:30:00Z");
let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "ev-prod-")); });
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

/** Time only moves with advance(). Refuses waits a real timer would overflow. */
class FakeClock implements Clock {
  time = START;
  private timers = new Map<number, { at: number; callback: () => void }>();
  private nextId = 1;
  now = () => this.time;
  setTimeout = (callback: () => void, ms: number) => {
    if (ms > 2 ** 31 - 1) throw new Error("setTimeout overflow");
    this.timers.set(this.nextId, { at: this.time + ms, callback });
    return this.nextId++;
  };
  clearTimeout = (id: unknown) => void this.timers.delete(id as number);
  get waiting() { return this.timers.size; }
  async advance(ms: number) {
    const end = this.time + ms;
    for (;;) {
      const next = [...this.timers].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
      if (!next) break;
      this.timers.delete(next[0]);
      this.time = Math.max(this.time, next[1].at);
      next[1].callback();
      await flush();
    }
    this.time = end;
  }
}
const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

function scheduler(clock: FakeClock, onDue?: (r: Reminder) => void | boolean, store = new ReminderStore(dir, clock.now)) {
  const heard: string[] = [];
  const errors: unknown[] = [];
  const s = new ReminderScheduler({
    store, clock, onError: (e) => errors.push(e),
    onDue: (r) => { const answer = onDue?.(r); if (answer !== false) heard.push(`${r.ownerId}: ${r.text}`); return answer; },
  });
  return { s, store, heard, errors };
}

describe("ReminderStore", () => {
  it("keeps each user's reminders in their own file, soonest first", () => {
    const store = new ReminderStore(dir);
    store.add("alex", "segundo", new Date(START + 2 * MINUTE));
    store.add("alex", "primero", new Date(START + MINUTE));
    const sams = store.add("sam", "de Sam", new Date(START + MINUTE));
    expect(new ReminderStore(dir).list("alex").map((r) => r.text)).toEqual(["primero", "segundo"]);
    expect(fs.readFileSync(path.join(dir, "alex", "reminders.json"), "utf-8")).not.toContain("de Sam");
    expect(store.remove("alex", sams.id)).toBe(false);
    expect(store.list("sam")).toHaveLength(1);
    expect(fs.readdirSync(path.join(dir, "alex"))).toEqual(["reminders.json"]); // no temp files left
  });

  it("rejects owner ids that could leave the folder", () => {
    const store = new ReminderStore(dir);
    for (const id of ["../alex", "a/b", "", "C:\\x", "shared"]) expect(() => store.add(id, "x", new Date())).toThrow();
  });

  it("keeps a damaged file instead of overwriting it", () => {
    fs.mkdirSync(path.join(dir, "alex"));
    fs.writeFileSync(path.join(dir, "alex", "reminders.json"), '[{"id": "1", ');
    const store = new ReminderStore(dir);
    expect(store.list("alex")).toEqual([]);
    store.add("alex", "nuevo", new Date(START));
    const files = fs.readdirSync(path.join(dir, "alex"));
    expect(files.some((f) => f.startsWith("reminders.json.corrupt-"))).toBe(true);
  });
});

describe("ReminderScheduler", () => {
  it("announces on time, once, with the right owner", async () => {
    const clock = new FakeClock();
    const { s, store, heard } = scheduler(clock);
    s.start();
    await flush();
    store.add("alex", "agua", new Date(START + 10 * MINUTE));
    store.add("sam", "pan", new Date(START + 5 * MINUTE + 1500));
    await clock.advance(5 * MINUTE);
    expect(heard).toEqual([]);
    await clock.advance(1500);
    expect(heard).toEqual(["sam: pan"]);
    await clock.advance(DAY);
    expect(heard).toEqual(["sam: pan", "alex: agua"]);
    expect(store.list("alex")).toEqual([]);
  });

  it("survives a restart and delivers overdue ones once", async () => {
    const clock = new FakeClock();
    new ReminderStore(dir, clock.now).add("alex", "vencido", new Date(START + MINUTE));
    clock.time += DAY; // EV was closed
    const first = scheduler(clock);
    first.s.start();
    await flush();
    expect(first.heard).toEqual(["alex: vencido"]);
    first.s.stop();
    const second = scheduler(clock);
    second.s.start();
    await clock.advance(DAY / 24);
    expect(second.heard).toEqual([]);
  });

  it("waits longer than a timer can (2^31 ms)", async () => {
    const clock = new FakeClock();
    const { s, store, heard } = scheduler(clock);
    store.add("alex", "lejos", new Date(START + 2 ** 31 + 5 * MINUTE));
    s.start();
    await flush();
    // The PC slept for almost a month, then the last minutes pass normally
    clock.time = START + 2 ** 31;
    await clock.advance(4 * MINUTE);
    expect(heard).toEqual([]);
    await clock.advance(MINUTE);
    expect(heard).toEqual(["alex: lejos"]);
  });

  it("tries again when it could not be announced", async () => {
    const clock = new FakeClock();
    let active = "sam";
    const { s, store, heard, errors } = scheduler(clock, (r) => {
      if (active === "") throw new Error("no voice");
      return r.ownerId === active;
    });
    store.add("alex", "privado", new Date(START + MINUTE));
    s.start();
    await clock.advance(5 * MINUTE);
    active = "";
    await clock.advance(MINUTE);
    expect(heard).toEqual([]);
    expect(errors.length).toBeGreaterThan(0);
    active = "alex";
    await s.check();
    expect(heard).toEqual(["alex: privado"]);
  });

  it("does not repeat one that is still being announced or could not be saved", async () => {
    const clock = new FakeClock();
    const store = new ReminderStore(dir, clock.now);
    store.add("alex", "largo", new Date(START));
    store.markDelivered = () => { throw new Error("disk full"); };
    let release = () => {};
    let times = 0;
    const s = new ReminderScheduler({ store, clock, onDue: () => { times++; return new Promise<void>((r) => { release = r; }); } });
    s.start();
    await s.check();
    expect(times).toBe(1);
    release();
    await flush();
    await clock.advance(5 * MINUTE);
    expect(times).toBe(1);
  });

  it("stops without leaving timers, and skips deleted reminders", async () => {
    const clock = new FakeClock();
    const { s, store, heard } = scheduler(clock);
    const r = store.add("alex", "borrado", new Date(START + MINUTE));
    s.start();
    await flush();
    store.remove("alex", r.id);
    await clock.advance(2 * MINUTE);
    store.add("alex", "tarde", new Date(clock.time + MINUTE));
    s.stop();
    expect(clock.waiting).toBe(0);
    await clock.advance(DAY / 24);
    expect(heard).toEqual([]);
  });
});

describe("reminderAnnouncement", () => {
  it("says when it was for if it is late", () => {
    const r = { id: "1", ownerId: "alex", text: "llamar al dentista", dueAt: new Date(START).toISOString(), createdAt: new Date(START).toISOString() };
    expect(reminderAnnouncement(r, { now: START + 5000 })).toBe("Te recuerdo: llamar al dentista.");
    expect(reminderAnnouncement(r, { now: START + DAY, timeZone: "America/Costa_Rica" })).toMatch(/^Tenías un recordatorio del martes.*22 de diciembre.*10:30.*: llamar al dentista\.$/);
  });
});

describe("productivity tools", () => {
  function setup() {
    const tools = createProductivityTools({
      reminders: new ReminderStore(dir, () => START), notes: new NoteStore(dir, () => START), timeZone: "America/Costa_Rica", now: () => START,
    });
    const registry = new ToolRegistry();
    for (const t of Object.values(tools)) registry.register(t);
    const as = (userId: string | null) => async (name: string, input: unknown = {}) => {
      const res = await registry.execute(name, input, { userId });
      return { code: res.success ? "OK" : res.error.code, said: res.success ? tools[name]!.describe!(res.data, input) : res.error.message };
    };
    return { tools, alex: as("alex"), sam: as("sam"), nobody: as(null) };
  }

  it("creates, lists and deletes reminders for whoever asked", async () => {
    const { alex, sam } = setup();
    expect((await alex("create_reminder", { text: "llamar al dentista", when: "mañana a las 9" })).said).toBe(
      "Listo, te lo recuerdo mañana a las 9:00: llamar al dentista.",
    );
    expect((await alex("list_reminders")).said).toBe("Tienes un recordatorio: llamar al dentista, mañana a las 9:00.");
    expect((await sam("list_reminders")).said).toBe("No tienes recordatorios pendientes.");
    expect((await sam("delete_reminder", { text: "dentista" })).code).toBe("NOT_FOUND");
    expect((await alex("delete_reminder", { text: "Dentista" })).said).toBe("Borré el recordatorio: llamar al dentista.");
    expect((await alex("list_reminders")).said).toBe("No tienes recordatorios pendientes.");
  });

  it("does not create reminders without a clear future time", async () => {
    const { alex } = setup();
    for (const when of ["algún día", "2020-01-01T10:00"]) expect((await alex("create_reminder", { text: "x", when })).code).toBe("INVALID_TIME");
    expect((await alex("list_reminders")).said).toContain("No tienes");
  });

  it("asks which one when several match", async () => {
    const { alex } = setup();
    await alex("create_note", { text: "comprar pan" });
    await alex("create_note", { text: "comprar pan integral" });
    const res = await alex("delete_note", { text: "comprar" });
    expect(res.code).toBe("AMBIGUOUS");
    expect((await alex("delete_note", { text: "comprar pan" })).said).toBe("Borré la nota: comprar pan.");
    expect((await alex("delete_note", {})).code).toBe("INVALID_INPUT");
  });

  it("keeps notes private unless they are shared", async () => {
    const { alex, sam } = setup();
    await alex("create_note", { text: "clave del regalo" });
    expect((await alex("create_note", { text: "comprar leche", shared: true })).said).toBe("Listo, guardé la nota para todos.");
    expect((await sam("list_notes")).said).toBe("Hay una nota: comprar leche (compartida).");
    expect((await sam("delete_note", { text: "regalo" })).code).toBe("NOT_FOUND");
    expect((await sam("delete_note", { text: "leche" })).said).toBe("Borré la nota compartida: comprar leche.");
    expect((await alex("list_notes", { query: "REGALO" })).said).toBe("Hay una nota: clave del regalo.");
    expect((await alex("list_notes", { query: "nada" })).said).toBe('No encontré notas sobre "nada".');
  });

  it("needs a user, and never claims to have saved when the disk fails", async () => {
    const { nobody, alex } = setup();
    for (const [name, input] of [["create_note", { text: "x" }], ["list_notes", {}], ["list_reminders", {}], ["create_reminder", { text: "x", when: "en 5 minutos" }]] as const) {
      expect((await nobody(name, input)).code).toBe("NO_ACTIVE_USER");
    }
    fs.writeFileSync(path.join(dir, "alex"), "not a folder");
    expect((await alex("create_note", { text: "x" })).code).toBe("STORAGE_ERROR");
  });

  it("deleting asks first and shows what", () => {
    const { tools } = setup();
    for (const name of ["delete_note", "delete_reminder"]) {
      expect(tools[name]!.riskLevel).toBe("MEDIUM");
      expect(tools[name]!.confirmation!({ text: "pan" })).toMatch(/"pan"\. ¿L[oa] borro\?$/);
    }
  });
});
