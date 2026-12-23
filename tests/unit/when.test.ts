import { describe, it, expect } from "vitest";
import { describeWhen, extractWhen, parseReminderRequest, relativeTime, withoutRepetition } from "../../src/tools/productivity/when.js";

// Tuesday 22 December 2026, 10:30 in Costa Rica (UTC-6, no daylight saving)
const opts = { now: new Date("2026-12-22T16:30:00Z"), timeZone: "America/Costa_Rica" };
const local = (at: Date | undefined | null): string | null =>
  at ? new Date(at.getTime() - 6 * 3_600_000).toISOString().slice(0, 16) : null;

describe("extractWhen", () => {
  it.each([
    ["en 10 minutos", "2026-12-22T10:40"],
    ["en diez minutos", "2026-12-22T10:40"],
    ["en media hora", "2026-12-22T11:00"],
    ["dentro de una hora", "2026-12-22T11:30"],
    ["en una hora y media", "2026-12-22T12:00"],
    ["en 2 horas y 15 minutos", "2026-12-22T12:45"],
    ["en 2 horas 30 minutos", "2026-12-22T13:00"],
    ["en dos horas y veinte", "2026-12-22T12:50"],
    ["en hora y media", "2026-12-22T12:00"],
    ["en un cuarto de hora", "2026-12-22T10:45"],
    ["en tres cuartos de hora", "2026-12-22T11:15"],
    ["en un par de horas", "2026-12-22T12:30"],
    ["en un día y medio", "2026-12-23T22:30"],
    ["en 3 días", "2026-12-25T10:30"],
    ["en dos semanas a las 9 de la mañana", "2027-01-05T09:00"],
    ["a las 5", "2026-12-22T17:00"],
    ["a las 11", "2026-12-22T11:00"],
    ["a las 9", "2026-12-22T21:00"],
    ["a las 9 am", "2026-12-23T09:00"],
    ["a las 9 a. m.", "2026-12-23T09:00"],
    ["a las 5 y media de la tarde", "2026-12-22T17:30"],
    ["a las seis menos cuarto", "2026-12-22T17:45"],
    ["a la una", "2026-12-22T13:00"],
    ["a las 17:45", "2026-12-22T17:45"],
    ["5pm", "2026-12-22T17:00"],
    ["a las 12 de la noche", "2026-12-23T00:00"],
    ["al mediodía", "2026-12-22T12:00"],
    ["hoy a las 8", "2026-12-22T20:00"],
    ["esta noche", "2026-12-22T20:00"],
    ["esta noche a las 9", "2026-12-22T21:00"],
    ["mañana", "2026-12-23T09:00"],
    ["mañana a las 3", "2026-12-23T15:00"],
    ["mañana a las 7", "2026-12-23T07:00"],
    ["mañana a las 9 de la mañana", "2026-12-23T09:00"],
    ["mañana por la tarde", "2026-12-23T16:00"],
    ["mañana en la noche", "2026-12-23T20:00"],
    ["pasado mañana a las 10", "2026-12-24T10:00"],
    ["el viernes a las 8 pm", "2026-12-25T20:00"],
    ["el martes", "2026-12-29T09:00"],
    ["el próximo lunes a las 14:00", "2026-12-28T14:00"],
    ["el 5 de enero", "2027-01-05T09:00"],
    ["el 5 de enero de 2028 a las 10", "2028-01-05T10:00"],
    ["31/12 a las 23:00", "2026-12-31T23:00"],
    ["2026-12-24T15:00", "2026-12-24T15:00"],
    ["2026-12-24T15:00:00Z", "2026-12-24T09:00"],
    ["2026-12-24 15:00", "2026-12-24T15:00"],
  ])("%s", (text, expected) => {
    expect(local(extractWhen(text, opts)?.at)).toBe(expected);
  });

  it.each(["algún día", "hoy", "hoy a las 8 am", "el 31 de febrero", "a las 45", "2020-01-01T10:00", "2026-13-01T10:00", "", "en 0 minutos"])(
    "refuses %j",
    (text) => expect(extractWhen(text, opts)).toBeNull(),
  );

  it("keeps the wall time across a daylight-saving change", () => {
    const madrid = { now: new Date("2026-10-24T10:00:00Z"), timeZone: "Europe/Madrid" };
    expect(extractWhen("mañana a las 9", madrid)!.at.toISOString()).toBe("2026-10-25T08:00:00.000Z");
  });

  it("works with the system time zone", () => {
    const now = new Date(2026, 11, 22, 10, 30);
    expect(extractWhen("mañana a las 9", { now })!.at).toEqual(new Date(2026, 11, 23, 9, 0));
  });
});

