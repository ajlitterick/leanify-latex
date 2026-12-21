import { describe, it, expect } from "vitest";
import * as path from "path";
import type { SpawnSyncReturns } from "child_process";
import { resolveExecutable } from "../src/util/exec";
import { zipFolder } from "../src/share";

// Windows behaviour, tested on any platform by injecting the platform, the environment and the file system.

const WIN_ENV = { Path: "C:\\Tools;C:\\Users\\me\\AppData\\Local\\agy\\bin", PATHEXT: ".COM;.EXE;.BAT;.CMD", SystemRoot: "C:\\Windows" };
const withFiles = (...files: string[]) => (f: string) => files.map((x) => x.toLowerCase()).includes(f.toLowerCase());
const win = (exe: string, files: string[], env: NodeJS.ProcessEnv = WIN_ENV, setting?: string) =>
  resolveExecutable(exe, { platform: "win32", env, isFile: withFiles(...files), setting });

describe("resolveExecutable", () => {
  it("leaves the name alone off Windows (spawn searches PATH itself)", () => {
    expect(resolveExecutable("agy", { platform: "linux" })).toEqual({ path: "agy" });
    expect(resolveExecutable("ssh", { platform: "darwin" })).toEqual({ path: "ssh" });
  });

  it("finds an .exe on PATH using PATHEXT, whatever the case of `Path`", () => {
    expect(win("agy", ["C:\\Users\\me\\AppData\\Local\\agy\\bin\\agy.exe"])).toEqual({ path: "C:\\Users\\me\\AppData\\Local\\agy\\bin\\agy.exe" });
    expect(win("agy.exe", ["C:\\Tools\\agy.exe"])).toEqual({ path: "C:\\Tools\\agy.exe" });
  });

  it("accepts a full path as given", () => {
    const p = "C:\\Users\\me\\AppData\\Local\\agy\\bin\\agy.exe";
    expect(win(p, [p])).toEqual({ path: p });
    expect(win(p, []).error).toMatch(/does not exist/);
  });

  it("explains a .cmd shim instead of failing with ENOENT/EINVAL", () => {
    const r = win("codex", ["C:\\Tools\\codex.cmd"], WIN_ENV, "leanify.codex.executable");
    expect(r.path).toBeUndefined();
    expect(r.error).toMatch(/codex.*leanify\.codex\.executable.*codex\.cmd.*script/s);
  });

  it("says what to do when the program is not on PATH", () => {
    const r = win("agy", [], WIN_ENV, "leanify.antigravity.executable");
    expect(r.error).toMatch(/agy.*leanify\.antigravity\.executable.*not found on PATH.*restart VS Code/s);
  });

  it("maps a bare `ssh` to the Windows OpenSSH client, which can see the Windows ssh-agent", () => {
    const sys = "C:\\Windows\\System32\\OpenSSH\\ssh.exe";
    // Git Bash's ssh is earlier on PATH, and must lose.
    const env = { ...WIN_ENV, Path: "C:\\Program Files\\Git\\usr\\bin;" + WIN_ENV.Path };
    expect(win("ssh", [sys, "C:\\Program Files\\Git\\usr\\bin\\ssh.exe"], env)).toEqual({ path: sys });
    // An explicit path is respected, and without the Windows client a bare `ssh` is looked up on PATH.
    expect(win("C:\\Other\\ssh.exe", ["C:\\Other\\ssh.exe"])).toEqual({ path: "C:\\Other\\ssh.exe" });
    expect(win("ssh", ["C:\\Tools\\ssh.exe"])).toEqual({ path: "C:\\Tools\\ssh.exe" });
  });
});

describe("zipFolder", () => {
  const ok = { status: 0, stderr: Buffer.from("") } as SpawnSyncReturns<Buffer>;
  const missing = { error: new Error("spawn zip ENOENT"), status: null } as unknown as SpawnSyncReturns<Buffer>;
  const dir = path.resolve("share-out", "lean");
  const calls = (script: SpawnSyncReturns<Buffer>[]) => {
    const log: { cmd: string; args: string[]; cwd?: string }[] = [];
    const spawn = ((cmd: string, args: string[], o: { cwd?: string }) => { log.push({ cmd, args, cwd: o.cwd }); return script[log.length - 1]; }) as never;
    return { log, spawn };
  };

  it("uses zip when present", () => {
    const { log, spawn } = calls([ok]);
    zipFolder(dir, "out.zip", { spawn, platform: "win32" });
    expect(log).toHaveLength(1);
    expect(log[0].cmd).toBe("zip");
    expect(log[0].args).toEqual(["-qr", path.resolve("out.zip"), "lean"]);
    expect(log[0].cwd).toBe(path.dirname(dir));
  });

  it("falls back to Windows' own tar.exe when zip is missing on Windows", () => {
    const { log, spawn } = calls([missing, ok]);
    zipFolder(dir, "out.zip", { spawn, platform: "win32", env: { SystemRoot: "C:\\Windows" } });
    expect(log[1].cmd).toBe("C:\\Windows\\System32\\tar.exe");
    expect(log[1].args).toEqual(["-a", "-cf", path.resolve("out.zip"), "lean"]);
  });

  it("does not fall back when zip exists but fails, or off Windows", () => {
    const failed = { status: 12, stderr: Buffer.from("disk full") } as SpawnSyncReturns<Buffer>;
    expect(() => zipFolder(dir, "o.zip", { spawn: calls([failed]).spawn, platform: "win32" })).toThrow(/zip failed: disk full/);
    const c = calls([missing]);
    expect(() => zipFolder(dir, "o.zip", { spawn: c.spawn, platform: "linux" })).toThrow(/not installed/);
    expect(c.log).toHaveLength(1);
  });

  it("reports both when neither zip nor tar.exe can run on Windows", () => {
    expect(() => zipFolder(dir, "o.zip", { spawn: calls([missing, missing]).spawn, platform: "win32" })).toThrow(/tar\.exe could not be run/);
  });
});
