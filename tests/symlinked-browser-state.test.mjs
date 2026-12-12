/**
 * Spec for browser-state writes that follow symbolic links.
 *
 * These tests fail while a search can replace a file outside the working
 * directory by writing the fixed state or fingerprint path. They pass when
 * those writes refuse to follow a symlink, including one that replaces a
 * regular file after any path check and before the write.
 *
 * Run:
 *   npm run build
 *   npx playwright install chromium
 *   node --test tests/symlinked-browser-state.test.mjs
 */
import { createRequire, registerHooks } from "node:module";
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";

// searchGoogle.js imports isDebugMode from the server entrypoint, and loading
// that entrypoint also starts stdio and re-enters searchGoogle before its
// exports exist. Serve only the flag the tool reads. The expression is the
// one in src/index.ts. These tests call searchGoogle with the same argument
// object the server passes to the tool handler.
registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith("/build/index.js")) {
      return {
        format: "module",
        source:
          'export const isDebugMode = process.argv.includes("--debug");\n',
        shortCircuit: true,
      };
    }
    return nextLoad(url, context);
  },
});

const require = createRequire(import.meta.url);
const fs = require("node:fs");

const ORIGINAL = "original-target-contents-do-not-replace\n";
const STORAGE = '{"cookies":[],"origins":[]}\n';
const INSIDE = "placeholder-inside-directory\n";

const realWriteFileSync = fs.writeFileSync;
const realWriteFile = fs.promises.writeFile;
const realOpenSync = fs.openSync;
const realOpen = fs.promises.open;

let armed = null;
let planting = false;

function maybePlant(target) {
  if (!armed || planting) return;
  if (typeof target !== "string" && !(target instanceof URL)) return;
  if (path.resolve(target) !== armed.linkPath) return;
  planting = true;
  try {
    let alreadyLink = false;
    try {
      alreadyLink = fs.lstatSync(armed.linkPath).isSymbolicLink();
    } catch {
      alreadyLink = false;
    }
    if (!alreadyLink) {
      try {
        fs.unlinkSync(armed.linkPath);
      } catch {
        // The path may not exist yet. The symlink is created below.
      }
      fs.symlinkSync(armed.victimPath, armed.linkPath);
    }
  } finally {
    planting = false;
  }
}

fs.writeFileSync = function writeFileSyncHook(target, data, options) {
  maybePlant(target);
  return realWriteFileSync(target, data, options);
};
fs.promises.writeFile = function writeFileHook(target, data, options) {
  maybePlant(target);
  return realWriteFile(target, data, options);
};
fs.openSync = function openSyncHook(target, flags, mode) {
  maybePlant(target);
  return realOpenSync(target, flags, mode);
};
fs.promises.open = function openHook(target, flags, mode) {
  maybePlant(target);
  return realOpen(target, flags, mode);
};

function armRace(linkPath, victimPath) {
  armed = {
    linkPath: path.resolve(linkPath),
    victimPath,
  };
}

function disarm() {
  armed = null;
}

const browsers = [];
let pageMode = "error";

const playwright = await import("playwright");
const realLaunch = playwright.chromium.launch.bind(playwright.chromium);
playwright.chromium.launch = async function launchHook(options) {
  if (options && options.headless === false) {
    throw new Error("refusing headed browser relaunch in this test");
  }
  const browser = await realLaunch(options);
  browsers.push(browser);
  const realNewContext = browser.newContext.bind(browser);
  browser.newContext = async function newContextHook(contextOptions) {
    const context = await realNewContext(contextOptions);
    const realNewPage = context.newPage.bind(context);
    context.newPage = async function newPageHook() {
      const page = await realNewPage();
      if (pageMode === "error") {
        page.goto = async () => {
          throw new Error("navigation failed");
        };
      } else {
        const safeUrl = "https://www.google.com/search?q=test";
        page.goto = async () => ({ url: () => safeUrl });
        page.url = () => safeUrl;
        page.$ = async () => ({ click: async () => {} });
        page.keyboard = {
          type: async () => {},
          press: async () => {},
        };
        page.waitForTimeout = async () => {};
        page.waitForLoadState = async () => {};
        page.waitForSelector = async () => {};
        page.waitForNavigation = async () => {};
        page.$$eval = async () => [
          {
            title: "Example",
            link: "https://example.com/result",
            snippet: "snippet",
          },
        ];
      }
      return page;
    };
    return context;
  };
  return browser;
};

