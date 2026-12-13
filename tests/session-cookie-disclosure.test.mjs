import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const driver = path.join(here, "drive-search.mjs");
const nodeBin = process.execPath;
const hostsMark = "g-search-mcp-cookie-test";
const probeName = "probe-session";
const probeValue = "placeholder-not-a-secret";

const storageState = {
  cookies: [
    {
      name: probeName,
      value: probeValue,
      domain: ".google.com",
      path: "/",
      expires: 2000000000,
      httpOnly: true,
      secure: true,
      sameSite: "Lax",
    },
  ],
  origins: [],
};

let blackhole;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function walkFiles(dir, found = []) {
  if (!fs.existsSync(dir)) return found;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, found);
    else if (entry.isFile()) found.push(full);
  }
  return found;
}

function otherUserCanRead(file) {
  try {
    execFileSync("sudo", ["-n", "-u", "nobody", "cat", "--", file], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return true;
  } catch {
    return false;
  }
}

function readableSessionLeaks(roots) {
  const leaks = [];
  const seen = new Set();
  for (const root of roots) {
    for (const file of walkFiles(root)) {
      if (seen.has(file)) continue;
      seen.add(file);
      let text = "";
      try {
        text = fs.readFileSync(file, "utf8");
      } catch {
        continue;
      }
      if (!text.includes(probeName) || !text.includes(probeValue)) continue;
      if (!otherUserCanRead(file)) continue;
      const mode = fs.statSync(file).mode & 0o777;
      leaks.push(`${file} mode ${mode.toString(8)}`);
    }
  }
  return leaks;
}

function installHosts() {
  const hosts = fs.readFileSync("/etc/hosts", "utf8");
  if (hosts.includes(hostsMark)) return;
  execFileSync("sudo", [
    "-n",
    "tee",
    "-a",
    "/etc/hosts",
  ], {
    input: `127.0.0.1 www.google.com www.google.co.uk www.google.ca www.google.com.au # ${hostsMark}\n`,
    stdio: ["pipe", "ignore", "pipe"],
  });
}

function removeHosts() {
  const hosts = fs.readFileSync("/etc/hosts", "utf8");
  if (!hosts.includes(hostsMark)) return;
  const next = hosts
    .split("\n")
    .filter((line) => !line.includes(hostsMark))
    .join("\n");
  execFileSync("sudo", ["-n", "tee", "/etc/hosts"], {
    input: next.endsWith("\n") ? next : `${next}\n`,
    stdio: ["pipe", "ignore", "pipe"],
  });
}

async function startBlackhole() {
  blackhole = spawn(
    "sudo",
    [
      "-n",
      nodeBin,
      "-e",
      "const fs=require('fs'); const net=require('net'); const s=net.createServer(c=>c.pause()); s.listen(443,'127.0.0.1',()=>fs.writeFileSync('/tmp/g-search-blackhole.pid', String(process.pid)));",
    ],
    { stdio: "ignore" }
  );
  const started = Date.now();
  while (Date.now() - started < 5000) {
    const open = await new Promise((resolve) => {
      const socket = net.connect(443, "127.0.0.1");
      const done = (value) => {
        socket.destroy();
        resolve(value);
      };
      socket.once("connect", () => done(true));
      socket.once("error", () => done(false));
    });
    if (open) return;
    await sleep(50);
  }
  throw new Error("TLS blackhole on port 443 did not accept connections");
}

function stopBlackhole() {
  try {
    const pid = fs.readFileSync("/tmp/g-search-blackhole.pid", "utf8").trim();
    execFileSync("sudo", ["-n", "kill", pid], { stdio: "ignore" });
  } catch {
    // The listener is already gone.
  }
  try {
    fs.rmSync("/tmp/g-search-blackhole.pid", { force: true });
  } catch {
    // Already removed.
  }
  if (blackhole && blackhole.exitCode === null) blackhole.kill();
}

function writeSeed(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(storageState), { mode: 0o600 });
  fs.chmodSync(file, 0o600);
  const now = Date.now() / 1000;
  fs.utimesSync(file, 1, now);
}

async function unlinkAfterRead(file, child) {
  const started = Date.now();
  while (Date.now() - started < 30000) {
    if (child.exitCode !== null) {
      throw new Error(`search exited before it read ${path.basename(file)}`);
    }
    try {
      const stat = fs.statSync(file);
      if (stat.atimeMs > 10000) {
        const directory = path.dirname(file);
        const removeDirectory = path.basename(directory).startsWith("new-state-");
        fs.rmSync(removeDirectory ? directory : file, { recursive: true, force: true });
        return;
      }
    } catch (error) {
      if (error && error.code === "ENOENT") return;
      throw error;
    }
    await sleep(10);
  }
  throw new Error(`search never read ${path.basename(file)}`);
}

