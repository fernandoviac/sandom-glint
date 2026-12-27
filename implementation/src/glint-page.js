// The page of the `dom` capability presented over Glint
// (docs/specifications/remote-raster-stream.md), the JavaScript twin of
// the Rust library's Glint presentation (rust/src/page.rs, which Iris's
// iris-serve serves). The page collaborator
// (createDomSwarmCapability in sandom-mothership-capability's src/page.js)
// is the same for every presentation; this module only presents its
// document: the document renders raster plans without a GPU, each Glint
// client draws them, and the controlling client's viewport and input
// reach the document, whose input runs the module dispatches to the
// drone's listeners.
//
//   const capability = await createDomSwarmCapability(document);
//   const glint = serveDomPageOverGlint(document, { port: 8796 });
//   // glint window ws://127.0.0.1:8796/
//
// The first controller's Size lays the page out and starts its render
// surface: from then on each change of the document renders a frame. A
// shared session: each client receives the frames of its render target; a
// later client is a viewer until it takes control
// (src/raster-stream-server.js). Each viewer viewport other than the
// controller's is a render target with a render surface of its own over the
// same document; the controller's surface is the primary one, whose
// viewport the document's script reads.
import { createRenderSurface, createSandomDOM } from "sandom/dom";
import { sharedDomCore } from "sandom/dom-wasm/core";
import { serveWorkerInput } from "sandom";
import { createRemoteRasterServer } from "./raster-stream-server.js";

// The clock options of the document and its render surface
// (Sandom's src/dom/document-clock.js).
const CLOCK_OPTIONS = ["now", "requestFrame", "cancelFrame"];

// Presents `document` to Glint clients that the embedder attaches. `clock`
// ({ now, requestFrame, cancelFrame }) is the frame clock of the document
// and its render surface, or null for the host's real clock.
// `editingPlatform` ("mac", "windows" or "linux") is the page's editing
// platform; by default the host's. `core` is the DOM core of the document:
// Sandom's shared core by default, or the `core` of the Sandom runtime
// that made the document. `onInput()`,
// when given, runs after each input record of the controller reached the
// document. Returns `attach(socket)`, which serves one open WebSocket until
// it closes; `viewed`, which resolves once the first controller's viewport
// laid the page out and its first frame went out; `surface()`, the render
// surface from then on; `session`, the clients and the controller; and
// `shutdown()`.
export function presentDomPageOverGlint(document, { clock = null, onInput = null, editingPlatform = undefined, core = sharedDomCore } = {}) {
  if (clock !== null && CLOCK_OPTIONS.some((name) => typeof clock[name] !== "function")) {
    throw new TypeError(`presentDomPageOverGlint: clock has the functions ${CLOCK_OPTIONS.join(", ")}, or is null for the real clock`);
  }
  const clockOptions = clock === null ? {} : Object.fromEntries(CLOCK_OPTIONS.map((name) => [name, clock[name]]));
  const dom = createSandomDOM({ document, ...clockOptions, ...(editingPlatform === undefined ? {} : { editingPlatform }) });
  const root = document.documentElement;
  if (root === null) throw new Error("presentDomPageOverGlint: the document has no document element to render");
  // The render surfaces of the render targets other than the controller's,
  // by key.
  const targets = new Map();
  let surface = null;
  const raster = createRemoteRasterServer({
    core,
    onTargets(viewports) {
      for (const [key, target] of targets) {
        if (viewports.some((viewport) => viewport.key === key)) continue;
        targets.delete(key);
        target.shutdown();
      }
      for (const viewport of viewports) {
        if (targets.has(viewport.key)) continue;
        // A viewport of its own: the DOM's viewport is the controller's,
        // and Sandom's createRenderSurface gives a surface its own.
        const target = createRenderSurface(root, {
          viewportWidth: viewport.width,
          viewportHeight: viewport.height,
          deviceScale: viewport.deviceScale,
          graphicsBackend: "plan",
          onRasterPlan: raster.onRasterPlanOf(viewport.key),
          ...clockOptions,
        });
        targets.set(viewport.key, target);
        target.renderNow().then(() => {
          if (targets.get(viewport.key) === target) target.start();
        });
      }
    },
  });
  const view = serveWorkerInput(raster.port, (size) => {
    surface = dom.createRenderSurface(root, {
      viewportWidth: size.width,
      viewportHeight: size.height,
      deviceScale: size.deviceScale,
      graphicsBackend: "plan",
      onRasterPlan: raster.onRasterPlan,
      ...clockOptions,
    });
    return { backend: dom, root, surface };
  }, onInput);
  const viewed = view.then(async () => {
    await surface.renderNow();
    surface.start();
  });
  return Object.freeze({
    attach: (socket) => raster.attach(socket),
    viewed,
    surface: () => surface,
    get session() {
      return raster.session;
    },
    async shutdown() {
      for (const target of targets.values()) await target.shutdown();
      targets.clear();
      await surface?.shutdown();
    },
  });
}

// `presentDomPageOverGlint` on ws://hostname:port/ (port 0 takes a free
// port). Returns its result with `url` and the HTTP server's `shutdown()`.
export function serveDomPageOverGlint(document, { hostname = "127.0.0.1", port = 0, onListen = () => {}, ...presentation } = {}) {
  const page = presentDomPageOverGlint(document, presentation);
  const http = Deno.serve({ port, hostname, onListen }, (request) => {
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
      return new Response(`The dom capability's page: connect a Glint client, for example glint window ws://${hostname}:${http.addr.port}/\n`,
        { status: 426, headers: { "content-type": "text/plain; charset=utf-8" } });
    }
    const { socket, response } = Deno.upgradeWebSocket(request);
    socket.addEventListener("open", () => page.attach(socket));
    return response;
  });
  return Object.freeze({
    ...page,
    get session() {
      return page.session;
    },
    url: `ws://${hostname}:${http.addr.port}/`,
    async shutdown() {
      await http.shutdown();
      await page.shutdown();
    },
  });
}
