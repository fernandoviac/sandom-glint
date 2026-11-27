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
// A shared session: every attached client receives the frames. One client
// is the controller: its Size and Input messages reach the document. The
// other clients are viewers. A viewer's Take control message makes it the
// controller at once. When the controller leaves, the client that attached
// first among the others becomes the controller. Each change sends every
// client a Role message with its role and the client count.
//
// `core` is the renderer core of the served document. `port` is the
// worker-side port of the worker input protocol (Sandom's src/dom/worker-input.js):
// the controller's Size and Input messages arrive on it as the page's
// messages, and each message posted to it goes to every client as a
// Document state message.
//
// The renderer core makes every decision about a message. This module
// copies bytes, runs the codec, moves messages and keeps the roles.
import { colorRuntime } from "sandom/src/wasm/color-runtime.js";
import { layoutConstant } from "sandom/src/wasm/layout-table.js";
import { remoteRasterError } from "./raster-stream-error.js";
import { readInputRecord, writeDocumentStateRecord } from "./raster-records.js";

const STREAMS = ["commands", "glyphs", "scrollTable", "gradientStops", "scrollbarRows", "resourceRequests"];
const KIND = Object.freeze(Object.fromEntries(
  ["KEYFRAME", "DELTA", "ACKNOWLEDGE", "INPUT", "SIZE", "DOCUMENT_STATE", "HELLO", "TAKE_CONTROL"]
    .map((name) => [name, layoutConstant(`REMOTE_RASTER_KIND_${name}`)]),
));
const ROLE = Object.freeze({
  viewer: layoutConstant("REMOTE_RASTER_ROLE_VIEWER"),
  controller: layoutConstant("REMOTE_RASTER_ROLE_CONTROLLER"),
});
const IMAGE_KIND = Object.freeze({
  decoded: layoutConstant("REMOTE_RASTER_IMAGE_DECODED"),
  glyphBitmap: layoutConstant("REMOTE_RASTER_IMAGE_GLYPH_BITMAP"),
});

// The codecs this server compresses with, by codec bit. A browser has no
// synchronous compressor: a server there compresses with the identity
// codec only, which a clip recorder offers (src/raster-clip.js).
const zlib = globalThis.Deno !== undefined || globalThis.process?.versions?.node !== undefined
  ? (await import("node:zlib")).default
  : null;
const COMPRESS = new Map([
  [layoutConstant("REMOTE_RASTER_CODEC_NONE"), (bytes) => bytes.slice()],
  ...(zlib === null ? [] : [
    [layoutConstant("REMOTE_RASTER_CODEC_ZSTD"), (bytes) => zlib.zstdCompressSync(bytes)],
    [layoutConstant("REMOTE_RASTER_CODEC_DEFLATE_RAW"), (bytes) => zlib.deflateRawSync(bytes)],
  ]),
]);
const ENTRY = Object.freeze(Object.fromEntries(["DECODED", "GLYPH_BITMAP", "CANVAS", "CLIENT_DRAWN", "NO_RASTER"]
  .map((name) => [name, layoutConstant(`REMOTE_RASTER_ENTRY_${name}`)])));

// The entry kind of a host image entry, as remote_raster_image_present
// reads it.
function entryKind(entry) {
  if (entry.kind === "canvas") return ENTRY.CANVAS;
  if (entry.kind === "color-glyph-cache-page") return ENTRY.CLIENT_DRAWN;
  if (entry.svg?.density === null) return ENTRY.NO_RASTER;
  return entry.glyphBox ? ENTRY.GLYPH_BITMAP : ENTRY.DECODED;
}

