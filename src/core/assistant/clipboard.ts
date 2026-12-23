import { spawn } from "node:child_process";

/** Copies text to the Windows clipboard. The text goes by stdin, never inside a command. */
export function copyToClipboard(text: string): Promise<boolean> {
  return new Promise((resolve) => {
    if (process.platform !== "win32") return resolve(false);
    const ps = spawn(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", "[Console]::InputEncoding=[Text.Encoding]::UTF8; Set-Clipboard -Value ([Console]::In.ReadToEnd())"],
      { shell: false, windowsHide: true, stdio: ["pipe", "ignore", "ignore"] },
    );
    ps.on("error", () => resolve(false));
    ps.on("close", (code) => resolve(code === 0));
    ps.stdin?.on("error", () => resolve(false));
    ps.stdin?.end(text, "utf-8");
  });
}
