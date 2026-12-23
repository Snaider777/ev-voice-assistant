import { describe, expect, it } from "vitest";
import { parseMusicIntent } from "../../src/core/intents/music.js";
import { detectBrowserIntent } from "../../src/core/intents/browser.js";
import { detectToolIntent } from "../../src/core/intents/detect.js";
import { detectSystemIntent, detectTrayIntent } from "../../src/core/intents/system.js";

const now = new Date("2026-03-04T10:00:00");
/** The rule that takes the sentence, or null when it goes to the model. */
function rule(text: string): { name: string; args: unknown } | null {
  const music = parseMusicIntent(text);
  if (music) return { name: `music:${music.kind}`, args: music };
  const browser = detectBrowserIntent(text);
  if (browser) return { name: browser.action, args: browser };
  const tool = detectToolIntent(text, { now });
  if (tool) return { name: tool.name, args: tool.args };
  const system = detectSystemIntent(text);
  if (system) return { name: system.action, args: system.args };
  const tray = detectTrayIntent(text);
  return tray ? { name: tray, args: {} } : null;
}

describe("precise rules", () => {
  it.each([
    "¿Cuál es la diferencia entre Docker y Kubernetes?",
    "explícame qué es una pestaña del navegador",
    "cómo borro un archivo en Linux",
    "qué es git",
    "recomiéndame una canción triste",
    "ponme un ejemplo",
    "toca ir al médico",
    "quiero escuchar tu opinión",
    "siguiente tema del examen",
    "el precio me parece alto",
    "a qué hora cierra el banco",
    "ahora cuéntame un chiste",
    "qué año se fundó Google",
    "qué volumen tiene una esfera",
    "qué tiempo hace que nos conocemos",
    "el clima laboral está tenso",
    "¿va a llover en la costa el fin de semana?",
    "qué me dijo Juan ayer",
    "qué hay en la agenda",
    "abre un negocio de ropa es difícil",
    "para qué sirve Docker",
    "apaga la computadora",
    "qué me recomiendas para cenar",
    "ponme un ejemplo de recursividad",
    "toca ir al dentista mañana",
    "cuál es el siguiente tema del examen",
    "cómo hago una tortilla rellena",
    "¿qué hay en la agenda para hoy?",
    "¿cuántas horas debo dormir?",
    "¿cuál de las tres laptops tiene más RAM?",
    "apúntalo",
    "¿puedes anotarlo?",
    "anota esto",
    "anota eso para los dos",
    "anota que",
    "recuérdame qué día es la boda",
  ])("«%s» is for the model", (text) => {
    expect(rule(text)).toBeNull();
  });

  it.each([
    ["qué hora es", "get_time", {}],
    ["EV, elimina el archivo mi informe final.docx", "delete_file", { path: "mi informe final.docx" }],
    ["baja el volumen al 30%", "set_volume", { level: 30 }],
    ["volumen al treinta y cinco", "set_volume", { level: 35 }],
    ["sube el volumen", "set_volume", { delta: 10 }],
    ["sube el volumen en 20", "set_volume", { delta: 20 }],
    ["silencia el equipo", "set_volume", { mute: true }],
    ["ponle silencio a la compu", "set_volume", { mute: true }],
    ["¿por qué está tan lenta mi computadora?", "system_status", {}],
    ["apunta por ahí que falta pan", "create_note", { text: "falta pan" }],
    ["hazme un favor y avísale a Juan que llego tarde", "prepare_message", { to: "Juan", text: "llego tarde" }],
    ["EV, abre Visual Studio Code", "launch_application", { appName: "Visual Studio Code" }],
    ["abre la plantilla de equipos.xlsx", "open_file", { path: "plantilla de equipos.xlsx" }],
    ["recuérdame llamar al dentista mañana a las 9", "create_reminder", { text: "llamar al dentista", when: "mañana a las 9:00" }],
    ["recuérdame en 10 minutos sacar la ropa", "create_reminder", { text: "sacar la ropa", when: "en 10 minutos" }],
    ["recuérdame en dos horas y media ver el horno", "create_reminder", { text: "ver el horno", when: "en dos horas y media" }],
    ["recuérdame mañana a las 6 de la mañana salir", "create_reminder", { text: "salir", when: "mañana a las 6:00 de la mañana" }],
    ["toma nota: comprar leche", "create_note", { text: "comprar leche" }],
    ["¿Puedes anotar que falta leche?", "create_note", { text: "falta leche" }],
    ["¿me puedes apuntar comprar pan?", "create_note", { text: "comprar pan" }],
    ["apúntame para los dos comprar pan", "create_note", { text: "comprar pan", shared: true }],
    ["anota por favor comprar pan", "create_note", { text: "comprar pan" }],
    ["qué tiempo hace en San José mañana", "get_weather", { place: "San José", daysAhead: 1 }],
    ["pronóstico para el viernes en Madrid", "get_weather", { place: "Madrid", daysAhead: 2 }],
    ["dile a Juan que ya voy", "prepare_message", { to: "Juan", text: "ya voy" }],
    ["dile a Juan que ya voy por WhatsApp", "prepare_message", { to: "Juan", text: "ya voy", channel: "WhatsApp" }],
    ["dile a Juan que ya salí, por WhatsApp", "prepare_message", { to: "Juan", text: "ya salí", channel: "WhatsApp" }],
    ["dile a Juan por correo que ya voy", "prepare_message", { to: "Juan", text: "ya voy", channel: "correo" }],
    ["dile a Juan que mande el informe por correo mañana", "prepare_message", { to: "Juan", text: "mande el informe por correo mañana" }],
    ["escribe a Juan: te vi en Instagram", "prepare_message", { to: "Juan", text: "te vi en Instagram" }],
    ["haz commit con el mensaje feat: add authentication", "git_commit", { message: "feat: add authentication" }],
    ["lee https://example.com", "read_webpage", { url: "https://example.com" }],
    ["EV, busca PostgreSQL", "web_research", { query: "PostgreSQL" }],
  ])("«%s» → %s", (text, name, args) => {
    expect(rule(text)).toEqual({ name, args });
  });

  it.each([
    ["abre GitHub", "navigate_to_url"],
    ["abre el navegador y busca tutoriales de React", "browser_search_and_open"],
    ["abre Gemini en la segunda cuenta", "open_gemini"],
    ["pon Ojitos Lindos", "music:play_query"],
    ["pausa escucha", "pause_listening"],
  ])("«%s» → %s", (text, name) => {
    expect(rule(text)?.name).toBe(name);
  });
});
