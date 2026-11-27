// Builds the Glint core (core/build/glint-core.wasm): Sandom's renderer
// core sources, from the sibling checkout of Sandom, with the Glint parts
// of core/glint-core.manifest.json after Sandom's renderer components.
// Sandom's build (core/tools/build-dom-wasm.js) composes them into one
// module. It writes no file of Sandom, and it fails when a generated file
// of Sandom is stale.
//
//   deno task core         writes core/build/glint-core.wasm and
//                          core/build/glint-core.digests.json
//   deno task core:check   fails when they differ from a new build
import { buildRendererCore } from "sandom/core/tools/build-dom-wasm.js";

const usage = "Usage: deno run --allow-read --allow-write tools/build-core.js [--check]";
if (Deno.args.length > 1 || Deno.args.some((argument) => argument !== "--check")) throw new Error(usage);
await buildRendererCore({
  check: Deno.args.includes("--check"),
  extension: new URL("../core/glint-core.manifest.json", import.meta.url),
});
