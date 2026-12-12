/**
 * searchGoogle.js imports ../index.js, and index.js starts the stdio server.
 * Resolve that one import to a stub so tests can call the tool without
 * connecting a transport. Every other module loads normally.
 */
export async function resolve(specifier, context, nextResolve) {
  if (
    specifier === "../index.js" &&
    context.parentURL &&
    context.parentURL.includes("/build/tools/searchGoogle.js")
  ) {
    return {
      url: new URL("./index-stub.mjs", import.meta.url).href,
      shortCircuit: true,
    };
  }
  return nextResolve(specifier, context);
}
