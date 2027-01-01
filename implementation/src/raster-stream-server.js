// The server of a Glint stream (docs/specifications/remote-raster-stream.md,
// the Glint stream format). A render surface on a machine without a GPU
// gives each prepared frame to `onRasterPlan`; the server copies the six
// plan-input streams into one renderer core endpoint for each client and
// sends them, with the fonts, SVG paths and images they read, over each
// client's WebSocket.
//
//   const server = createRemoteRasterServer({ core: sharedDomCore });
//   const view = serveWorkerInput(server.port, (size) => {
//     const surface = backend.createRenderSurface(root, { onRasterPlan: server.onRasterPlan, ... });
//     return { backend, root, surface };
//   });
//   server.attach(socket);   // for each client
//
// A shared session: every attached client receives the frames of its
// render target. One client is the controller: its Size and Input messages
// reach the document. The other clients are viewers. Each viewer's Size
// makes a render target of its viewport, up to RENDER_TARGETS with the
// controller's (docs/specification.md, "Shared sessions"): `onTargets`
// receives the viewports of the targets other than the controller's, and
// the caller renders each one with `onRasterPlanOf(key)`. Each client holds every grant of the
// specification's "Grants" table. A viewer's Take control message makes it
// the controller at once; its Request control message asks the controller,
// whose Control answer decides. When the controller leaves, the client that
// attached first among the others becomes the controller. Each change sends
// every client a Session state message with its role, the client count and
// its grants.
//
// `core` is the renderer core of the served document. `port` is the
// worker-side port of the worker input protocol (Sandom's src/dom/worker-input.js):
// the controller's Size and Input messages arrive on it as the page's
// messages, and each message posted to it goes to every client as a
// Document state message.
//
// The renderer core makes every decision about a message. This module
// copies bytes, runs the codec, moves messages and keeps the roles.
import { paintEnumValue } from "sandom/paint";
import { glintConstant } from "./glint-constants.js";
import { createCanvasData } from "./raster-canvas.js";
import { carriedImageFile, SAMPLE_IMAGE_FILE } from "./raster-image-file.js";
import { remoteRasterError } from "./raster-stream-error.js";
import { readInputRecord, writeDocumentStateRecord } from "./raster-records.js";

const STREAMS = ["commands", "glyphs", "scrollTable", "gradientStops", "scrollbarRows", "resourceRequests"];
const KIND = Object.freeze(Object.fromEntries(
  ["KEYFRAME", "DELTA", "ACKNOWLEDGE", "INPUT", "SIZE", "DOCUMENT_STATE", "HELLO", "TAKE_CONTROL", "REQUEST_CONTROL",
    "CONTROL_ANSWER", "FOLDER_SHARED", "FOLDER_CLOSED", "FOLDER_ANSWER"]
    .map((name) => [name, glintConstant(`REMOTE_RASTER_KIND_${name}`)]),
));
// The grants of each client: every grant of the specification's table
// whose channel this server has. It has no shared folders: a client's
// Folder shared or Folder closed gets one Refused that names Folder read.
const GRANTS = ["TAKE_CONTROL", "REQUEST_CONTROL", "INPUT", "PASTE", "COPY_OUT", "SEE_PARTICIPANTS"]
  .reduce((bits, name) => bits | (1 << glintConstant(`REMOTE_RASTER_GRANT_${name}`)), 0);
const IMAGE_KIND = Object.freeze({
  decoded: glintConstant("REMOTE_RASTER_IMAGE_DECODED"),
  glyphBitmap: glintConstant("REMOTE_RASTER_IMAGE_GLYPH_BITMAP"),
});

// The codecs this server compresses with, by codec bit. A browser has no
// synchronous compressor: a server there compresses with the identity
// codec only, which a clip recorder offers (src/raster-clip.js).
const zlib = globalThis.Deno !== undefined || globalThis.process?.versions?.node !== undefined
  ? (await import("node:zlib")).default
  : null;
const COMPRESS = new Map([
  [glintConstant("REMOTE_RASTER_CODEC_NONE"), (bytes) => bytes.slice()],
  ...(zlib === null ? [] : [
    [glintConstant("REMOTE_RASTER_CODEC_ZSTD"), (bytes) => zlib.zstdCompressSync(bytes)],
    [glintConstant("REMOTE_RASTER_CODEC_DEFLATE_RAW"), (bytes) => zlib.deflateRawSync(bytes)],
  ]),
]);
// The codec bits that this host compresses: the core chooses among them.
const WRITTEN = [...COMPRESS.keys()].reduce((bits, codec) => bits | codec, 0);
const CAPACITY = glintConstant("REMOTE_RASTER_ERROR_CAPACITY");
// The streams that the core writes again without the draws far from the
// viewport: the commands, the glyphs and the resource requests.
const CULLED_STREAMS = [0, 1, 5];
// The streams that this choice reads: those, and the scroll table.
const CULL_INPUTS = [0, 1, 2, 5];
const ENTRY = Object.freeze(Object.fromEntries(["DECODED", "GLYPH_BITMAP", "CANVAS", "CLIENT_DRAWN", "NO_RASTER", "CANVAS_COMMANDS"]
  .map((name) => [name, glintConstant(`REMOTE_RASTER_ENTRY_${name}`)])));

