import * as esbuild from "esbuild";

const watch = process.argv.includes("--watch");
const production = process.argv.includes("--production");
const common = { bundle: true, platform: "node", target: "node18", format: "cjs", sourcemap: !production, minify: production, logLevel: "info" };
const builds = [
  { ...common, entryPoints: ["src/extension.ts"], outfile: "dist/extension.js", external: ["vscode"] },
  { ...common, entryPoints: ["src/mcp/server.ts"], outfile: "dist/mcpServer.js" },
  { ...common, entryPoints: ["src/cli.ts"], outfile: "dist/cli.js" },
];

if (watch) {
  for (const b of builds) (await esbuild.context(b)).watch();
} else {
  await Promise.all(builds.map((b) => esbuild.build(b)));
}
