import { describe, it, expect } from "vitest";
import { Allowlist } from "../../src/security/allowlist.js";
import { createSystemTools, createDefaultSystemState } from "../../src/tools/system/tools.js";
import { MockSystemTray } from "../../src/tools/system/tray.js";

describe("System tools §28", () => {
  it("launch_application allowlist", async () => {
    const al = new Allowlist({ allowedApps: ["code", "notepad"] });
    const state = createDefaultSystemState();
    const tools = createSystemTools(al, state);
    expect(tools["launch_application"]!.riskLevel).toBe("MEDIUM");
    const ok = await tools["launch_application"]!.execute({ appName: "code" });
    expect(ok.success).toBe(true);
    expect(state.lastApp).toBe("code");
    await expect(tools["launch_application"]!.execute({ appName: "cmd" } as never)).rejects.toThrow(/APP_NOT_ALLOWED/);
  });

  it("set_volume 0..100", async () => {
    const al = new Allowlist();
    const state = createDefaultSystemState();
    const tools = createSystemTools(al, state);
    expect(tools["set_volume"]!.riskLevel).toBe("LOW");
    await tools["set_volume"]!.execute({ level: 30 });
    expect(state.volume).toBe(30);
    await tools["set_volume"]!.execute({ level: 0 });
    expect(state.muted).toBe(true);
  });

  it("run_approved_script allowlist", async () => {
    const al = new Allowlist({ allowedScripts: ["hello"] });
    const state = createDefaultSystemState();
    const tools = createSystemTools(al, state);
    const ok = await tools["run_approved_script"]!.execute({ scriptId: "hello" });
    expect((ok as unknown as { data: { output: string } }).data.output).toContain("Hola");
    await expect(tools["run_approved_script"]!.execute({ scriptId: "rm -rf /" } as never)).rejects.toThrow(/SCRIPT_NOT_ALLOWED/);
  });

  it("system tray mock §42", () => {
    const tray = new MockSystemTray();
    expect(tray.getStatus().isListening).toBe(true);
    tray.setListening(false);
    expect(tray.getStatus().isListening).toBe(false);
    tray.setCurrentUser("alex");
    expect(tray.getStatus().currentUser).toBe("alex");
    const menu = tray.getMenu();
    expect(menu.some((m) => m.action === "exit")).toBe(true);
    let seen: string | null = null;
    const off = tray.onAction((a) => (seen = a));
    tray.trigger("exit");
    expect(seen).toBe("exit");
    off();
  });
});