// The entry kind of a host image entry, as remote_raster_image_present
// reads it. A 2D canvas, and a canvas without a context, give their
// command list (Sandom's paintSource.recordCommands(); the blank list for
// a canvas without a context); a WebGPU canvas has its pixels only in a
// GPU texture. An image whose Canvas data the host sends (a 2D canvas's
// command list or an SVG image's document drawing) is CANVAS_COMMANDS.
function entryKind(entry, item) {
  if (item !== null) return ENTRY.CANVAS_COMMANDS;
  if (entry.kind === "canvas") return typeof entry.recordCommands === "function" ? ENTRY.CANVAS_COMMANDS : ENTRY.CANVAS;
  if (entry.kind === "color-glyph-cache-page") return ENTRY.CLIENT_DRAWN;
  if (entry.svg?.density === null) return ENTRY.NO_RASTER;
  return entry.glyphBox ? ENTRY.GLYPH_BITMAP : ENTRY.DECODED;
}

// The writer of the frames of one renderer core: the endpoints of its
// clients, the copy of a frame's streams and drawn images, and the
// resource messages of each frame. `canvasData` is the server's Canvas
// data (src/raster-canvas.js); `tokenOf(owner)` the server's token of an
// image entry or a Canvas data item, which the core's ledgers compare.
//
// The font files of a document drawing go once for each connection, as
// Canvas data of data kind 0 that the drawing names: a writer of drawings
// (`nested`) keeps the files of each drawing, and of the drawings that it
// holds, on its item (`fonts`), and the writer of the connection sends
// them before the drawing.
function createFrameWriter(core, canvasData, tokenOf, nested = false) {
  const memory = () => new Uint8Array(core.memory.buffer);

  // One client: its endpoint state and the operations on it.
  function createClient(socket) {
    const state = core.exports.remote_raster_endpoint_create();
    core.exports.remote_raster_connection_start(state);
    const check = (value, operation) => {
      if (value < 0 || value === 0 && operation.endsWith("input")) throw remoteRasterError(core.exports, state, operation);
      return value;
    };
    const message = (length, operation) => {
      check(length, operation);
      const pointer = core.exports.remote_raster_message_pointer(state);
      return memory().slice(pointer, pointer + length);
    };
    const client = {
      socket,
      state,
      check,
      message,
      // The codec's compressor, after the client's Hello.
      compress: null,
      // The client's newest viewport, from its Size message.
      size: null,
      // The key of the client's render target ("primary" for the
      // controller's), or null before it has one.
      target: null,
      // The last state message this client received, as JSON.
      sentState: null,
      // The client received the Refused message of Folder read.
      folderRefused: false,
      send: (bytes) => socket.send(bytes),
      // Compresses the payload of the pending message and finishes it.
      finish(operation) {
        const pointer = core.exports.remote_raster_payload_pointer(state);
        const compressed = client.compress(memory().subarray(pointer, pointer + core.exports.remote_raster_payload_length(state)));
        const target = check(core.exports.remote_raster_compressed_input(state, compressed.length), "compressed input");
        memory().set(compressed, target);
        return message(core.exports.remote_raster_finish(state), operation);
      },
    };
    return client;
  }

  // The images that the command stream at `address` draws. The frame's
  // image map holds every image of the runtime, the canvases of other
  // documents included; the commands name the images that the frame draws.
  // The client prepares the raster plan.
  function drawnImages([address, length]) {
    const count = core.exports.frame_command_image_resources(address, length);
    if (count === -2) throw new RangeError(`The frame's ${length} command bytes hold an unknown or truncated command`);
    if (count < 0) throw new RangeError(`The frame's ${length} command bytes: the list of drawn image resources could not grow`);
    return Array.from({ length: count }, (_, ordinal) => core.exports.raster_plan_image_resource(ordinal) >>> 0);
  }

  // Drops the draws far from the visible rectangle `visible` from
  // `streams`. Returns 1 when it dropped a draw, else 0.
  function cull(streams, visible) {
    for (const stream of CULL_INPUTS) {
      const target = core.exports.remote_raster_cull_input(stream, streams[stream].length);
      if (target === 0) throw new RangeError(`The Glint core could not allocate ${streams[stream].length} bytes for the ${STREAMS[stream]} of a frame`);
      memory().set(streams[stream], target);
    }
    const culled = core.exports.remote_raster_cull(visible.x, visible.y, visible.width, visible.height);
    if (culled < 0) throw new RangeError(`The Glint core could not allocate the part near the viewport of a frame with ${streams[0].length} command bytes and ${streams[1].length} glyph bytes`);
    if (culled === 1) {
      for (const stream of CULLED_STREAMS) {
        const at = core.exports.remote_raster_culled_pointer(stream);
        streams[stream] = memory().slice(at, at + core.exports.remote_raster_culled_length(stream));
      }
    }
    return culled;
  }

  // The copy of `frame` that the writer sends: its six streams, its
  // configuration, and each image that its plan draws as [image index,
  // entry, Canvas data item or null]. A 2D canvas is its command list as
  // the frame drew it; a canvas with a side of 0 draws nothing. An SVG
  // image is its drawing (`frame.drawings`, which the recorder returned
  // for the image's drawing frame).
  //
  // The core drops the draws far from the viewport
  // (core/remote-raster-cull.watpart): `hidden` is the images that only
  // those draw, as [image index, entry kind]. A document drawing keeps each
  // draw: its frame shows the whole image.
  function capture(frame) {
    // The commands' address is read before any copy: an allocation can
    // grow the memory and detach the frame's views.
    const commands = [frame.commands.byteOffset, frame.commands.byteLength];
    const streams = STREAMS.map((name) => frame[name].slice());
    const culled = nested ? 0 : cull(streams, frame.configuration.visibleRectangle);
    const imageIndices = drawnImages(culled === 1 ? [core.exports.remote_raster_culled_pointer(0), streams[0].length] : commands);
    const hidden = [];
    if (culled === 1) {
      const kept = new Set(imageIndices);
      for (const imageIndex of drawnImages(commands)) {
        const entry = frame.images.get(imageIndex);
        if (kept.has(imageIndex) || entry === undefined || core.exports.remote_raster_image_client_drawn(imageIndex) === 1) continue;
        hidden.push([imageIndex, frame.drawings.has(imageIndex) ? ENTRY.CANVAS_COMMANDS : entryKind(entry, null)]);
      }
    }
    const images = [];
    for (const imageIndex of imageIndices) {
      if (core.exports.remote_raster_image_client_drawn(imageIndex) === 1) continue;
      const entry = frame.images.get(imageIndex);
      if (entry === undefined) throw new Error(`The raster plan draws image ${imageIndex}, which the frame's image map lacks`);
      const drawing = frame.drawings.get(imageIndex);
      if (drawing !== undefined) {
        images.push([imageIndex, entry, drawing]);
        continue;
      }
      if (entry.svg !== undefined && entry.descriptor === undefined) {
        throw new Error(`The raster plan draws the SVG image ${entry.svg.locator} at image ${imageIndex}, and the frame ` +
          "gives no drawing of it: give this server's onRasterPlan to the render surface, and return its value from a " +
          "function that wraps it");
      }
      if (entryKind(entry, null) === ENTRY.CANVAS_COMMANDS) {
        const snapshot = entry.recordCommands();
        if (snapshot !== null) images.push([imageIndex, entry, canvasData.item(snapshot, `The 2D canvas at image ${imageIndex}`)]);
        continue;
      }
      images.push([imageIndex, entry, null]);
    }
    return { streams, configuration: frame.configuration, images, hidden };
  }

  // Copies the streams of `captured` into `client`'s endpoint as its
  // pending frame. Returns whether the frame leaves now.
  function submit(client, captured) {
    for (let stream = 0; stream < STREAMS.length; stream++) {
      const bytes = captured.streams[stream];
      const target = client.check(core.exports.remote_raster_stream_input(client.state, stream, bytes.length), "stream input");
      memory().set(bytes, target);
    }
    return client.check(core.exports.remote_raster_frame_ready(client.state), "frame ready") === 1;
  }

  // Sends `client` the resources of `captured`, then its frame.
  function sendFrame(client, captured) {
    sendResources(client, captured);
    const kind = core.exports.remote_raster_frame_encode(client.state);
    if (kind < 0) {
      const tooLong = core.exports.remote_raster_error_code(client.state) === CAPACITY;
      throw remoteRasterError(core.exports, client.state, tooLong
        ? "frame encode: the frame has more letters near the viewport than a client can hold (161,319); letters in an element with a filter all count"
        : "frame encode");
    }
    if (kind !== KIND.KEYFRAME && kind !== KIND.DELTA) throw new Error(`remote_raster_frame_encode wrote message kind ${kind}`);
    client.send(client.finish("frame"));
    return kind;
  }

  // The core's ledger selects each resource the client lacks; this host
  // supplies the image pixels, which only it holds.
  function sendResources(client, { configuration, images, hidden }) {
    const { state, check } = client;
    const background = configuration.background;
    const visible = configuration.visibleRectangle;
    const configurationLength = check(core.exports.remote_raster_configuration(state,
      configuration.width, configuration.height, configuration.deviceScale, configuration.renderMode,
      visible.x, visible.y, visible.width, visible.height,
      background.r, background.g, background.b, background.a,
      configuration.textThickening.lightInk, configuration.textThickening.darkInk,
      configuration.page.index, configuration.page.count), "configuration");
    if (configurationLength > 0) client.send(client.message(configurationLength, "configuration"));
    core.exports.remote_raster_resources_begin(state);
    while (check(core.exports.remote_raster_next_font(state) + 1, "font") > 0) {
      client.send(client.finish("font"));
      // A drawing names a new font file as Canvas data.
      const length = core.exports.remote_raster_drawing_font_file_length(state);
      if (length > 0) {
        const at = core.exports.remote_raster_drawing_font_file(state);
        client.fonts.push(canvasData.fontFile(memory().slice(at, at + length)));
      }
    }
    for (let length; (length = check(core.exports.remote_raster_next_variation(state), "variation")) > 0;) {
      client.send(client.message(length, "variation"));
    }
    while (check(core.exports.remote_raster_next_glyphs(state) + 1, "glyphs") > 0) client.send(client.finish("glyphs"));
    while (check(core.exports.remote_raster_next_color_glyph(state) + 1, "color glyph") > 0) client.send(client.finish("color glyph"));
    while (check(core.exports.remote_raster_next_path(state) + 1, "path") > 0) client.send(client.finish("path"));
    // The images and canvases leave in increasing kind, then the
    // connection's index of each (remote_raster_image_number), not in the
    // order of the engine's image slots. A canvas and a drawing hold an
    // index of kind 0.
    const drawn = images.map(([imageIndex, entry, item]) => {
      const kind = entryKind(entry, item);
      const numbered = kind === ENTRY.CANVAS_COMMANDS ? ENTRY.DECODED : kind;
      const order = numbered <= ENTRY.GLYPH_BITMAP
        ? numbered * 0x10000 + check(core.exports.remote_raster_image_number(state, imageIndex, numbered), "image number")
        : -1;
      return { imageIndex, entry, item, kind, order };
    }).sort((left, right) => left.order - right.order);
    for (const { imageIndex, entry, item, kind } of drawn) {
      // The token of a canvas or a drawing follows its Canvas data item.
      if (check(core.exports.remote_raster_image_present(state, imageIndex, tokenOf(item ?? entry), kind), "image") === 1) {
        if (item === null) sendImage(client, imageIndex, entry);
        else sendCanvas(client, imageIndex, item);
      }
    }
    // The client keeps the images that a scroll can show again.
    for (const [imageIndex, kind] of hidden) core.exports.remote_raster_image_retain(state, imageIndex, kind);
    // The color picker planes that the frame paints, rasterized by the core.
    while (check(core.exports.remote_raster_next_plane(state) + 1, "plane image") > 0) client.send(client.finish("image"));
    for (let length; (length = core.exports.remote_raster_next_release(state)) !== -1;) {
      client.send(client.message(length, "image release"));
    }
  }

  // Writes `identity` (32 bytes) as the scratch identity of the client's
  // endpoint.
  function setIdentity(client, identity) {
    memory().set(identity, core.exports.remote_raster_canvas_identity_pointer(client.state));
  }

  // Sends `client` each Canvas data of `item` that it does not hold: the
  // data that the item names first, in their order, then the item
  // (docs/resources.md, "Order of the Canvas data").
  function sendCanvasData(client, item) {
    // The font files of a drawing: the connection's writer sends them; a
    // writer of drawings gives them to the drawing that it writes.
    if (nested) client.fonts.push(...item.fonts ?? []);
    else for (const font of item.fonts ?? []) sendCanvasData(client, font);
    for (const dependency of item.dependencies) sendCanvasData(client, dependency);
    setIdentity(client, canvasData.identity(item));
    if (core.exports.remote_raster_canvas_held(client.state, item.kind) === 1) return;
    const payload = canvasData.payload(item);
    const target = client.check(core.exports.remote_raster_canvas_data(client.state, item.kind, payload.length), "canvas data input");
    memory().set(payload, target);
    client.send(client.finish("canvas data"));
  }

  // The 2D canvas or the drawing at `imageIndex`: the Canvas data of its
  // command list or its document drawing `item`, then its Canvas message.
  function sendCanvas(client, imageIndex, item) {
    sendCanvasData(client, item);
    setIdentity(client, canvasData.identity(item));
    client.send(client.message(core.exports.remote_raster_canvas(client.state, imageIndex), "canvas"));
  }

  function sendImage(client, imageIndex, entry) {
    const descriptor = entry.descriptor;
    if (descriptor === undefined) {
      throw new Error(`Image ${imageIndex} of kind ${entry.kind} has no pixel descriptor that a remote raster client can draw`);
    }
    const file = carriedImageFile(entry);
    if (file !== null) {
      const target = client.check(core.exports.remote_raster_image(client.state, imageIndex, IMAGE_KIND.decoded,
        entry.contentsOpaque === true ? 1 : 0, 0, 0, 0, 0, 0, descriptor.width, descriptor.height, 0,
        0, SAMPLE_IMAGE_FILE, 0, 0, 0, 0, 0, 0, 0, file.byteLength), "image input");
      memory().set(file, target);
      client.send(client.finish("image"));
      return;
    }
    const pixels = new Uint8Array(descriptor.pixels.buffer, descriptor.pixels.byteOffset, descriptor.pixels.byteLength);
    const encoding = descriptor.colorEncoding;
    const box = entry.glyphBox ?? [0, 0, 0, 0, 0];
    const target = client.check(core.exports.remote_raster_image(client.state, imageIndex,
      entry.glyphBox ? IMAGE_KIND.glyphBitmap : IMAGE_KIND.decoded, entry.contentsOpaque === true ? 1 : 0,
      box[0], box[1], box[2], box[3], box[4],
      descriptor.width, descriptor.height, descriptor.rowStride,
      paintEnumValue("layout", descriptor.channelLayout), paintEnumValue("sample", descriptor.sampleType), descriptor.bitsPerSample,
      paintEnumValue("alpha", descriptor.alphaMode), paintEnumValue("transfer", encoding.transferFunction), paintEnumValue("primaries", encoding.primaries),
      encoding.transferFunction === "gamma" ? encoding.transferFunctionParameters : NaN,
      encoding.referenceWhiteLuminance,
      descriptor.sampleType === "float16" && descriptor.canvasToneMapping === "standard" ? 1 : 0,
      pixels.byteLength), "image input");
    memory().set(pixels, target);
    client.send(client.finish("image"));
  }

  // The document drawing of the drawing frame `frame` (docs/resources.md,
  // "Document drawing (data kind 3)"): the messages of the frame on an
  // endpoint of its own, which the core starts with codec none.
  function drawing(frame) {
    const captured = capture(frame);
    const messages = [];
    const client = createClient({ send: (bytes) => messages.push(bytes) });
    client.fonts = [];
    try {
      core.exports.remote_raster_drawing_start(client.state);
      client.compress = COMPRESS.get(core.exports.remote_raster_codec(client.state));
      if (!submit(client, captured)) throw new Error(`The drawing frame of ${frame.drawing.source} waits on its own endpoint`);
      const kind = sendFrame(client, captured);
      if (kind !== KIND.KEYFRAME) throw new Error(`The drawing frame of ${frame.drawing.source} is message kind ${kind}, not a Keyframe`);
    } finally {
      core.exports.remote_raster_endpoint_destroy(client.state);
    }
    const payload = new Uint8Array(messages.reduce((sum, message) => sum + message.length, 0));
    let at = 0;
    for (const message of messages) {
      payload.set(message, at);
      at += message.length;
    }
    return canvasData.drawing(payload, [...new Set(client.fonts)]);
  }

  return Object.freeze({ createClient, capture, submit, sendFrame, drawing });
}

