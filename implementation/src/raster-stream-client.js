// The client of a remote raster stream
// (docs/specifications/remote-raster-stream.md). It reads each message of
// a server with its own renderer core, installs the fonts, SVG paths and
// images at the server's indices, and prepares and draws each frame with
// its own GPU. It acknowledges each frame after the frame is drawn.
//
//   const client = await connectRemoteRaster(socket, { onFrame, onDocumentState });
//   client.sendInput({ kind: "input", method: "pointerMove", arguments_: [x, y, options] });
//
// `socket` is an open WebSocket. `onFrame(result, frame)` receives each
// drawn frame: the render() result (pixels or a GPU texture, by
// `readback`) and the frame's sequence and configuration. A Promise that it
// returns delays the Acknowledge until it settles, so the server's next
// frame follows the presentation. `onDocumentState(record)` receives each
// state record of the document (Sandom's src/dom/worker-input.js). `onRole(session)`
// receives each Role message: `{ role: "controller" | "viewer", clients }`.
// Only the controller's input reaches the document; `takeControl()` makes
// this client the controller.
//
// In a page, `input` is the port that bindWorkerInput(canvas) returns: the
// page's input records and sizes go to the server, and the document's
// state records come back to it.
//
// The renderer core makes every decision about a message. This module
// copies bytes, runs zstd, and calls the renderer.
import { DomCore } from "sandom/src/dom-wasm/core.js";
import { readSvgPathDefinition } from "sandom/src/dom-wasm/record-readers.generated.js";
import { SAMPLE_TYPES } from "sandom/src/image-data.js";
import { createSceneRendererRuntime } from "sandom/src/scene-renderer.js";
import { colorRuntime } from "sandom/src/wasm/color-runtime.js";
import { layoutConstant } from "sandom/src/wasm/layout-table.js";
import { remoteRasterError } from "./raster-stream-error.js";
import { readDocumentStateRecord, writeInputRecord } from "./raster-records.js";

// The codecs this host decompresses, by codec bit: the Compression Streams
// formats it has, and in Deno, which has no "zstd" CompressionFormat,
// node:zlib. The constructor is the only way to ask a host for a format.
const streamDecompress = (format) => async (bytes) =>
  new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream(format))).arrayBuffer());
const hasStreamFormat = (format) => {
  try {
    new DecompressionStream(format);
    return true;
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    return false;
  }
};
const DECOMPRESS = new Map([
  [layoutConstant("REMOTE_RASTER_CODEC_DEFLATE_RAW"), streamDecompress("deflate-raw")],
  [layoutConstant("REMOTE_RASTER_CODEC_NONE"), (bytes) => bytes],
]);
if (hasStreamFormat("zstd")) {
  DECOMPRESS.set(layoutConstant("REMOTE_RASTER_CODEC_ZSTD"), streamDecompress("zstd"));
} else if (globalThis.Deno !== undefined) {
  const zlib = await import("node:zlib");
  DECOMPRESS.set(layoutConstant("REMOTE_RASTER_CODEC_ZSTD"), (bytes) => zlib.zstdDecompressSync(bytes));
}
const ACCEPTED_CODECS = [...DECOMPRESS.keys()].reduce((bits, codec) => bits | codec, 0);

const KIND = Object.freeze(Object.fromEntries(
  ["HELLO", "CONFIGURATION", "FONT", "GLYPHS", "COLOR_GLYPH", "IMAGE", "IMAGE_RELEASE", "PATH", "KEYFRAME", "DELTA", "DOCUMENT_STATE", "ROLE", "VARIATION"]
    .map((name) => [name, layoutConstant(`REMOTE_RASTER_KIND_${name}`)]),
));

// The name of `value` in the color runtime enumeration `name`.
function enumName(name, value) {
  const entry = Object.entries(colorRuntime().abi.enums[name]).find(([, number]) => number === value);
  if (entry === undefined) throw new RangeError(`A remote raster image names ${name} ${value}, which the color runtime does not define`);
  return entry[0];
}

