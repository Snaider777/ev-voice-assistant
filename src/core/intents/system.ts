import type { RiskLevel } from "../permissions/types.js";
import { commandBody, phraseOf } from "../text.js";
import { parseOpen } from "./open.js";

export interface SystemIntent {
  action: string;
  risk: RiskLevel;
  args: unknown;
}

const NUMBERS: Record<string, number> = {
  cero: 0, cinco: 5, diez: 10, quince: 15, veinte: 20, veinticinco: 25, treinta: 30, cuarenta: 40, cincuenta: 50,
  sesenta: 60, setenta: 70, ochenta: 80, noventa: 90, cien: 100,
};
const NUMBER = `(\\d{1,3}|${Object.keys(NUMBERS).join("|")})(?: y (cinco))?`;
const PERCENT = "(?: ?%| por ciento)?";
const UP = "sube|subir|subas|subele|aumenta|aumentar";
const DOWN = "baja|bajar|bajes|bajale|disminuye|reduce|reducir";
const SET_LEVEL = new RegExp(`^(?:(?:(?:${UP}|${DOWN}) )?(?:el )?volumen al?|(?:pon|poner|pongas|ponle|ajusta|ajustar|deja|cambia|regula|regular) (?:el )?volumen (?:al?|en)) (?:un )?${NUMBER}${PERCENT}$`);
const ONLY_LEVEL = new RegExp(`^(?:pon |ajusta )?(?:el )?volumen ${NUMBER}${PERCENT}$`);
const CHANGE = new RegExp(`^(${UP}|${DOWN}) (?:un (?:poco|poquito) )?(?:(?:el |al |del )?volumen|(?:la |a la )?musica)(?: (?:en )?(?:un )?${NUMBER}(?: puntos)?${PERCENT})?(?: (?:un (?:poco|poquito)|mas))?$`);
const VOLUME_STEP = 10;

export type VolumeArgs = { level: number } | { delta: number } | { mute: boolean };

const DEVICE = "(?:el |la |mi )?(?:equipo|pc|compu|computadora?)";
const SOUND = "(?:el |la )?(?:volumen|sonido|audio)";
/** "Apaga la computadora" is not a request for silence. */
const MUTE = new RegExp(`^(?:mutea(?:r)?|(?:silencia|mutea)(?:r)? (?:${SOUND}|${DEVICE})|(?:quita|apaga)(?:r)? ${SOUND}|(?:pon|deja)(?:le|lo|la)? (?:en )?silencio(?: (?:a |en )?(?:${SOUND}|${DEVICE}))?)$`);

/** "baja el volumen al 30%", "sube un poco el volumen", "silencia el equipo". */
export function parseVolume(input: string): VolumeArgs | null {
  const phrase = phraseOf(input);
  const level = SET_LEVEL.exec(phrase) ?? ONLY_LEVEL.exec(phrase);
  if (level) return { level: Math.min(100, toNumber(level[1]!, level[2])) };
  const change = CHANGE.exec(phrase);
  if (change) {
    const amount = change[2] ? Math.min(100, toNumber(change[2], change[3])) : VOLUME_STEP;
    return { delta: new RegExp(`^(?:${DOWN})$`).test(change[1]!) ? -amount : amount };
  }
  if (/^(?:mas volumen|mas alto)$/.test(phrase)) return { delta: VOLUME_STEP };
  if (/^(?:menos volumen|mas bajo)$/.test(phrase)) return { delta: -VOLUME_STEP };
  if (MUTE.test(phrase)) return { mute: true };
  if (/^(?:desmutea(?:r)?|quita(?:r)? el silencio|(?:activa|reactiva|enciende|devuelve) (?:el )?(?:volumen|sonido|audio))$/.test(phrase)) return { mute: false };
  return null;
}

function toNumber(word: string, extra?: string): number {
  return (NUMBERS[word] ?? Number(word)) + (extra ? NUMBERS[extra]! : 0);
}

/** Actions on this computer. */
export function detectSystemIntent(input: string): SystemIntent | null {
  const volume = parseVolume(input);
  if (volume) return { action: "set_volume", risk: "LOW", args: volume };

  const phrase = phraseOf(input);
  if (/^(?:cuanta bateria (?:me )?(?:queda|tengo|hay)|(?:dime )?(?:el )?(?:nivel de bateria|estado (?:del|de la|de mi) (?:sistema|equipo|pc|computadora?))|como (?:esta|anda) (?:la bateria|mi (?:pc|equipo|computadora?)|el (?:equipo|sistema))|por que (?:esta|va|anda) (?:tan |muy )?lent[oa] (?:mi|la|el|esta|este) (?:pc|compu|equipo|laptop|computadora?))$/.test(phrase)) {
    return { action: "system_status", risk: "READ_ONLY", args: {} };
  }
  if (/^(?:iniciate|inicia|arranca|abrete) (?:automaticamente )?(?:con|al iniciar|al encender|cuando inicie) windows$|^activa (?:el|tu) inicio automatico$/.test(phrase)) {
    return { action: "toggle_startup", risk: "MEDIUM", args: { enabled: true } };
  }
  if (/^(?:no te inicies|deja de iniciarte) (?:con|al iniciar|al encender) windows$|^desactiva (?:el|tu) inicio automatico$/.test(phrase)) {
    return { action: "toggle_startup", risk: "MEDIUM", args: { enabled: false } };
  }

  const create = /^crea(?:r|me)?\s+(?:un\s+)?(?:nuevo\s+)?archivo\s+(?:de\s+texto\s+)?(?:llamado\s+|con\s+(?:el\s+)?nombre\s+|que\s+se\s+llame\s+)?(.+?)(?:\s+(?:con\s+el\s+texto|que\s+diga)\s*:?\s*(.+))?$/i.exec(commandBody(input));
  if (create) return { action: "create_file", risk: "MEDIUM", args: { path: create[1]!.replace(/^["'“”]+|["'“”]+$/g, ""), content: create[2] ?? "" } };

  const target = parseOpen(input);
  if (target?.kind === "app") return { action: "launch_application", risk: "MEDIUM", args: { appName: target.appName } };
  if (target?.kind === "folder") return { action: "open_user_folder", risk: "LOW", args: { folder: target.folder } };
  return null;
}

export function detectTrayIntent(input: string): "pause_listening" | "resume_listening" | null {
  const phrase = phraseOf(input);
  if (/^(?:pausa(?:r)? (?:la )?escucha|deja de escuchar|(?:mutea|apaga|silencia) (?:el )?micro(?:fono)?)$/.test(phrase)) return "pause_listening";
  if (/^(?:(?:reanuda|activa)(?:r)? (?:la )?escucha|(?:activa|enciende) (?:el )?micro(?:fono)?|vuelve a escuchar)$/.test(phrase)) return "resume_listening";
  return null;
}
