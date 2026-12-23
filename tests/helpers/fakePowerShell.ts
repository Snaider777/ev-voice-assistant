import type { PowerShellRunner } from "../../src/tools/filesystem/windowsIndex.js";
import { MEDIA_SCRIPT, VOLUME_SCRIPT } from "../../src/tools/system/audio.js";
import { LIST_APPS_SCRIPT } from "../../src/tools/system/apps.js";
import { BATTERY_SCRIPT } from "../../src/tools/system/status.js";

export const START_MENU = [
  { n: "Visual Studio Code", i: "Microsoft.VisualStudioCode" },
  { n: "Visual Studio Installer", i: "Microsoft.VisualStudio.Installer" },
  { n: "Bloc de notas", i: "Microsoft.WindowsNotepad_8wekyb3d8bbwe!App" },
  { n: "Calculadora", i: "Microsoft.WindowsCalculator_8wekyb3d8bbwe!App" },
  { n: "Android Studio", i: "{6D809377}\\Android\\Android Studio\\bin\\studio64.exe" },
  { n: "Símbolo del sistema", i: "{1AC14E77}\\cmd.exe" },
  { n: "Terminal", i: "Microsoft.WindowsTerminal_8wekyb3d8bbwe!App" },
  { n: "Mi consola secreta", i: "{1AC14E77}\\WindowsPowerShell\\v1.0\\powershell.exe" },
  { n: "Ayuda de Android", i: "{6D809377}\\Android\\ayuda.chm" },
  { n: "Sitio web", i: "https://example.com" },
  { n: "winword.exe", p: "C:\\Office\\WINWORD.EXE" },
  { n: "raro.exe", p: "relativo\\raro.exe" },
];

/** Pretends to be Windows: keeps a volume, a player and a list of apps. Never runs PowerShell. */
export function createFakePowerShell(opts: { fail?: boolean; stuck?: boolean; media?: object; battery?: object } = {}) {
  const pc = { level: 50, muted: false };
  const calls: Array<{ script: string; env: Readonly<Record<string, string>> }> = [];
  const run: PowerShellRunner = async (script, env) => {
    calls.push({ script, env });
    const answer = (value: unknown) => ({ stdout: JSON.stringify(value), exitCode: 0, timedOut: false });
    if (opts.fail) return { stdout: "", exitCode: 1, timedOut: false };
    if (script === VOLUME_SCRIPT) {
      const value = Number(env["EV_AUDIO_VALUE"]);
      const op = env["EV_AUDIO_OP"];
      if (!opts.stuck) {
        if (op === "set") pc.level = value;
        if (op === "delta") pc.level = Math.max(0, Math.min(100, pc.level + value));
        if (op === "mute") pc.muted = true;
        if (op === "unmute" || value > 0) pc.muted = false;
      }
      return answer(pc);
    }
    if (script === MEDIA_SCRIPT) return answer(opts.media ?? { method: "session", session: true, accepted: true, wasPlaying: true });
    if (script === LIST_APPS_SCRIPT) return answer(START_MENU);
    if (script === BATTERY_SCRIPT) return answer(opts.battery ?? { present: true, percent: 80, charging: false });
    throw new Error("Unknown script");
  };
  return { run, pc, calls };
}