// Each client's endpoint numbers the fonts in the order its frames use
// them, so that the messages of a frame do not depend on the fonts that
// the engine registered before.
export function createRemoteRasterServer({ core }) {
  if (!(core?.memory instanceof WebAssembly.Memory) || typeof core.exports?.remote_raster_endpoint_create !== "function") {
    throw new TypeError("createRemoteRasterServer takes the renderer core of the served document as `core`");
  }
  // The attached clients, in the order they attached.
  const clients = [];
  let controller = null;
  // The newest frame: its six streams (copies), configuration and image
  // entries. A client that attaches later starts with it.
  let latest = null;
  // A token for each host image entry, which the core's ledgers compare.
  const entryTokens = new WeakMap();
  let nextEntryToken = 1;
  let failure = null;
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
      // The last state message this client received, as JSON.
      sentState: null,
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

  // Copies the newest frame's streams into `client`'s endpoint as its
  // pending frame. Returns whether the frame leaves now.
  function submitLatest(client) {
    for (let stream = 0; stream < STREAMS.length; stream++) {
      const bytes = latest.streams[stream];
      const target = client.check(core.exports.remote_raster_stream_input(client.state, stream, bytes.length), "stream input");
      memory().set(bytes, target);
    }
    return client.check(core.exports.remote_raster_frame_ready(client.state), "frame ready") === 1;
  }

  function onRasterPlan(frame) {
    if (frame.memory !== core.memory) {
      throw new Error("A remote raster server serves the frames of its own renderer core; this frame comes from another");
    }
    // The plan's address is read before any copy: an allocation can grow
    // the memory and detach the frame's views.
    const plan = frame.plan.byteOffset;
    const streams = STREAMS.map((name) => frame[name].slice());
    // The frame's image map holds every image of the runtime, the canvases
    // of other documents included; the plan lists the images it draws.
    const drawnCount = core.exports.raster_plan_image_resources(plan);
    if (drawnCount < 0) throw new RangeError(`raster plan ${plan}: the list of drawn image resources could not grow`);
    const drawnImages = [];
    for (let ordinal = 0; ordinal < drawnCount; ordinal++) {
      const imageIndex = core.exports.raster_plan_image_resource(ordinal) >>> 0;
      if (core.exports.remote_raster_image_client_drawn(imageIndex) === 1) continue;
      const entry = frame.images.get(imageIndex);
      if (entry === undefined) throw new Error(`The raster plan draws image ${imageIndex}, which the frame's image map lacks`);
      drawnImages.push([imageIndex, entry]);
    }
    latest = { streams, configuration: frame.configuration, images: drawnImages };
    for (const client of [...clients]) {
      if (submitLatest(client)) sendFrame(client);
    }
  }

  // Sends `client` the resources of the newest frame, then the frame. A
  // failure closes that client's connection and throws to the caller: the
  // render that prepared the frame, or the receipt of a message.
  function sendFrame(client) {
    if (client.compress === null || core.exports.remote_raster_frame_sendable(client.state) !== 1) return;
    try {
      sendResources(client, latest);
      const kind = client.check(core.exports.remote_raster_frame_encode(client.state), "frame encode");
      if (kind !== KIND.KEYFRAME && kind !== KIND.DELTA) throw new Error(`remote_raster_frame_encode wrote message kind ${kind}`);
      client.send(client.finish("frame"));
    } catch (error) {
      failure ??= error;
      client.socket.close(4000, String(error.message).slice(0, 120));
      throw error;
    }
  }

  // The core's ledger selects each resource the client lacks; this host
  // supplies the image pixels, which only it holds.
  function sendResources(client, { configuration, images }) {
    const { state, check } = client;
    const background = configuration.background;
    const visible = configuration.visibleRectangle;
    const configurationLength = check(core.exports.remote_raster_configuration(state,
      configuration.width, configuration.height, configuration.deviceScale, configuration.renderMode,
      visible.x, visible.y, visible.width, visible.height,
      background.r, background.g, background.b, background.a,
      configuration.textThickening.lightInk, configuration.textThickening.darkInk), "configuration");
    if (configurationLength > 0) client.send(client.message(configurationLength, "configuration"));
    core.exports.remote_raster_resources_begin(state);
    while (check(core.exports.remote_raster_next_font(state) + 1, "font") > 0) client.send(client.finish("font"));
    for (let length; (length = check(core.exports.remote_raster_next_variation(state), "variation")) > 0;) {
      client.send(client.message(length, "variation"));
    }
    while (check(core.exports.remote_raster_next_glyphs(state) + 1, "glyphs") > 0) client.send(client.finish("glyphs"));
    while (check(core.exports.remote_raster_next_color_glyph(state) + 1, "color glyph") > 0) client.send(client.finish("color glyph"));
    while (check(core.exports.remote_raster_next_path(state) + 1, "path") > 0) client.send(client.finish("path"));
    for (const [imageIndex, entry] of images) {
      let token = entryTokens.get(entry);
      if (token === undefined) entryTokens.set(entry, token = nextEntryToken++);
      if (check(core.exports.remote_raster_image_present(state, imageIndex, token, entryKind(entry)), "image") === 1) {
        sendImage(client, imageIndex, entry);
      }
    }
    // The color picker planes that the frame paints, rasterized by the core.
    while (check(core.exports.remote_raster_next_plane(state) + 1, "plane image") > 0) client.send(client.finish("image"));
    for (let length; (length = core.exports.remote_raster_next_release(state)) !== -1;) {
      client.send(client.message(length, "image release"));
    }
  }

  function sendImage(client, imageIndex, entry) {
    const descriptor = entry.descriptor;
    if (descriptor === undefined) {
      throw new Error(`Image ${imageIndex} of kind ${entry.kind} has no pixel descriptor that a remote raster client can draw`);
    }
    const pixels = new Uint8Array(descriptor.pixels.buffer, descriptor.pixels.byteOffset, descriptor.pixels.byteLength);
    const { enums } = colorRuntime().abi;
    const encoding = descriptor.colorEncoding;
    const box = entry.glyphBox ?? [0, 0, 0, 0, 0];
    const target = client.check(core.exports.remote_raster_image(client.state, imageIndex,
      entry.glyphBox ? IMAGE_KIND.glyphBitmap : IMAGE_KIND.decoded, entry.contentsOpaque === true ? 1 : 0,
      box[0], box[1], box[2], box[3], box[4],
      descriptor.width, descriptor.height, descriptor.rowStride,
      enums.layout[descriptor.channelLayout], enums.sample[descriptor.sampleType], descriptor.bitsPerSample,
      enums.alpha[descriptor.alphaMode], enums.transfer[encoding.transferFunction], enums.primaries[encoding.primaries],
      encoding.transferFunction === "gamma" ? encoding.transferFunctionParameters : NaN,
      encoding.referenceWhiteLuminance,
      descriptor.sampleType === "float16" && descriptor.canvasToneMapping === "standard" ? 1 : 0,
      pixels.byteLength), "image input");
    memory().set(pixels, target);
    client.send(client.finish("image"));
  }

  // Sends each client that finished its Hello its role and the client count.
  function announceRoles() {
    for (const client of clients) {
      if (client.compress === null) continue;
      const role = client === controller ? ROLE.controller : ROLE.viewer;
      client.send(client.message(core.exports.remote_raster_role(client.state, role, clients.length), "role"));
    }
  }

  // `client` becomes the controller: the document lays out at its viewport.
  function giveControl(client) {
    controller = client;
    if (client.size !== null) deliverToPort(client.size);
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
      const codec = check(core.exports.remote_raster_codec_choose(state), "codec");
      const compress = COMPRESS.get(codec);
      if (compress === undefined) {
        throw new Error(`The core chose codec ${codec} from the client's offer; this host compresses only codecs ${[...COMPRESS.keys()].join(", ")}`);
      }
      client.compress = compress;
      client.send(client.message(core.exports.remote_raster_hello(state, core.exports.remote_raster_codec(state)), "hello"));
      announceRoles();
      if (latest !== null && submitLatest(client)) sendFrame(client);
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
      // A viewer's viewport waits until it takes control.
      if (client === controller) deliverToPort(client.size);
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
    if (client === controller) {
      controller = null;
      if (clients.length > 0) {
        giveControl(clients[0]);
        return;
      }
    }
    announceRoles();
  }

  return Object.freeze({
    onRasterPlan,
    port,
    // Serves `webSocket`, an open WebSocket, until it closes. The first
    // client of an empty session is the controller; a later one is a viewer.
    attach(webSocket) {
      const client = createClient(webSocket);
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
      return Object.freeze({ clients: clients.length, controller: controller === null ? -1 : clients.indexOf(controller) });
    },
    // The first failure of a connection, or null.
    get failure() {
      return failure;
    },
  });
}
