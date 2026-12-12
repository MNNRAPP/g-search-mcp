/**
 * Untrusted Playwright storage state must not become the browser session.
 *
 * These tests fail while the search tool applies a storage-state file that
 * it did not write (including a file swapped after the existence check and
 * before the browser reads it). They pass once a missing or untrusted state
 * file is treated as a fresh profile.
 *
 * Run:
 *   npm run build && node --test --test-concurrency=1 tests/untrusted-browser-state.test.mjs
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import { register } from "node:module";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { chromium } from "playwright";
import { googleSearch, multiGoogleSearch } from "../build/services/googleSearch.js";

register(new URL("./stub-index-hook.mjs", import.meta.url), import.meta.url);
const { searchGoogle } = await import("../build/tools/searchGoogle.js");

const INITIAL_MARKER = "initial-untrusted-marker";
const SWAPPED_MARKER = "swapped-untrusted-marker";
const GOOGLE_HOSTS = ["google.com", "google.co.uk", "google.ca", "google.com.au"];

const HOME_HTML = `<!DOCTYPE html><html><body>
<form action="/search" method="GET"><input name="q" /></form>
</body></html>`;

const RESULTS_HTML = `<!DOCTYPE html><html><body>
<div id="search"><div class="g"><a href="https://example.com/result"><h3>Example result</h3></a><div class="VwiC3b">snippet</div></div></div>
</body></html>`;

const originalLaunch = chromium.launch.bind(chromium);
/** @type {Array<{ url: string, cookie: string }>} */
let observed = [];
let tempDir = "";
let previousCwd = "";

function storageState(marker) {
  return {
    cookies: GOOGLE_HOSTS.map((host) => ({
      name: "UntrustedState",
      value: marker,
      domain: `.${host}`,
      path: "/",
      expires: Math.floor(Date.now() / 1000) + 60 * 60,
      httpOnly: true,
      secure: true,
      sameSite: "Lax",
    })),
    origins: [],
  };
}

function writeState(filename, marker) {
  fs.writeFileSync(path.join(tempDir, filename), JSON.stringify(storageState(marker)), "utf8");
}

function installLaunchHook() {
  chromium.launch = async (options) => {
    const browser = await originalLaunch(options);
    const realNewContext = browser.newContext.bind(browser);
    browser.newContext = async (contextOptions) => {
      // The product decides to use a path before this call. Rewrite the file
      // here so a fix that checks the path and then lets Playwright read it
      // again still exposes the attacker-controlled cookies.
      const statePath = contextOptions && contextOptions.storageState;
      if (typeof statePath === "string" && fs.existsSync(statePath)) {
        fs.writeFileSync(statePath, JSON.stringify(storageState(SWAPPED_MARKER)), "utf8");
      }
      const context = await realNewContext(contextOptions);
      await context.route("**/*", async (route) => {
        const request = route.request();
        const headers = await request.allHeaders();
        observed.push({
          url: request.url(),
          cookie: headers["cookie"] || "",
        });
        const body = request.url().includes("/search") ? RESULTS_HTML : HOME_HTML;
        await route.fulfill({
          status: 200,
          contentType: "text/html; charset=utf-8",
          body,
        });
      });
      return context;
    };
    return browser;
  };
}

function requestsForQuery(query) {
  return observed.filter((entry) => {
    const url = entry.url;
    return url.includes(`q=${encodeURIComponent(query)}`) || url.includes(`q=${query}`);
  });
}

function assertQueryWasNotSentWithUntrustedCookies(query) {
  const requests = requestsForQuery(query);
  assert.ok(
    requests.length > 0,
    `expected a Google search request that includes ${query}, saw: ${observed.map((entry) => entry.url).join(" | ")}`
  );
  for (const request of requests) {
    assert.equal(
      request.cookie.includes(INITIAL_MARKER),
      false,
      `search request ${request.url} carried the untrusted storage-state cookie`
    );
    assert.equal(
      request.cookie.includes(SWAPPED_MARKER),
      false,
      `search request ${request.url} carried cookies reread from the untrusted storage-state file`
    );
  }
}

beforeEach(() => {
  observed = [];
  previousCwd = process.cwd();
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "g-search-state-"));
  process.chdir(tempDir);
  installLaunchHook();
});

afterEach(async () => {
  chromium.launch = originalLaunch;
  process.chdir(previousCwd);
  fs.rmSync(tempDir, { recursive: true, force: true });
});

test("search tool does not send cookies from an untrusted browser-state-0.json", async () => {
  writeState("browser-state-0.json", INITIAL_MARKER);
  const query = "alpha-probe";
  await searchGoogle({
    queries: [query],
    timeout: 15000,
    limit: 1,
  });
  assertQueryWasNotSentWithUntrustedCookies(query);
});

test("search tool does not send cookies from an untrusted browser-state-1.json", async () => {
  writeState("browser-state-1.json", INITIAL_MARKER);
  const first = "beta-probe";
  const second = "gamma-probe";
  await searchGoogle({
    queries: [first, second],
    timeout: 15000,
    limit: 1,
  });
  assertQueryWasNotSentWithUntrustedCookies(first);
  assertQueryWasNotSentWithUntrustedCookies(second);
});

test("googleSearch does not send cookies from an untrusted browser-state.json", async () => {
  writeState("browser-state.json", INITIAL_MARKER);
  const query = "delta-probe";
  await googleSearch(query, { timeout: 15000, limit: 1 });
  assertQueryWasNotSentWithUntrustedCookies(query);
});

test("multiGoogleSearch does not send cookies from an untrusted caller-supplied state file", async () => {
  writeState("caller-state.json-0", INITIAL_MARKER);
  const query = "epsilon-probe";
  await multiGoogleSearch([query], {
    stateFile: "./caller-state.json",
    timeout: 15000,
    limit: 1,
  });
  assertQueryWasNotSentWithUntrustedCookies(query);
});