describe("parseReminderRequest", () => {
  it.each([
    ["EV, recuérdame llamar al dentista mañana a las 9", "llamar al dentista", "2026-12-23T09:00"],
    ["recuérdame en 20 minutos que saque la ropa", "saque la ropa", "2026-12-22T10:50"],
    ["Avísame a las 5 de la tarde para comprar pan, por favor.", "comprar pan", "2026-12-22T17:00"],
    ["pon un recordatorio de pagar la luz el viernes", "pagar la luz", "2026-12-25T09:00"],
    ["recuérdame comprar café", "comprar café", null],
  ])("%s", (input, text, at) => {
    const parsed = parseReminderRequest(input, opts)!;
    expect(parsed.text).toBe(text);
    expect(local(parsed.at)).toBe(at);
  });

  it("ignores other sentences", () => {
    expect(parseReminderRequest("recuerda que prefiero respuestas cortas", opts)).toBeNull();
    expect(parseReminderRequest("¿qué hora es?", opts)).toBeNull();
  });
});

describe("repeated notices", () => {
  it.each([
    ["todos los días a las 9", "a las 9"],
    ["todas las noches a las 10", "por la noche a las 10"],
    ["cada mañana", "por la mañana"],
    ["cada lunes a las 9", "el lunes a las 9"],
    ["los sábados por la tarde", "el sabado por la tarde"],
    ["cada 8 horas", ""],
    ["cada quince días", ""],
    ["el día 5 de cada mes pagar", "el día 5 de pagar"],
    ["a diario a las 9", "a las 9"],
    ["de lunes a viernes a las 7", "a las 7"],
  ])("«%s» → «%s»", (said, once) => expect(withoutRepetition(said)).toBe(once));

  it.each(["el lunes a las 9", "mañana por la noche", "enviar el reporte diario a las 5", "llamar a cada cliente mañana", "en 8 horas"])("«%s» does not repeat", (said) => {
    expect(withoutRepetition(said)).toBeNull();
  });

  it("the words that repeat are not part of what to remember", () => {
    expect(parseReminderRequest("recuérdame tomar la pastilla todos los días a las 9 de la noche", opts)).toMatchObject({ text: "tomar la pastilla", repeats: true });
    expect(parseReminderRequest("recuérdame llamar a Sam mañana a las 9", opts)!.repeats).toBe(false);
  });
});

it.each([
  ["recuérdame en dos horas y media ver el horno", "en dos horas y media"],
  ["en una hora y cuarto", "en una hora y cuarto"],
  ["en 2 horas y 20 minutos avísame", "en 2 horas y 20 minutos"],
  ["en cuarenta y cinco minutos", "en cuarenta y cinco minutos"],
  ["recuérdame en dos horas y veinte llamar", "en dos horas y veinte"],
  ["en una hora y dos llamadas después", "en una hora"],
  ["en 3 días", null],
  ["mañana a las 9", null],
])("relativeTime of «%s»", (text, said) => expect(relativeTime(text)).toBe(said));

describe("describeWhen", () => {
  it("what it says is understood as the same time", () => {
    for (let hour = 1; hour <= 48; hour++) {
      const at = new Date(Date.UTC(2026, 11, 22, 17 + hour));
      expect(extractWhen(describeWhen(at, opts), opts)?.at).toEqual(at);
    }
  });

  it("speaks the date like a person", () => {
    const say = (iso: string) => describeWhen(new Date(iso), opts);
    expect(say("2026-12-22T19:05:00Z")).toBe("hoy a las 13:05");
    expect(say("2026-12-23T07:00:00Z")).toBe("mañana a la 1:00 de la mañana");
    expect(say("2026-12-23T12:59:00Z")).toBe("mañana a las 6:59 de la mañana");
    expect(say("2026-12-23T13:00:00Z")).toBe("mañana a las 7:00");
    expect(say("2026-12-26T15:00:00Z")).toBe("el sábado 26 de diciembre a las 9:00");
    expect(say("2027-01-05T15:00:00Z")).toBe("el martes 5 de enero de 2027 a las 9:00");
  });
});
