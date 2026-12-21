// Find the program to spawn, the way the OS would, and fail with a message that says what to do.
//
// Node's `spawn` does not run Windows `.cmd`/`.bat` shims (npm-installed CLIs are often such shims), and
// reports a missing program as a bare `spawn agy ENOENT`. On Windows we therefore look the program up on
// PATH (with PATHEXT) ourselves, refuse shims with an explanation, and map a bare `ssh` to the Windows
// OpenSSH client (the one that can see the Windows ssh-agent; Git Bash's `ssh` cannot). Elsewhere the
// name is returned unchanged: `spawn` searches PATH itself.

import * as fs from "fs";
import * as path from "path";

export type ResolvedExecutable = { path: string; error?: undefined } | { path?: undefined; error: string };

export interface ResolveOptions {
  /** The VS Code setting that holds this program, for the message (e.g. `leanify.antigravity.executable`). */
  setting?: string;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  /** Is `file` an existing regular file? (Injected by tests.) */
  isFile?: (file: string) => boolean;
}

const defaultIsFile = (f: string) => { try { return fs.statSync(f).isFile(); } catch { return false; } };

const SCRIPT_EXT = new Set([".cmd", ".bat", ".ps1"]);

/** Resolve `exe` to something `spawn` can start, or explain why not. */
export function resolveExecutable(exe: string, opts: ResolveOptions = {}): ResolvedExecutable {
  const platform = opts.platform ?? process.platform;
  if (platform !== "win32") return { path: exe };
  const env = opts.env ?? process.env;
  const isFile = opts.isFile ?? defaultIsFile;
  const win = path.win32;
  const where = opts.setting ? ` (setting \`${opts.setting}\`)` : "";

  // A bare `ssh` means the Windows OpenSSH client when it is installed.
  if (exe.toLowerCase() === "ssh") {
    const sysRoot = envGet(env, "SystemRoot") ?? "C:\\Windows";
    const sys = win.join(sysRoot, "System32", "OpenSSH", "ssh.exe");
    if (isFile(sys)) return { path: sys };
  }

  const pathExt = (envGet(env, "PATHEXT") ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean).map((e) => e.toLowerCase());
  const hasExt = win.extname(exe) !== "" && pathExt.includes(win.extname(exe).toLowerCase());
  const exts = hasExt ? [""] : pathExt;
  const isPathLike = /[\\/]/.test(exe) || win.isAbsolute(exe);
  const dirs = isPathLike ? [""] : (envGet(env, "PATH") ?? "").split(";").map((d) => d.trim().replace(/^"|"$/g, "")).filter(Boolean);

  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = dir ? win.join(dir, exe + ext) : exe + ext;
      if (!isFile(candidate)) continue;
      if (SCRIPT_EXT.has(win.extname(candidate).toLowerCase()))
        return { error: `${exe}${where} resolves to ${candidate}, a script. Node cannot start .cmd/.bat/.ps1 files directly on Windows; ` +
          `set the setting to the program itself (usually an .exe, e.g. the folder npm or the installer put it in).` };
      return { path: candidate };
    }
  }
  return { error: isPathLike
    ? `${exe}${where} does not exist.`
    : `${exe}${where} was not found on PATH. If you just installed it, restart VS Code or the terminal (they keep the PATH they started with), ` +
      `or set the setting to the full path of the program.` };
}

/** Environment lookup that ignores case, as Windows does (`Path` / `PATH`). */
function envGet(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const key = Object.keys(env).find((k) => k.toLowerCase() === name.toLowerCase());
  return key === undefined ? undefined : env[key];
}
