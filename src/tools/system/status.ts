import fs from "node:fs";
import os from "node:os";
import { z } from "zod";
import type { PowerShellRunner } from "../filesystem/windowsIndex.js";
import { runJson } from "./audio.js";

export interface SystemStatus {
  /** null = could not be read. `present: false` = this PC has no battery. */
  battery: { present: false } | { present: true; percent: number; charging: boolean } | null;
  cpuPercent: number;
  memory: { usedPercent: number; freeGb: number; totalGb: number };
  /** System drive; null when it could not be read. */
  disk: { freeGb: number; totalGb: number } | null;
  uptimeSeconds: number;
}

/** Constant, read-only query. */
export const BATTERY_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
try {
  Add-Type -AssemblyName System.Windows.Forms
  $p = [System.Windows.Forms.SystemInformation]::PowerStatus
  $flags = [int]$p.BatteryChargeStatus
  # 128 = no system battery, 255 = unknown
  if ($flags -eq 255) { exit 1 }
  [Console]::Out.Write((ConvertTo-Json -Compress -InputObject @{
    present = (($flags -band 128) -eq 0); percent = [int][Math]::Round($p.BatteryLifePercent * 100); charging = ([string]$p.PowerLineStatus -eq 'Online')
  }))
  exit 0
} catch { exit 1 }
`;

const BatterySchema = z.object({ present: z.boolean(), percent: z.number(), charging: z.boolean() });

/** The parts of node:os and node:fs used here, so tests can replace them. */
export interface StatusSource {
  cpus(): Array<{ times: os.CpuInfo["times"] }>;
  freemem(): number;
  totalmem(): number;
  uptime(): number;
  disk(): Promise<{ free: number; total: number }>;
  wait(ms: number): Promise<void>;
}

export const realStatusSource: StatusSource = {
  cpus: () => os.cpus(),
  freemem: () => os.freemem(),
  totalmem: () => os.totalmem(),
  uptime: () => os.uptime(),
  async disk() {
    const s = await fs.promises.statfs(process.platform === "win32" ? `${process.env["SystemDrive"] ?? "C:"}\\` : "/");
    return { free: s.bavail * s.bsize, total: s.blocks * s.bsize };
  },
  wait: (ms) => new Promise((r) => setTimeout(r, ms)),
};

const gb = (bytes: number): number => Math.round((bytes / 1024 ** 3) * 10) / 10;

function cpuTotals(source: StatusSource): { idle: number; total: number } {
  let idle = 0;
  let total = 0;
  for (const { times } of source.cpus()) {
    idle += times.idle;
    total += times.user + times.nice + times.sys + times.irq + times.idle;
  }
  return { idle, total };
}

export async function readSystemStatus(run: PowerShellRunner | null, source: StatusSource = realStatusSource): Promise<SystemStatus> {
  const before = cpuTotals(source);
  const [batteryRaw, disk] = await Promise.all([
    run ? runJson(run, BATTERY_SCRIPT, {}, 6000) : undefined,
    source.disk().catch(() => null),
    source.wait(300),
  ]);
  const after = cpuTotals(source);
  const elapsed = after.total - before.total;
  const battery = BatterySchema.safeParse(batteryRaw);
  const total = source.totalmem();
  const free = source.freemem();
  return {
    battery: !battery.success ? null : battery.data.present ? { present: true, percent: battery.data.percent, charging: battery.data.charging } : { present: false },
    cpuPercent: elapsed > 0 ? Math.round((1 - (after.idle - before.idle) / elapsed) * 100) : 0,
    memory: { usedPercent: Math.round((1 - free / total) * 100), freeGb: gb(free), totalGb: gb(total) },
    disk: disk ? { freeGb: gb(disk.free), totalGb: gb(disk.total) } : null,
    uptimeSeconds: Math.round(source.uptime()),
  };
}

const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

function describeUptime(seconds: number): string {
  const days = Math.floor(seconds / 86_400);
  const hours = Math.floor((seconds % 86_400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  if (days > 0) return `${plural(days, "día", "días")}${hours > 0 ? ` y ${plural(hours, "hora", "horas")}` : ""}`;
  if (hours > 0) return `${plural(hours, "hora", "horas")}${minutes > 0 ? ` y ${plural(minutes, "minuto", "minutos")}` : ""}`;
  return plural(minutes, "minuto", "minutos");
}

export function describeSystemStatus(s: SystemStatus): string {
  const parts: string[] = [];
  if (s.battery?.present) parts.push(`Batería al ${s.battery.percent}%${s.battery.charging ? ", conectada a la corriente" : ""}.`);
  else if (s.battery) parts.push("Este equipo no tiene batería.");
  else parts.push("No pude leer la batería.");
  parts.push(`Procesador al ${s.cpuPercent}% y memoria al ${s.memory.usedPercent}%.`);
  if (s.disk) parts.push(`Quedan ${s.disk.freeGb} GB libres de ${s.disk.totalGb} en el disco.`);
  parts.push(`Encendido hace ${describeUptime(s.uptimeSeconds)}.`);
  return parts.join(" ");
}