export async function connectRemoteRaster(socket, {
  onFrame,
  onDocumentState = null,
  onRole = null,
  input = null,
  // Receives the first failure: a message the client cannot apply, or the
  // server closing the connection.
  onFailure = (error) => globalThis.reportError(error),
  readback = "float32",
  runtime = null,
  // The codec bits this client offers; by default every codec the host
  // decompresses.
  codecs = ACCEPTED_CODECS,
} = {}) {
  if (typeof onFrame !== "function") throw new TypeError("connectRemoteRaster takes an onFrame(result, frame) function");
  // The server sends at once; messages wait until the runtime exists.
  const early = [];
  let deliver = (data) => early.push(data);
  socket.binaryType = "arraybuffer";
  socket.addEventListener("message", (event) => deliver(event.data));
  // A runtime of its own: its engine holds only the server's fonts, at the
  // server's indices. The client releases a runtime it made at close.
  const ownsRuntime = runtime === null;
  runtime ??= await createSceneRendererRuntime({ core: new DomCore() });
  const engine = runtime.assetIdentities.engine;
  const exports = engine.exports;
  const state = exports.remote_raster_endpoint_create();
  const memory = () => new Uint8Array(engine.memory.buffer);
  const check = (value, operation) => {
    if (value < 0 || value === 0 && operation.endsWith("input")) throw remoteRasterError(exports, state, operation);
    return value;
  };
  const message = (length, operation) => {
    check(length, operation);
    const pointer = exports.remote_raster_message_pointer(state);
    return memory().slice(pointer, pointer + length);
  };
  const field = (index) => exports.remote_raster_field(state, index);
  const payload = () => {
    const pointer = exports.remote_raster_payload_pointer(state);
    return memory().subarray(pointer, pointer + exports.remote_raster_payload_length(state));
  };
  if ((codecs & ~ACCEPTED_CODECS) !== 0 || codecs === 0) {
    throw new RangeError(`connectRemoteRaster: codec bits ${codecs} are not a set of this host's codecs ${ACCEPTED_CODECS}`);
  }
  // The codec the server chose in its Hello.
  let codecDecompress = null;
  const decompress = async (operation) => {
    if (codecDecompress === null) throw new Error(`The remote raster server sent a compressed ${operation} before its Hello`);
    const pointer = exports.remote_raster_received_compressed_pointer(state);
    const bytes = await codecDecompress(memory().slice(pointer, pointer + exports.remote_raster_received_compressed_length(state)));
    // The allocation can grow the memory: its view is taken after it.
    const target = check(exports.remote_raster_decompressed_input(state, bytes.length), `${operation} input`);
    memory().set(bytes, target);
  };
  const pathDefinitions = new Map();
  let configuration = null;
  // The newest Role message.
  let session = null;
  let failure = null;
  let work = Promise.resolve();

  function readConfiguration() {
    return Object.freeze({
      width: field(0),
      height: field(1),
      deviceScale: field(2),
      renderMode: field(3),
      visibleRectangle: Object.freeze({ x: field(4), y: field(5), width: field(6), height: field(7) }),
      background: Object.freeze({ r: field(8), g: field(9), b: field(10), a: field(11) }),
      textThickening: Object.freeze({ lightInk: field(12), darkInk: field(13) }),
    });
  }

  // The definition record of an SVG path with its path text and dashes
  // after it, as remote_raster_apply decodes the Path message; its pointer
  // fields are offsets from the record.
  function readPathDefinition(bytes) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const record = readSvgPathDefinition(view, 0);
    return {
      pathDef: new TextDecoder().decode(bytes.subarray(record.dataPointer, record.dataPointer + record.dataLength)),
      fillRule: record.fillRule ? "evenodd" : "nonzero",
      stroke: record.stroked ? {
        width: record.strokeWidth,
        cap: record.cap,
        join: record.join,
        miterLimit: record.miterLimit,
        dashArray: Array.from(new Float32Array(bytes.slice(record.dashPointer, record.dashPointer + record.dashCount * 4).buffer)),
        dashPhase: record.dashPhase,
      } : null,
      device: null,
    };
  }

  function readImage() {
    const sampleType = enumName("sample", field(12));
    const bytes = payload().slice();
    const ArrayType = SAMPLE_TYPES[sampleType].arrayConstructor;
    const transferFunction = enumName("transfer", field(15));
    const descriptor = {
      width: field(8),
      height: field(9),
      rowStride: field(10),
      pixels: new ArrayType(bytes.buffer, 0, bytes.byteLength / ArrayType.BYTES_PER_ELEMENT),
      channelLayout: enumName("layout", field(11)),
      sampleType,
      bitsPerSample: field(13),
      colorEncoding: {
        primaries: enumName("primaries", field(16)),
        transferFunction,
        transferFunctionParameters: transferFunction === "gamma" ? field(17) : null,
        whitePoint: "d65",
        referenceWhiteLuminance: field(18),
        profile: null,
      },
      alphaMode: enumName("alpha", field(14)),
      metadata: {},
      ...(field(19) === 1 ? { canvasToneMapping: "standard" } : {}),
    };
    return {
      width: descriptor.width,
      height: descriptor.height,
      naturalWidth: descriptor.width,
      naturalHeight: descriptor.height,
      descriptor,
      contentsOpaque: field(2) === 1,
      ...(field(1) === layoutConstant("REMOTE_RASTER_IMAGE_GLYPH_BITMAP")
        ? { glyphBox: [field(3), field(4), field(5), field(6), field(7)] }
        : {}),
    };
  }

  async function drawFrame() {
    check(exports.remote_raster_frame_decode(state), "frame decode");
    const sequence = exports.remote_raster_sequence(state);
    const frame = {
      configuration,
      commandRevision: exports.remote_raster_command_revision(state),
      pointer: (stream) => exports.remote_raster_plan_stream_pointer(state, stream),
      length: (stream) => exports.remote_raster_plan_stream_length(state, stream),
      pathDefinition(pathIndex) {
        const definition = pathDefinitions.get(pathIndex);
        if (definition === undefined) throw new Error(`The remote raster server sent no definition of SVG path ${pathIndex}`);
        return definition;
      },
      readback,
    };
    const result = await runtime.renderPlanInputs(frame);
    await onFrame(result, { sequence, configuration });
    socket.send(message(exports.remote_raster_acknowledge(state, sequence), "acknowledge"));
  }

  async function receive(data) {
    const bytes = new Uint8Array(data);
    const target = check(exports.remote_raster_input(state, bytes.length), "message input");
    memory().set(bytes, target);
    const kind = check(exports.remote_raster_receive(state, bytes.length), "receive");
    if (kind === KIND.HELLO) {
      codecDecompress = DECOMPRESS.get(check(exports.remote_raster_codec_accept(state), "codec"));
      return null;
    }
    if (kind === KIND.CONFIGURATION) {
      configuration = readConfiguration();
      return null;
    }
    // A Variation message has no compressed part.
    if (kind === KIND.VARIATION) {
      check(exports.remote_raster_apply(state), "variation");
      return null;
    }
    if (kind === KIND.FONT) {
      await decompress("font");
      check(exports.remote_raster_apply(state), "font");
      return null;
    }
    if (kind === KIND.GLYPHS || kind === KIND.COLOR_GLYPH) {
      await decompress("glyphs");
      check(exports.remote_raster_apply(state), "glyphs");
      return null;
    }
    // An Image, Image release or Path message names its resource by its
    // index in the space of its kind; the engine keys it by the engine
    // index that remote_raster_resource_index gives.
    if (kind === KIND.PATH) {
      const pathIndex = exports.remote_raster_resource_index(state);
      await decompress("path");
      check(exports.remote_raster_apply(state), "path");
      pathDefinitions.set(pathIndex, readPathDefinition(payload().slice()));
      return null;
    }
    if (kind === KIND.IMAGE) {
      const imageIndex = exports.remote_raster_resource_index(state);
      await decompress("image");
      runtime.setPlanImage(imageIndex, readImage());
      return null;
    }
    if (kind === KIND.IMAGE_RELEASE) {
      runtime.setPlanImage(exports.remote_raster_resource_index(state), null);
      return null;
    }
    if (kind === KIND.KEYFRAME || kind === KIND.DELTA) {
      // On WebTransport a frame can arrive before the resource messages it
      // reads (it waits; only the newest waits) or after a newer frame (it
      // is stale). On a WebSocket neither happens.
      const disposition = exports.remote_raster_frame_disposition(state);
      if (disposition !== 0) {
        queuedFrames--;
        const sequence = field(0);
        if (disposition === 1 && (waiting === null || waiting.sequence < sequence)) waiting = { sequence, data };
        // An applied frame that waited for this one draws now.
        return queuedFrames === 0 && undrawn ? drawFrame : null;
      }
      if (configuration === null) throw new Error("The remote raster server sent a frame before its configuration");
      await decompress("frame");
      check(exports.remote_raster_apply(state), "frame");
      queuedFrames--;
      // A newer frame already waits: this one is superseded. The client
      // keeps it (a later delta may name it as its base) and draws and
      // acknowledges the newest; an Acknowledge covers every earlier frame.
      undrawn = queuedFrames > 0;
      return undrawn ? null : drawFrame;
    }
    if (kind === KIND.ROLE) {
      session = Object.freeze({
        role: field(0) === layoutConstant("REMOTE_RASTER_ROLE_CONTROLLER") ? "controller" : "viewer",
        clients: field(1),
      });
      onRole?.(session);
      return null;
    }
    if (kind === KIND.DOCUMENT_STATE) {
      const record = readDocumentStateRecord(engine, state);
      onDocumentState?.(record);
      input?.postMessage(record);
      return null;
    }
    throw new Error(`A remote raster server sent message kind ${kind}, which only a client sends`);
  }

  let closing = false;
  const fail = (error) => {
    if (failure !== null) return;
    failure = error;
    onFailure(error);
  };
  // The frames received and not yet applied.
  let queuedFrames = 0;
  // A frame that arrived before its resource messages: { sequence, data }.
  let waiting = null;
  // Whether the newest applied frame waits to draw.
  let undrawn = false;
  deliver = (data) => {
    const kind = new Uint8Array(data, 0, 1)[0];
    const frame = kind === KIND.KEYFRAME || kind === KIND.DELTA;
    if (frame) queuedFrames++;
    // Messages apply in order; a frame draws before the next message.
    work = work.then(async () => {
      if (failure !== null || closing) return;
      const draw = await receive(data);
      if (draw !== null) {
        undrawn = false;
        await draw();
      }
      // A resource message can complete the resources of a waiting frame.
      if (!frame && waiting !== null && failure === null && !closing) {
        const again = waiting;
        waiting = null;
        queuedFrames++;
        const drawAgain = await receive(again.data);
        if (drawAgain !== null) {
          undrawn = false;
          await drawAgain();
        }
      }
    }).catch((error) => {
      fail(error);
      socket.close(4000, String(error.message).slice(0, 120));
    });
  };
  for (const data of early.splice(0)) deliver(data);
  socket.addEventListener("close", (event) => {
    if (!closing) fail(new Error(`The remote raster server closed the connection: code ${event.code}, reason "${event.reason}"`));
  });
  socket.send(message(exports.remote_raster_hello(state, codecs), "hello"));

  // A page message of the worker input protocol, as one Input record.
  const sendInput = (data) => socket.send(writeInputRecord(engine, state, data));
  const resize = (width, height, deviceScale) => {
    socket.send(message(exports.remote_raster_size(state, width, height, deviceScale), "size"));
  };
  if (input !== null) {
    input.onmessage = ({ data }) => {
      if (data.kind === "size") resize(data.width, data.height, data.deviceScale);
      else sendInput(data);
    };
  }
  return Object.freeze({
    runtime,
    // A page message of the worker input protocol (Sandom's src/dom/worker-input.js).
    sendInput,
    resize,
    // Asks the server for control of the document; a Role message follows.
    takeControl() {
      socket.send(message(exports.remote_raster_take_control(state), "take control"));
    },
    // The newest Role message: `{ role, clients }`, or null before the first.
    get session() {
      return session;
    },
    get failure() {
      return failure;
    },
    settled: () => work,
    // Returns a promise that settles once the endpoint and, for a runtime
    // the client made, its render contexts and devices are released.
    close() {
      closing = true;
      socket.close();
      input?.close();
      // A message in progress finishes first; later messages skip.
      work = work.then(() => exports.remote_raster_endpoint_destroy(state));
      if (ownsRuntime) work = work.then(() => runtime.releaseRenderContexts());
      return work;
    },
  });
}