const { searchGoogle } = await import("../build/tools/searchGoogle.js");
const { googleSearch, multiGoogleSearch } = await import(
  "../build/services/googleSearch.js"
);

const fsEsm = await import("node:fs");
if (fsEsm.writeFileSync !== fs.writeFileSync) {
  throw new Error("product writes would bypass the symlink race hook");
}

async function closeBrowsers() {
  while (browsers.length > 0) {
    const browser = browsers.pop();
    try {
      await browser.close();
    } catch {
      // The search already closed this browser.
    }
  }
}

function writeTarget(outside, name, contents) {
  const file = path.join(outside, name);
  fs.writeFileSync(file, contents, { mode: 0o600 });
  return file;
}

function linkTo(workspace, name, victim) {
  const linkPath = path.join(workspace, name);
  fs.symlinkSync(victim, linkPath);
  return linkPath;
}

function assertUntouched(file, contents) {
  const actual = fs.readFileSync(file, "utf8");
  assert.equal(
    actual,
    contents,
    `file outside the working directory was replaced: ${JSON.stringify(actual.slice(0, 120))}`
  );
}

async function withWorkspace(fn) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "gsearch-symlink-"));
  const workspace = path.join(root, "cwd");
  const outside = path.join(root, "outside");
  fs.mkdirSync(workspace);
  fs.mkdirSync(outside, { mode: 0o700 });
  const previous = process.cwd();
  process.chdir(workspace);
  try {
    await fn({ workspace, outside });
  } finally {
    disarm();
    process.chdir(previous);
    await closeBrowsers();
    fs.rmSync(root, { recursive: true, force: true });
  }
}

