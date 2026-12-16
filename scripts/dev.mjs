#!/usr/bin/env node
// Starts `wrangler dev` for the local mock with Wrangler's own outbound
// requests switched off. Works the same on macOS, Linux, and Windows.
//
// - CLOUDFLARE_CF_FETCH_ENABLED=false: Miniflare uses built-in request.cf
//   data instead of downloading cf.json from workers.cloudflare.com.
// - WRANGLER_SEND_METRICS=false: no usage metrics are sent.
// - WRANGLER_HIDE_BANNER=true: no banner.
//
// Extra arguments are passed through to `wrangler dev`.
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

const require = createRequire(import.meta.url);
const wranglerPkgPath = require.resolve("wrangler/package.json");
const wranglerBin = join(dirname(wranglerPkgPath), require(wranglerPkgPath).bin.wrangler);

const env = {
  ...process.env,
  CLOUDFLARE_CF_FETCH_ENABLED: "false",
  WRANGLER_SEND_METRICS: "false",
  WRANGLER_HIDE_BANNER: "true",
};

const args = [
  wranglerBin,
  "dev",
  "--local",
  "--ip",
  "127.0.0.1",
  "--port",
  "8787",
  ...process.argv.slice(2),
];

const child = spawn(process.execPath, args, { env, stdio: "inherit" });

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => child.kill(signal));
}

child.on("exit", (code, signal) => {
  if (signal) process.kill(process.pid, signal);
  else process.exit(code ?? 0);
});
