// Makes the Glint core (core/build/glint-core.wasm) the renderer core of a
// Deno, Node or Bun process that loads Sandom from its npm package:
//
//   import "@sandom/glint/install-core";
//   import { createSandomDOM } from "sandom/dom";
//
// Sandom's loader (Sandom's src/wasm/renderer-core-binary.js) compiles the
// renderer core once for a realm, when its module evaluates. It compiles
// the bytes that the realm seeds before then, else the file that its core
// specifier names. An import map does not reach the modules of an npm
// package, so this module seeds the bytes of the Glint core and of Sandom's
// URL parser. Import it before any module of sandom. A page, and a program
// that loads Sandom through an import map, map Sandom's core specifier to
// the Glint core or to the player core instead.
import { readFileSync } from "node:fs";

globalThis[Symbol.for("sandom.rendererCoreBytes")] = readFileSync(new URL("../core/build/glint-core.wasm", import.meta.url));
globalThis[Symbol.for("sandom.urlParserBytes")] = readFileSync(
  new URL("../vendor/ada-url.wasm", import.meta.resolve("sandom/src/package-assets.js")),
);

// The loader ignores the seed when a module of sandom loaded it first.
const { getRendererCoreModule } = await import("sandom/src/wasm/renderer-core-binary.js");
if (!WebAssembly.Module.exports(getRendererCoreModule()).some(({ name }) => name === "remote_raster_clip_open")) {
  throw new Error("Sandom compiled a renderer core without the Glint parts before @sandom/glint/install-core ran: import it before any module of sandom");
}
