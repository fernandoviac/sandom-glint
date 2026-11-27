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
// shared session: each client receives the frames; a later client is a
// viewer until it takes control (src/raster-stream-server.js).
import { createSandomDOM } from "sandom/src/dom/dom.js";
import { serveWorkerInput } from "sandom/src/dom/worker-input.js";
import { createRemoteRasterServer } from "./raster-stream-server.js";

// The clock options of the document and its render surface
// (Sandom's src/dom/document-clock.js).
const CLOCK_OPTIONS = ["now", "requestFrame", "cancelFrame"];

// Presents `document` to Glint clients that the embedder attaches. `clock`
// ({ now, requestFrame, cancelFrame }) is the frame clock of the document
// and its render surface, or null for the host's real clock. `onInput()`,
// when given, runs after each input record of the controller reached the
// document. Returns `attach(socket)`, which serves one open WebSocket until
// it closes; `viewed`, which resolves once the first controller's viewport
// laid the page out and its first frame went out; `surface()`, the render
// surface from then on; `session`, the clients and the controller; and
// `shutdown()`.
export function presentDomPageOverGlint(document, { clock = null, onInput = null } = {}) {
  if (clock !== null && CLOCK_OPTIONS.some((name) => typeof clock[name] !== "function")) {
    throw new TypeError(`presentDomPageOverGlint: clock has the functions ${CLOCK_OPTIONS.join(", ")}, or is null for the real clock`);
  }
  const clockOptions = clock === null ? {} : Object.fromEntries(CLOCK_OPTIONS.map((name) => [name, clock[name]]));
  const dom = createSandomDOM({ document, ...clockOptions });
  const root = document.documentElement;
  if (root === null) throw new Error("presentDomPageOverGlint: the document has no document element to render");
  const raster = createRemoteRasterServer({ core: document._domCore });
  let surface = null;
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