function runSearch(cwd, env) {
  const serverEntry = env.SCENARIO === "tool";
  const args = serverEntry
    ? [path.join(here, "../build/index.js"), "--log"]
    : [driver];
  const child = spawn(nodeBin, args, {
    cwd,
    env: { ...process.env, ...env },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stderr = "";
  let stdout = "";
  child.stderr.on("data", (chunk) => {
    stderr += chunk.toString();
  });
  child.stdout.on("data", (chunk) => {
    stdout += chunk.toString();
  });
  const limit = Number(env.SEARCH_TIMEOUT || "10000") + 45000;
  let poll;
  let waitForServer;
  const done = new Promise((resolve, reject) => {
    const finish = (code) => {
      clearTimeout(timeout);
      clearInterval(poll);
      clearInterval(waitForServer);
      resolve(code);
    };
    const timeout = setTimeout(() => {
      clearInterval(poll);
      clearInterval(waitForServer);
      child.kill("SIGKILL");
    }, limit);
    child.on("error", (error) => {
      clearTimeout(timeout);
      clearInterval(poll);
      clearInterval(waitForServer);
      reject(error);
    });
    child.on("exit", (code, signal) => {
      clearInterval(poll);
      clearInterval(waitForServer);
      if (signal === "SIGKILL") {
        clearTimeout(timeout);
        reject(new Error(`search timed out\n${stderr.slice(0, 2000)}`));
        return;
      }
      finish(code);
    });
    if (!serverEntry) return;
    const started = Date.now();
    poll = setInterval(() => {
      if (!stdout.includes('"id":1') && Date.now() - started < limit) return;
      if (stdout.includes('"id":1')) finish(0);
    }, 50);
    waitForServer = setInterval(() => {
      if (!stderr.includes("Server started") && child.exitCode === null) return;
      clearInterval(waitForServer);
      if (child.exitCode !== null) return;
      const count = Number(env.QUERY_COUNT || "1");
      const queries = Array.from({ length: count }, (_, index) => `probe-${index}`);
      child.stdin.write(`${JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "search",
          arguments: { queries, timeout: Number(env.SEARCH_TIMEOUT || "10000") },
        },
      })}\n`);
    }, 20);
  });
  return { child, done };
}

async function exercise(scenario) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "g-search-cookie-"));
  fs.chmodSync(cwd, 0o755);
  const seeds = scenario.seeds(cwd);
  for (const seed of seeds) writeSeed(seed);
  const roots = [cwd, os.tmpdir(), "/var/tmp"];
  const alreadyPresent = new Set(readableSessionLeaks(roots));
  // Reading the seed above updates its access time. Arm the read signal again
  // so the file is removed only after the browser loads it.
  for (const seed of seeds) {
    if (!fs.existsSync(seed)) continue;
    fs.utimesSync(seed, 1, Date.now() / 1000);
  }

  const { child, done } = runSearch(cwd, scenario.env);
  try {
    await Promise.all(seeds.map((seed) => unlinkAfterRead(seed, child)));
    const code = await done;
    const leaks = readableSessionLeaks(roots).filter((leak) => !alreadyPresent.has(leak));
    assert.deepEqual(
      leaks,
      [],
      `another local user could read saved browser session cookies after ${scenario.name} (exit ${code}): ${leaks.join(", ")}`
    );
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
    }
    fs.rmSync(cwd, { recursive: true, force: true });
  }
}

test("permission oracle: another local user can read a mode 0644 file and not a mode 0600 file", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "g-search-oracle-"));
  fs.chmodSync(dir, 0o755);
  try {
    const openFile = path.join(dir, "open.txt");
    const closedFile = path.join(dir, "closed.txt");
    fs.writeFileSync(openFile, "visible", { mode: 0o644 });
    fs.chmodSync(openFile, 0o644);
    fs.writeFileSync(closedFile, "hidden", { mode: 0o600 });
    fs.chmodSync(closedFile, 0o600);
    assert.equal(otherUserCanRead(openFile), true);
    assert.equal(otherUserCanRead(closedFile), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("default search tool leaves session cookies readable by another local user", async () => {
  await exercise({
    name: "search tool",
    env: { SCENARIO: "tool", QUERY_COUNT: "2", SEARCH_TIMEOUT: "8000" },
    seeds: (cwd) => [
      path.join(cwd, "browser-state-0.json"),
      path.join(cwd, "browser-state-1.json"),
    ],
  });
});

test("direct googleSearch default state file leaves session cookies readable by another local user", async () => {
  await exercise({
    name: "googleSearch",
    env: { SCENARIO: "direct", SEARCH_TIMEOUT: "8000" },
    seeds: (cwd) => [path.join(cwd, "browser-state.json")],
  });
});

test("browser-state save creates a directory another local user can read the session from", async () => {
  await exercise({
    name: "new state directory",
    env: {
      SCENARIO: "direct",
      SEARCH_TIMEOUT: "8000",
      STATE_FILE: "new-state-dir/browser-state.json",
    },
    seeds: (cwd) => [path.join(cwd, "new-state-dir", "browser-state.json")],
  });
});

before(async () => {
  installHosts();
  await startBlackhole();
});

after(() => {
  stopBlackhole();
  try {
    removeHosts();
  } catch {
    // Restored on the next successful cleanup.
  }
});