// The identity of a Canvas data payload: its SHA-256, which the renderer
// core `core` computes.
function identifyWith(core) {
  return (payload) => {
    const at = core.exports.abi_malloc(payload.length + 32);
    if (at === 0) throw new RangeError(`The Glint core could not allocate ${payload.length + 32} bytes for the identity of Canvas data`);
    try {
      const memory = new Uint8Array(core.memory.buffer);
      memory.set(payload, at);
      core.exports.remote_raster_sha256(at, payload.length, at + payload.length);
      return new Uint8Array(core.memory.buffer).slice(at + payload.length, at + payload.length + 32);
    } finally {
      core.exports.abi_free(at);
    }
  };
}

// The writer of the drawing frames of each core of the SVG image
// runtimes, by its memory, and the tokens of their image entries.
const drawingWriters = new WeakMap();
const drawingTokens = new WeakMap();
let nextDrawingToken = 1;
const drawingTokenOf = (owner) => {
  let token = drawingTokens.get(owner);
  if (token === undefined) drawingTokens.set(owner, token = nextDrawingToken++);
  return token;
};

// The document drawing of the drawing frame `frame` (Sandom's frame of an
// SVG image's document, whose `drawing` is not null): the Canvas data item
// that a server sends for the image (docs/resources.md, "Document drawing
// (data kind 3)"). The drawing depends on the frame alone, so a host that
// gives its frames to the recorder of the moment gives each drawing frame
// to this function, also when it has no recorder.
export function recordDocumentDrawing(frame) {
  if (frame.drawing === null || frame.drawing === undefined) {
    throw new TypeError("recordDocumentDrawing takes a drawing frame of Sandom, whose `drawing` names an image document");
  }
  let writer = drawingWriters.get(frame.memory);
  if (writer === undefined) {
    const core = { exports: frame.exports, memory: frame.memory };
    writer = createFrameWriter(core, createCanvasData(identifyWith(core)), drawingTokenOf, true);
    drawingWriters.set(frame.memory, writer);
  }
  return writer.drawing(frame);
}

