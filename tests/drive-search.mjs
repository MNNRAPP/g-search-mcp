/**
 * Child process for the session-cookie tests.
 * Sets a typical umask, then runs the product entry point named by SCENARIO.
 */
process.umask(0o022);

const scenario = process.env.SCENARIO;
const timeout = Number(process.env.SEARCH_TIMEOUT || "10000");

try {
  if (scenario === "tool") {
    const { searchGoogle } = await import("../build/tools/searchGoogle.js");
    const count = Number(process.env.QUERY_COUNT || "1");
    const queries = Array.from({ length: count }, (_, index) => `probe-${index}`);
    await searchGoogle({ queries, timeout });
  } else if (scenario === "direct") {
    const { googleSearch } = await import("../build/services/googleSearch.js");
    const options = { timeout };
    if (process.env.STATE_FILE) {
      options.stateFile = process.env.STATE_FILE;
    }
    await googleSearch(process.env.SEARCH_QUERY || "probe", options);
  } else {
    throw new Error(`Unknown SCENARIO ${scenario}`);
  }
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`DRIVER_ERROR ${message}`);
}

process.exit(0);
