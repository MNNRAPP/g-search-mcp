/**
 * Spec for the search tool's missing bounds.
 *
 * A tools/call for "search" must reject, before Playwright launches a browser
 * or writes a state file, when any of these is true:
 * - queries has more than MAX_QUERIES entries
 * - any query is longer than MAX_QUERY_LENGTH characters
 * - timeout is greater than MAX_TIMEOUT_MS (five minutes)
 *
 * A call inside those bounds must still run every query, must pass each page
 * navigation a timeout no larger than the caller's timeout and no larger than
 * MAX_TIMEOUT_MS, and must keep at most MAX_CONCURRENCY pages open at once.
 *
 * The browser is stubbed at chromium.launch. The stub records launch, page,
 * and navigation-timeout arguments and does not start Chromium. Playwright
 * 1.51.1 uses that navigation timeout as the deadline for page.goto
 * (playwright-core lib/server/frames.js and lib/server/timeoutSettings.js).
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { chromium } from "playwright";

const MAX_QUERIES = 10;
const MAX_QUERY_LENGTH = 2000;
const MAX_TIMEOUT_MS = 5 * 60 * 1000;
const MAX_CONCURRENCY = 3;
const NAVIGATION_HOLD_MS = 500;

const originalLaunch = chromium.launch;

let workDir = "";
let previousCwd = "";
let client;
let launchCount = 0;
let pagesOpened = 0;
let maxInFlight = 0;
let inFlight = 0;
let gotoTimeouts = [];

function stateFiles(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((name) => name.startsWith("browser-state") || name.includes("fingerprint"))
    .sort();
}

function installStub(blockLaunch) {
  launchCount = 0;
  pagesOpened = 0;
  maxInFlight = 0;
  inFlight = 0;
  gotoTimeouts = [];

  chromium.launch = async () => {
    launchCount += 1;
    if (blockLaunch) {
      throw new Error("LAUNCH_INVOKED");
    }
    return {
      async newContext() {
        return {
          async addInitScript() {},
          async newPage() {
            pagesOpened += 1;
            inFlight += 1;
            if (inFlight > maxInFlight) maxInFlight = inFlight;
            return {
              async addInitScript() {},
              async goto(_url, options) {
                const timeout = options?.timeout;
                gotoTimeouts.push(typeof timeout === "number" ? timeout : Number.NaN);
                try {
                  await new Promise((resolve) => setTimeout(resolve, NAVIGATION_HOLD_MS));
                } finally {
                  inFlight -= 1;
                }
                throw new Error("navigation stub");
              },
              url() {
                return "https://www.google.com/";
              },
              async close() {},
            };
          },
          async close() {},
          async storageState() {},
        };
      },
      async close() {},
    };
  };
}

async function callSearch(args) {
  const argumentsValue = JSON.parse(JSON.stringify(args));
  return client.callTool({ name: "search", arguments: argumentsValue });
}

async function assertRejectedBeforeBrowser(args) {
  installStub(true);
  const beforeFiles = stateFiles(workDir);
  let thrown;
  try {
    await callSearch(args);
  } catch (error) {
    thrown = error;
  }
  assert.ok(thrown instanceof Error, "expected the tool call to be rejected");
  assert.equal(
    launchCount,
    0,
    `browser launched before the call was rejected (${thrown.message})`
  );
  assert.equal(pagesOpened, 0, "a browser page was opened before rejection");
  assert.doesNotMatch(thrown.message, /LAUNCH_INVOKED/);
  assert.deepEqual(
    stateFiles(workDir),
    beforeFiles,
    "a state file was created before the call was rejected"
  );
}

describe("search tool bounds", { concurrency: 1 }, () => {
  before(async () => {
    previousCwd = process.cwd();
    workDir = fs.mkdtempSync(path.join(os.tmpdir(), "g-search-bounds-"));
    process.chdir(workDir);
    process.stdin.pause();

    installStub(true);
    const { createServer } = await import("../build/server.js");
    const server = createServer();
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    client = new Client(
      { name: "unbounded-search-test", version: "0.0.0" },
      { capabilities: {} }
    );
    await client.connect(clientTransport);

    await new Promise((resolve) => setTimeout(resolve, 20));
    process.stdin.pause();
    process.stdin.removeAllListeners("data");
  });

  after(async () => {
    chromium.launch = originalLaunch;
    if (client) await client.close();
    process.chdir(previousCwd);
    fs.rmSync(workDir, { recursive: true, force: true });
  });

  test("rejects an empty query list before launching a browser", async () => {
    await assertRejectedBeforeBrowser({ queries: [] });
  });

  test("rejects a non-array queries value before launching a browser", async () => {
    await assertRejectedBeforeBrowser({ queries: "not-an-array" });
  });

  test("rejects more than 10 queries before launching a browser", async () => {
    const queries = Array.from({ length: MAX_QUERIES + 1 }, (_unused, index) => `q${index}`);
    await assertRejectedBeforeBrowser({ queries, timeout: 60000 });
  });

  test("rejects thousands of queries before launching a browser", async () => {
    const queries = Array.from({ length: 1000 }, (_unused, index) => `q${index}`);
    await assertRejectedBeforeBrowser({
      queries,
      timeout: 60 * 60 * 1000,
      debug: true,
    });
  });

  test("rejects an oversized query string before launching a browser", async () => {
    await assertRejectedBeforeBrowser({
      queries: ["a".repeat(MAX_QUERY_LENGTH + 1)],
      timeout: 60000,
    });
  });

  test("rejects a timeout longer than five minutes before launching a browser", async () => {
    await assertRejectedBeforeBrowser({
      queries: ["bounded query"],
      timeout: MAX_TIMEOUT_MS + 1,
    });
  });

  test("rejects an hour-long timeout even when debug is set", async () => {
    await assertRejectedBeforeBrowser({
      queries: ["bounded query"],
      timeout: 60 * 60 * 1000,
      debug: true,
    });
  });

  test("accepts the documented two-minute timeout for a single query", async () => {
    installStub(false);
    const timeout = 120000;
    await callSearch({
      queries: ["machine learning"],
      timeout,
      noSaveState: true,
    });
    assert.equal(launchCount, 1);
    assert.equal(pagesOpened, 1);
    assert.equal(gotoTimeouts.length, 1);
    assert.ok(gotoTimeouts[0] > 0);
    assert.ok(gotoTimeouts[0] <= timeout);
    assert.ok(gotoTimeouts[0] <= MAX_TIMEOUT_MS);
    assert.deepEqual(stateFiles(workDir), []);
  });

  test("accepts ten queries of the maximum length and a five-minute timeout", async () => {
    installStub(false);
    const queries = Array.from({ length: MAX_QUERIES }, () => "b".repeat(MAX_QUERY_LENGTH));
    await callSearch({
      queries,
      timeout: MAX_TIMEOUT_MS,
      noSaveState: true,
    });
    assert.equal(launchCount, 1);
    assert.equal(pagesOpened, MAX_QUERIES);
    assert.equal(gotoTimeouts.length, MAX_QUERIES);
    for (const timeout of gotoTimeouts) {
      assert.ok(timeout > 0);
      assert.ok(timeout <= MAX_TIMEOUT_MS);
    }
    assert.deepEqual(stateFiles(workDir), []);
  });

  test("does not open every allowed query's page at once", async () => {
    installStub(false);
    const queries = Array.from({ length: MAX_QUERIES }, (_unused, index) => `term ${index}`);
    await callSearch({
      queries,
      timeout: 60000,
      noSaveState: true,
    });
    assert.equal(pagesOpened, MAX_QUERIES);
    assert.ok(
      maxInFlight <= MAX_CONCURRENCY,
      `opened ${maxInFlight} pages at once; at most ${MAX_CONCURRENCY} may be in flight`
    );
    assert.deepEqual(stateFiles(workDir), []);
  });
});