// Each client's endpoint numbers the fonts in the order its frames use
// them, so that the messages of a frame do not depend on the fonts that
// the engine registered before.
// The most render targets of a document, the controller's included.
export const RENDER_TARGETS = 4;
// The key of a viewport: its CSS size rounded to whole pixels, and its
// device scale. The controller's target has the key "primary".
const PRIMARY = "primary";
const keyOf = (size) => `${Math.round(size.width)}x${Math.round(size.height)}@${size.deviceScale}`;

export function createRemoteRasterServer({ core, onTargets = () => {} }) {
  if (!(core?.memory instanceof WebAssembly.Memory) || typeof core.exports?.remote_raster_endpoint_create !== "function") {
    throw new TypeError("createRemoteRasterServer takes the renderer core of the served document as `core`");
  }
  // The attached clients, in the order they attached.
  const clients = [];
  let controller = null;
  // The open requests for control, by number: the client that asks.
  const requests = new Map();
  let lastRequest = 0;
  // The newest frame of each render target (createFrameWriter's capture),
  // by key. A client that attaches later starts with its target's.
  const latest = new Map();
  // The render targets other than the controller's: [{ key, size }], in the
  // order of their first client.
  let others = [];
  // A token for each host image entry and Canvas data item, which the
  // core's ledgers compare.
  const entryTokens = new WeakMap();
  let nextEntryToken = 1;
  const tokenOf = (owner) => {
    let token = entryTokens.get(owner);
    if (token === undefined) entryTokens.set(owner, token = nextEntryToken++);
    return token;
  };
  let failure = null;
  const memory = () => new Uint8Array(core.memory.buffer);
  // The Canvas data of the frames' 2D canvases and SVG images, shared by
  // the clients (src/raster-canvas.js); the core computes each identity.
  const canvasData = createCanvasData(identifyWith(core));
  const writer = createFrameWriter(core, canvasData, tokenOf);
  // The worker input port: `onmessage` is the document's listener. The
  // document posts its state after each frame; a client receives a state
  // only when it differs from the last state that client received.
  const port = {
    onmessage: null,
    postMessage(record) {
      const key = record.kind === "state" ? JSON.stringify(record) : null;
      for (const client of clients) {
        if (client.compress === null || (key !== null && client.sentState === key)) continue;
        if (key !== null) client.sentState = key;
        client.send(writeDocumentStateRecord(core, client.state, record));
      }
    },
    close() {
      for (const client of [...clients]) client.socket.close();
    },
  };
  const createClient = (socket) => writer.createClient(socket);
  const latestOf = (client) => latest.get(client.target ?? PRIMARY) ?? null;
  const submitLatest = (client) => writer.submit(client, latestOf(client));

  // The target of `client` among `others`: the controller's for the
  // controller, a client without a Size and a viewport equal to the
  // controller's; else its own, else the one of the nearest width.
  function targetOf(client) {
    if (client === controller || client.size === null) return PRIMARY;
    const key = keyOf(client.size);
    if (controller?.size && key === keyOf(controller.size)) return PRIMARY;
    if (others.some((target) => target.key === key)) return key;
    let best = PRIMARY;
    let distance = Math.abs((controller?.size?.width ?? Infinity) - client.size.width);
    for (const target of others) {
      const candidate = Math.abs(target.size.width - client.size.width);
      if (candidate < distance) [best, distance] = [target.key, candidate];
    }
    return best;
  }

  // Recomputes the render targets after a change of a viewport, of the
  // controller or of the clients. `onTargets` receives a new set; a client
  // whose target changed receives its Session state and that target's
  // newest frame.
  function retarget() {
    const next = [];
    for (const client of clients) {
      if (client === controller || client.size === null) continue;
      const key = keyOf(client.size);
      if (controller?.size && key === keyOf(controller.size)) continue;
      if (!next.some((target) => target.key === key) && next.length < RENDER_TARGETS - 1) next.push({ key, size: client.size });
    }
    const changed = next.map(({ key }) => key).join() !== others.map(({ key }) => key).join();
    others = next;
    for (const key of [...latest.keys()]) if (key !== PRIMARY && !others.some((target) => target.key === key)) latest.delete(key);
    if (changed) onTargets(others.map(({ key, size }) => ({ key, width: size.width, height: size.height, deviceScale: size.deviceScale })));
    const moved = [];
    for (const client of clients) {
      const target = targetOf(client);
      if (client.target !== target) {
        client.target = target;
        moved.push(client);
      }
    }
    if (moved.length > 0) announceRoles();
    for (const client of moved) if (latestOf(client) !== null && submitLatest(client)) sendFrame(client);
  }

  // A drawing frame (`frame.drawing`, the frame of an SVG image's
  // document) returns its document drawing, which Sandom gives the frames
  // that draw the image (`frame.drawings`). Another frame is the
  // document's newest frame, which each client receives.
  function onRasterPlan(frame) {
    if (frame.drawing !== null) return recordDocumentDrawing(frame);
    if (frame.memory !== core.memory) {
      throw new Error("A remote raster server serves the frames of its own renderer core; this frame comes from another");
    }
    deliverFrame(PRIMARY, frame);
  }

  // The frame of the render target `key`: each client of that target
  // receives it.
  function deliverFrame(key, frame) {
    if (key !== PRIMARY && !others.some((target) => target.key === key)) return;
    latest.set(key, writer.capture(frame));
    for (const client of [...clients]) {
      if ((client.target ?? PRIMARY) === key && submitLatest(client)) sendFrame(client);
    }
  }

  // The onRasterPlan of the render surface of target `key`.
  function onRasterPlanOf(key) {
    return (frame) => {
      if (frame.drawing !== null) return recordDocumentDrawing(frame);
      if (frame.memory !== core.memory) {
        throw new Error("A remote raster server serves the frames of its own renderer core; this frame comes from another");
      }
      deliverFrame(key, frame);
    };
  }

  // Sends `client` the resources of the newest frame, then the frame. A
  // failure closes that client's connection and throws to the caller: the
  // render that prepared the frame, or the receipt of a message.
  function sendFrame(client) {
    if (client.compress === null || core.exports.remote_raster_frame_sendable(client.state) !== 1) return;
    try {
      writer.sendFrame(client, latestOf(client));
    } catch (error) {
      failure ??= error;
      client.socket.close(4000, String(error.message).slice(0, 120));
      throw error;
    }
  }

  // Sends each client that finished its Hello its Session state: its role,
  // the client count and its grants.
  function announceRoles() {
    for (const client of clients) {
      if (client.compress === null) continue;
      const target = (client.target ?? PRIMARY) === PRIMARY ? controller?.size : others.find(({ key }) => key === client.target)?.size;
      const viewport = target ?? { width: 0, height: 0 };
      const message = core.exports.remote_raster_session_state(client.state, client === controller ? 1 : 0, clients.length, GRANTS, 0,
        viewport.width, viewport.height);
      client.send(client.message(message, "session state"));
    }
  }

  // `client` becomes the controller: the document lays out at its viewport.
  // The open requests for control end.
  function giveControl(client) {
    controller = client;
    requests.clear();
    if (client.size !== null) deliverToPort(client.size);
    retarget();
    announceRoles();
  }

  function receive(client, data) {
    const { state, check } = client;
    const bytes = new Uint8Array(data);
    const target = check(core.exports.remote_raster_input(state, bytes.length), "message input");
    memory().set(bytes, target);
    const kind = check(core.exports.remote_raster_receive(state, bytes.length), "receive");
    if (kind === KIND.HELLO) {
      // The client's Hello names the codecs it decompresses; the server
      // answers with its choice and the roles, then sends the newest frame.
      const codec = check(core.exports.remote_raster_codec_choose(state, WRITTEN), "codec");
      client.compress = COMPRESS.get(codec);
      client.send(client.message(core.exports.remote_raster_hello(state, core.exports.remote_raster_codec(state)), "hello"));
      announceRoles();
      if (latestOf(client) !== null && submitLatest(client)) sendFrame(client);
      return;
    }
    if (kind === KIND.ACKNOWLEDGE) {
      if (check(core.exports.remote_raster_acknowledged(state, core.exports.remote_raster_field(state, 0)), "acknowledge") === 1) {
        sendFrame(client);
      }
      return;
    }
    if (kind === KIND.SIZE) {
      client.size = {
        kind: "size",
        width: core.exports.remote_raster_field(state, 0),
        height: core.exports.remote_raster_field(state, 1),
        deviceScale: core.exports.remote_raster_field(state, 2),
      };
      // The controller's viewport reaches the document; a viewer's makes or
      // changes its render target.
      if (client === controller) deliverToPort(client.size);
      retarget();
      return;
    }
    if (kind === KIND.INPUT) {
      // A viewer's input does not reach the document.
      const record = readInputRecord(core, state);
      if (client === controller) deliverToPort(record);
      return;
    }
    if (kind === KIND.TAKE_CONTROL) {
      if (client !== controller) giveControl(client);
      return;
    }
    if (kind === KIND.REQUEST_CONTROL) {
      if (client === controller) return;
      if (controller === null) {
        giveControl(client);
        return;
      }
      // A later request of the same client replaces its open one.
      for (const [number, requester] of requests) if (requester === client) requests.delete(number);
      const number = ++lastRequest;
      requests.set(number, client);
      controller.send(controller.message(core.exports.remote_raster_control_request(controller.state, number), "control request"));
      return;
    }
    if (kind === KIND.CONTROL_ANSWER) {
      const number = core.exports.remote_raster_field(state, 0);
      const requester = requests.get(number);
      // An answer of a client that is not the controller, or to an ended
      // request, changes nothing.
      if (client !== controller || requester === undefined) return;
      requests.delete(number);
      if (core.exports.remote_raster_field(state, 1) === 1) giveControl(requester);
      return;
    }
    if (kind === KIND.FOLDER_SHARED || kind === KIND.FOLDER_CLOSED) {
      if (client.folderRefused) return;
      client.folderRefused = true;
      client.send(client.message(core.exports.remote_raster_refused(state, glintConstant("REMOTE_RASTER_GRANT_FOLDER_READ")), "refused"));
      return;
    }
    // This server sends no Folder request: an answer changes nothing.
    if (kind === KIND.FOLDER_ANSWER) return;
    throw new Error(`A Glint client sent message kind ${kind}, which only a server sends`);
  }

  function deliverToPort(data) {
    if (typeof port.onmessage !== "function") {
      throw new Error(`The remote raster server received a ${data.kind} message before a document served its port`);
    }
    port.onmessage({ data });
  }

  function detach(client) {
    const index = clients.indexOf(client);
    if (index < 0) return;
    clients.splice(index, 1);
    core.exports.remote_raster_endpoint_destroy(client.state);
    for (const [number, requester] of requests) if (requester === client) requests.delete(number);
    if (client === controller) {
      controller = null;
      requests.clear();
      if (clients.length > 0) {
        giveControl(clients[0]);
        return;
      }
    }
    retarget();
    announceRoles();
  }

  return Object.freeze({
    onRasterPlan,
    onRasterPlanOf,
    port,
    // Serves `webSocket`, an open WebSocket, until it closes. The first
    // client of an empty session is the controller; a later one is a viewer.
    // `framesInFlight` (1 to 16, 16 by default) is the most frames sent
    // before an Acknowledge; a clip recorder takes 1.
    attach(webSocket, { framesInFlight = 16 } = {}) {
      const client = createClient(webSocket);
      if (core.exports.remote_raster_frames_in_flight_set(client.state, framesInFlight) !== 1) {
        throw new RangeError(`A Glint server sends 1 to 16 frames before an Acknowledge; ${framesInFlight} is not`);
      }
      clients.push(client);
      if (controller === null) controller = client;
      webSocket.binaryType = "arraybuffer";
      webSocket.addEventListener("message", (event) => {
        try {
          receive(client, event.data);
        } catch (error) {
          failure = error;
          webSocket.close(4000, String(error.message).slice(0, 120));
          throw error;
        }
      });
      webSocket.addEventListener("close", () => detach(client));
    },
    // The next frame that the client of `webSocket` receives is a
    // Keyframe (a clip recorder's keyframe point).
    requireKeyframe(webSocket) {
      const client = clients.find((candidate) => candidate.socket === webSocket);
      if (client === undefined) throw new Error("requireKeyframe names a WebSocket that is not attached to this Glint server");
      core.exports.remote_raster_require_keyframe(client.state);
    },
    // The attached clients and the controller's index among them.
    get session() {
      return Object.freeze({ clients: clients.length, controller: controller === null ? -1 : clients.indexOf(controller),
        targets: 1 + others.length });
    },
    // The first failure of a connection, or null.
    get failure() {
      return failure;
    },
  });
}
