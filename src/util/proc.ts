// Process-tree termination shared between LeanRunner and the Claude Code CLI backend.

import { spawnSync, ChildProcess } from "child_process";

export function killTree(child: ChildProcess): void {
  if (child.pid === undefined || child.exitCode !== null) return;
  if (process.platform === "win32") {
    try { spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true }); } catch { /* ignore */ }
  } else {
    try { process.kill(-child.pid, "SIGTERM"); } catch {
      try { child.kill("SIGTERM"); } catch { /* ignore */ }
    }
  }
}