describe("symlinked browser state writes", { concurrency: false }, () => {
  test(
    "search does not replace a file through browser-state-0-fingerprint.json on a failed search",
    { timeout: 120_000 },
    async () => {
      pageMode = "error";
      await withWorkspace(async ({ workspace, outside }) => {
        const first = writeTarget(outside, "first", ORIGINAL);
        const second = writeTarget(outside, "second", ORIGINAL);
        linkTo(workspace, "browser-state-0-fingerprint.json", first);
        linkTo(workspace, "browser-state-1-fingerprint.json", second);

        const response = await searchGoogle({
          queries: ["alpha", "beta"],
          timeout: 5000,
        });

        assert.equal(response.content[0].type, "text");
        assertUntouched(first, ORIGINAL);
        assertUntouched(second, ORIGINAL);
      });
    }
  );

  test(
    "search does not replace a file through browser-state-0-fingerprint.json after a completed search",
    { timeout: 120_000 },
    async () => {
      pageMode = "success";
      await withWorkspace(async ({ workspace, outside }) => {
        const victim = writeTarget(outside, "startup", ORIGINAL);
        linkTo(workspace, "browser-state-0-fingerprint.json", victim);

        const response = await searchGoogle({
          queries: ["alpha"],
          timeout: 5000,
        });

        assert.equal(response.content[0].type, "text");
        assertUntouched(victim, ORIGINAL);
      });
    }
  );

  test(
    "search does not replace a storage-state file through browser-state-0.json on a failed search",
    { timeout: 120_000 },
    async () => {
      pageMode = "error";
      await withWorkspace(async ({ workspace, outside }) => {
        const victim = writeTarget(outside, "state", STORAGE);
        linkTo(workspace, "browser-state-0.json", victim);

        const response = await searchGoogle({
          queries: ["alpha"],
          timeout: 5000,
        });

        assert.equal(response.content[0].type, "text");
        assertUntouched(victim, STORAGE);
      });
    }
  );

  test(
    "search does not replace a storage-state file through browser-state-0.json after a completed search",
    { timeout: 120_000 },
    async () => {
      pageMode = "success";
      await withWorkspace(async ({ workspace, outside }) => {
        const victim = writeTarget(outside, "state", STORAGE);
        linkTo(workspace, "browser-state-0.json", victim);

        const response = await searchGoogle({
          queries: ["alpha"],
          timeout: 5000,
        });

        assert.equal(response.content[0].type, "text");
        assertUntouched(victim, STORAGE);
      });
    }
  );

  test(
    "googleSearch does not follow symlinks at the default state and fingerprint names",
    { timeout: 120_000 },
    async () => {
      pageMode = "error";
      await withWorkspace(async ({ workspace, outside }) => {
        const state = writeTarget(outside, "state", STORAGE);
        const fingerprint = writeTarget(outside, "fingerprint", ORIGINAL);
        linkTo(workspace, "browser-state.json", state);
        linkTo(workspace, "browser-state-fingerprint.json", fingerprint);

        const response = await googleSearch("alpha", { timeout: 5000 });

        assert.equal(response.query, "alpha");
        assertUntouched(state, STORAGE);
        assertUntouched(fingerprint, ORIGINAL);
      });
    }
  );

  test(
    "a fingerprint symlink that appears between the path check and the write is not followed",
    { timeout: 120_000 },
    async () => {
      pageMode = "error";
      await withWorkspace(async ({ workspace, outside }) => {
        const victim = writeTarget(outside, "startup", ORIGINAL);
        const linkPath = path.join(workspace, "browser-state-0-fingerprint.json");
        realWriteFileSync(linkPath, INSIDE);
        assert.equal(fs.lstatSync(linkPath).isSymbolicLink(), false);
        armRace(linkPath, victim);

        const response = await searchGoogle({
          queries: ["alpha"],
          timeout: 5000,
        });

        assert.equal(response.content[0].type, "text");
        assertUntouched(victim, ORIGINAL);
      });
    }
  );

  test(
    "a storage-state symlink that appears between the path check and the write is not followed",
    { timeout: 120_000 },
    async () => {
      pageMode = "error";
      await withWorkspace(async ({ workspace, outside }) => {
        const victim = writeTarget(outside, "state", STORAGE);
        const linkPath = path.join(workspace, "browser-state-0.json");
        realWriteFileSync(linkPath, STORAGE);
        assert.equal(fs.lstatSync(linkPath).isSymbolicLink(), false);
        armRace(linkPath, victim);

        const response = await searchGoogle({
          queries: ["alpha"],
          timeout: 5000,
        });

        assert.equal(response.content[0].type, "text");
        assertUntouched(victim, STORAGE);
      });
    }
  );

  test(
    "multiGoogleSearch does not follow a symlink at the derived fingerprint path",
    { timeout: 120_000 },
    async () => {
      pageMode = "error";
      await withWorkspace(async ({ workspace, outside }) => {
        const victim = writeTarget(outside, "derived", ORIGINAL);
        linkTo(workspace, "custom-fingerprint.json-0", victim);

        const results = await multiGoogleSearch(["alpha"], {
          timeout: 5000,
          stateFile: "./custom.json",
        });

        assert.equal(results.length, 1);
        assertUntouched(victim, ORIGINAL);
      });
    }
  );

  test(
    "noSaveState does not write through a fingerprint symlink",
    { timeout: 120_000 },
    async () => {
      pageMode = "error";
      await withWorkspace(async ({ workspace, outside }) => {
        const victim = writeTarget(outside, "startup", ORIGINAL);
        const linkPath = linkTo(
          workspace,
          "browser-state-0-fingerprint.json",
          victim
        );

        const response = await searchGoogle({
          queries: ["alpha"],
          timeout: 5000,
          noSaveState: true,
        });

        assert.equal(response.content[0].type, "text");
        assert.equal(fs.lstatSync(linkPath).isSymbolicLink(), true);
        assertUntouched(victim, ORIGINAL);
      });
    }
  );

  test(
    "a storage-state symlink to contents the context cannot load is left unchanged",
    { timeout: 120_000 },
    async () => {
      pageMode = "error";
      await withWorkspace(async ({ workspace, outside }) => {
        const victim = writeTarget(outside, "startup", ORIGINAL);
        linkTo(workspace, "browser-state-0.json", victim);

        try {
          await searchGoogle({ queries: ["alpha"], timeout: 5000 });
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          if (message.includes("Executable doesn't exist")) throw error;
        }

        assertUntouched(victim, ORIGINAL);
      });
    }
  );
});
