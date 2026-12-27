// Makes the Glint core (core/build/glint-core.wasm) the renderer core of a
// Deno, Node or Bun process that loads Sandom from its npm package:
//
//   import "@sandom/glint/install-core";
//   import { createSandomDOM } from "sandom/dom";
//
// Sandom compiles its renderer core once in a process, when the first
// module that needs it loads (Sandom's entry `sandom/renderer-core`). An
// import map does not reach the modules of an npm package, so this module
// gives Sandom the bytes of the Glint core. Import it before any module of
// sandom. A page, and a program that loads Sandom through an import map,
// map Sandom's core specifier to the Glint core or to the player core
// instead.
import { readFileSync } from "node:fs";
import { useRendererCore } from "sandom/renderer-core";

const module = await useRendererCore(readFileSync(new URL("../core/build/glint-core.wasm", import.meta.url)));
if (!WebAssembly.Module.exports(module).some(({ name }) => name === "remote_raster_clip_open")) {
  throw new Error("core/build/glint-core.wasm has no export remote_raster_clip_open: build the Glint core again (deno task core)");
}
