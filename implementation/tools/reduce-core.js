// Reduces the Glint core (core/build/glint-core.wasm) to the exports that a
// set of JavaScript modules name, for a page that loads only those modules:
// Sandom's reduction of its renderer core (Sandom's tools/reduce-core.js),
// applied to the Glint core. A bundler passes the source text of each
// module of the page's bundle, Sandom's and Glint's. The reduced core keeps
// each function export whose name occurs as an identifier in a source, each
// export that is not a function, and the code that they reach; its custom
// section "sandom.omitted-exports" lists the removed exports, and Sandom's
// loader gives each of them a function that throws and names it. The
// page's import map then names the reduced core for Sandom's core
// specifier (sandom/renderer-core.wasm in an npm install).
//
// binaryen is the caller's instance of the npm package binaryen (version 123
// or later), so that the Glint package does not depend on it:
//
//   import binaryen from "npm:binaryen@123";
//   import { GLINT_CORE_URL, reduceGlintCore } from "@sandom/glint/reduce-core";
//   const coreBytes = await Deno.readFile(GLINT_CORE_URL);
//   const reduced = reduceGlintCore({ binaryen, coreBytes, moduleSources });
import { OMITTED_EXPORTS_SECTION, reduceRendererCore } from "sandom/reduce-core";

export { OMITTED_EXPORTS_SECTION };

// The file of the Glint core.
export const GLINT_CORE_URL = new URL("../core/build/glint-core.wasm", import.meta.url);

// The exports of the Glint parts start with this prefix.
const GLINT_EXPORT = /\bremote_raster_\w+/;

// Returns { bytes, keptFunctionExports, omittedExports }, as Sandom's
// reduceRendererCore does. The sources must name a Glint export: else the
// reduction removes every Glint part, and the page needs Sandom's core.
export function reduceGlintCore({ binaryen, coreBytes, moduleSources }) {
  if (Array.isArray(moduleSources) && !moduleSources.some((source) => GLINT_EXPORT.test(source))) {
    throw new Error("No module source names a Glint export: pass the source of each Glint module of the page, such as raster-clip-player.js");
  }
  return reduceRendererCore({ binaryen, coreBytes, moduleSources });
}
