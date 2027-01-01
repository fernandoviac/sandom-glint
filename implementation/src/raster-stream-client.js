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
// state record of the document (Sandom's src/dom/worker-input.js).
// `onSession(session)` receives each Session state message:
// `{ role: "controller" | "viewer", clients, grants, viewport }`, the grants a
// BigInt of the bits of GRANT (sandom-glint docs/specification.md, "Grants"),
// the viewport `{ width, height }` of the client's render target.
// Only the controller's input reaches the document. `takeControl()` makes
// this client the controller, `requestControl()` asks the controller for
// control, and `answerControl(request, accept)` answers the Control
// request that `onControlRequest(request)` receives. `onRefused(bit)`
// receives the grant bit of each Refused message. `shareFolder(handle,
// { writable })` shares a FileSystemDirectoryHandle with a server that
// grants Folder read; the client answers each Folder request from it until
// `stopSharingFolder()` (docs/specification.md, "Shared folders").
// `onFolderRequest(request)` hears each Folder request that it answered.
//
// In a page, `input` is the port that bindWorkerInput(canvas) returns: the
// page's input records and sizes go to the server, and the document's
// state records come back to it.
//
// `drawing` (bytes) makes the client of one document drawing (sandom-glint
// docs/resources.md, "Document drawing (data kind 3)"): its endpoint
// starts with codec none and sends no Hello, and it receives the messages
// of the drawing as the server's (src/raster-drawing.js). `fontFile(
// identity)` gives the bytes of a font file that the drawing names as
// Canvas data of the connection that carries it. `drawDrawing(
// payload, identity)` gives the image entry of each document drawing that
// the connection receives; without it, the client draws them with a
// renderer of its own (createDrawingRenderer), which it closes at close.
//
// The renderer core makes every decision about a message. This module
// copies bytes, runs zstd, and calls the renderer.
import { createPaintRenderer, paintEnumName, readSvgPathDefinition, SAMPLE_TYPES } from "sandom/paint";
import { glintConstant } from "./glint-constants.js";
import { createCanvasHoldings } from "./raster-canvas.js";
import { createDrawingRenderer } from "./raster-drawing.js";
import { createPlanImages } from "./raster-plan-images.js";
import { decodeCarriedImageFile, SAMPLE_IMAGE_FILE } from "./raster-image-file.js";
import { RemoteRasterError, remoteRasterError } from "./raster-stream-error.js";
import { FOLDER_STATUS, answerFolderRequest, folderShareName } from "./glint-folder.js";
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
  [glintConstant("REMOTE_RASTER_CODEC_DEFLATE_RAW"), streamDecompress("deflate-raw")],
  [glintConstant("REMOTE_RASTER_CODEC_NONE"), (bytes) => bytes],
]);
if (hasStreamFormat("zstd")) {
  DECOMPRESS.set(glintConstant("REMOTE_RASTER_CODEC_ZSTD"), streamDecompress("zstd"));
} else if (globalThis.Deno !== undefined) {
  const zlib = await import("node:zlib");
  DECOMPRESS.set(glintConstant("REMOTE_RASTER_CODEC_ZSTD"), (bytes) => zlib.zstdDecompressSync(bytes));
}
const ACCEPTED_CODECS = [...DECOMPRESS.keys()].reduce((bits, codec) => bits | codec, 0);
const FONT_SOURCE_CANVAS_DATA = glintConstant("REMOTE_RASTER_FONT_SOURCE_CANVAS_DATA");

const KIND = Object.freeze(Object.fromEntries(
  ["HELLO", "CONFIGURATION", "FONT", "GLYPHS", "COLOR_GLYPH", "IMAGE", "IMAGE_RELEASE", "PATH", "KEYFRAME", "DELTA", "DOCUMENT_STATE", "SESSION_STATE", "VARIATION",
    "CANVAS_DATA", "CANVAS", "REFUSED", "CONTROL_REQUEST", "FOLDER_REQUEST"]
    .map((name) => [name, glintConstant(`REMOTE_RASTER_KIND_${name}`)]),
));

// The bit of each grant of a Session state message (sandom-glint
// docs/specification.md, "Grants"), as a BigInt.
export const GRANT = Object.freeze(Object.fromEntries(
  [["takeControl", "TAKE_CONTROL"], ["requestControl", "REQUEST_CONTROL"], ["input", "INPUT"], ["paste", "PASTE"],
    ["copyOut", "COPY_OUT"], ["upload", "UPLOAD"], ["download", "DOWNLOAD"], ["folderRead", "FOLDER_READ"],
    ["folderWrite", "FOLDER_WRITE"], ["seeParticipants", "SEE_PARTICIPANTS"]]
    .map(([key, name]) => [key, BigInt(glintConstant(`REMOTE_RASTER_GRANT_${name}`))]),
));

// Whether the grants `grants` (a BigInt) hold the grant of bit `bit`.
export function granted(grants, bit) {
  return ((grants >> bit) & 1n) === 1n;
}

// The name of `value` in the enumeration `name` of an image descriptor.
const enumName = paintEnumName;

export async function connectRemoteRaster(socket, {
  onFrame,
  onDocumentState = null,
  onSession = null,
  onRefused = null,
  onControlRequest = null,
  onFolderRequest = null,
  input = null,
  // Receives the first failure: a message the client cannot apply, or the
  // server closing the connection.
  onFailure = (error) => globalThis.reportError(error),
  readback = "float32",
  renderer = null,
  // The codec bits this client offers; by default every codec the host
  // decompresses.
  codecs = ACCEPTED_CODECS,
  drawing = null,
  fontFile = null,
  drawDrawing = null,
  // A rectangle of each frame's visible rectangle (CSS px, { x, y, width,
  // height }) that the client draws instead of the whole frame, on a target
  // of its device pixels (Sandom's paint renderer), or null.
  tile = null,
} = {}) {
  if (typeof onFrame !== "function") throw new TypeError("connectRemoteRaster takes an onFrame(result, frame) function");
  // The server sends at once; messages wait until the renderer exists.
  const early = [];
  let deliver = (data) => early.push(data);
  socket.binaryType = "arraybuffer";
  socket.addEventListener("message", (event) => deliver(event.data));
  // A renderer of its own: its engine holds only the server's fonts, at the
  // server's indices. The client releases a renderer it made at close.
  const ownsRenderer = renderer === null;
  renderer ??= await createPaintRenderer();
  const drawings = drawDrawing === null ? createDrawingRenderer() : null;
  drawDrawing ??= drawings.draw;
  const engine = renderer.engine;
  const exports = engine.exports;
  let state = exports.remote_raster_endpoint_create();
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
  // The Path message bytes of each definition; after restart(), the
  // definitions of the connection before with theirs: a new connection that
  // sends the same bytes at an index keeps that definition, so the renderer
  // sees its paths unchanged and keeps what it drew of them.
  const pathMessages = new Map();
  let retiredPaths = null;
  // The images of this client on the renderer, which can have other clients.
  const rendererImages = createPlanImages(renderer);
  // The plan images of the connection (Image and Canvas messages), by
  // engine index.
  const planImages = new Set();
  // The message of each plan image of an Image message, by engine index;
  // after restart(), the plan images of the connection before, which a new
  // connection keeps when it sends the same Image message at that index,
  // until its first frame releases the others.
  const imageMessages = new Map();
  let retiredImages = null;
  // The Canvas data, the 2D canvases and the document drawings of the
  // connection.
  const canvases = createCanvasHoldings(drawDrawing);
  const receivedIdentity = () => {
    const pointer = exports.remote_raster_received_identity(state);
    return memory().slice(pointer, pointer + 32);
  };
  let configuration = null;
  // The newest Session state message.
  let session = null;
  let failure = null;
  // The folder that the user shares: { handle, writable }, or null.
  let sharedFolder = null;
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
      // The page shown and the page count; 0 and 0 for a continuous
      // document.
      page: Object.freeze({ index: field(14), count: field(15) }),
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

  // An image whose file the message carries: its decoded pixels.
  async function readImageFile() {
    const width = field(8);
    const height = field(9);
    const contentsOpaque = field(2) === 1;
    const refuse = (byte, value, cause) => Object.assign(
      new RemoteRasterError("image", glintConstant("REMOTE_RASTER_ERROR_IMAGE_ENCODING"), 6 + byte, value), { cause });
    const descriptor = await decodeCarriedImageFile(payload().slice(), width, height, refuse);
    return { width, height, naturalWidth: width, naturalHeight: height, descriptor, contentsOpaque };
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
      ...(field(1) === glintConstant("REMOTE_RASTER_IMAGE_GLYPH_BITMAP")
        ? { glyphBox: [field(3), field(4), field(5), field(6), field(7)] }
        : {}),
    };
  }

  async function drawFrame() {
    // The renderer decodes the frame when its turn comes: the frames of the
    // renderer's other clients share its engine's glyph buffer and its images.
    const frame = {
      configuration,
      decode() {
        rendererImages.show();
        check(exports.remote_raster_frame_decode(state), "frame decode");
      },
      get commandRevision() {
        return exports.remote_raster_command_revision(state);
      },
      pointer: (stream) => exports.remote_raster_plan_stream_pointer(state, stream),
      length: (stream) => exports.remote_raster_plan_stream_length(state, stream),
      pathDefinition(pathIndex) {
        const definition = pathDefinitions.get(pathIndex);
        if (definition === undefined) throw new Error(`The remote raster server sent no definition of SVG path ${pathIndex}`);
        return definition;
      },
      readback,
      tile,
    };
    const result = await renderer.render(frame);
    const sequence = exports.remote_raster_sequence(state);
    // The first frame of a connection after restart() read every resource
    // that it keeps: the others of the connection before go.
    retiredPaths = null;
    if (retiredImages !== null) {
      for (const imageIndex of retiredImages) {
        rendererImages.set(imageIndex, null);
        imageMessages.delete(imageIndex);
      }
      retiredImages = null;
      canvases.releaseRetired();
      exports.remote_raster_endpoint_release_retired(state);
      renderer.releaseRetiredGlyphAtlases();
    }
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
      // A font of a drawing whose file is Canvas data: the payload is the
      // whole file, which the connection that carries the drawing holds.
      if (field(1) === FONT_SOURCE_CANVAS_DATA >>> 0) {
        const pointer = field(5);
        const identity = memory().slice(pointer, pointer + 32);
        if (fontFile === null) {
          throw new Error(`The remote raster server sent a Font message that names font file ${identity.toHex()} of Canvas ` +
            "data outside a document drawing (error 37)");
        }
        const file = fontFile(identity);
        const target = check(exports.remote_raster_decompressed_input(state, file.length), "font file input");
        memory().set(file, target);
      }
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
      const bytes = payload().slice();
      const retired = retiredPaths?.get(pathIndex);
      const kept = retired !== undefined && sameBytes(retired.bytes, bytes) ? retired.definition : null;
      pathDefinitions.set(pathIndex, kept ?? readPathDefinition(bytes));
      pathMessages.set(pathIndex, bytes);
      return null;
    }
    if (kind === KIND.IMAGE) {
      const imageIndex = exports.remote_raster_resource_index(state);
      const kept = retiredImages?.has(imageIndex) && sameBytes(imageMessages.get(imageIndex), bytes);
      retiredImages?.delete(imageIndex);
      planImages.add(imageIndex);
      if (kept) return null;
      await decompress("image");
      const image = field(12) === SAMPLE_IMAGE_FILE ? await readImageFile() : readImage();
      canvases.release(imageIndex);
      rendererImages.set(imageIndex, image);
      imageMessages.set(imageIndex, bytes);
      return null;
    }
    if (kind === KIND.IMAGE_RELEASE) {
      const imageIndex = exports.remote_raster_resource_index(state);
      rendererImages.set(imageIndex, null);
      canvases.release(imageIndex);
      planImages.delete(imageIndex);
      retiredImages?.delete(imageIndex);
      imageMessages.delete(imageIndex);
      return null;
    }
    // Canvas data joins the connection's holdings once the core checked
    // it; a Canvas installs the bitmap of a held command list.
    if (kind === KIND.CANVAS_DATA) {
      const dataKind = field(0);
      await decompress("canvas data");
      check(exports.remote_raster_apply(state), "canvas data");
      await canvases.add(dataKind, receivedIdentity(), payload().slice());
      return null;
    }
    if (kind === KIND.CANVAS) {
      check(exports.remote_raster_apply(state), "canvas");
      const imageIndex = exports.remote_raster_resource_index(state);
      const { entry, adopted } = canvases.canvas(imageIndex, receivedIdentity(), retiredImages?.has(imageIndex) === true);
      retiredImages?.delete(imageIndex);
      imageMessages.delete(imageIndex);
      if (!adopted) rendererImages.set(imageIndex, entry);
      planImages.add(imageIndex);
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
    if (kind === KIND.SESSION_STATE) {
      session = Object.freeze({
        role: field(0) === 1 ? "controller" : "viewer",
        clients: field(1),
        grants: BigInt(field(2)) | (BigInt(field(3)) << 32n),
        viewport: Object.freeze({ width: field(4), height: field(5) }),
      });
      onSession?.(session);
      return null;
    }
    if (kind === KIND.REFUSED) {
      onRefused?.(BigInt(field(0)));
      return null;
    }
    if (kind === KIND.CONTROL_REQUEST) {
      onControlRequest?.(field(0));
      return null;
    }
    if (kind === KIND.FOLDER_REQUEST) {
      const pointer = exports.remote_raster_received_compressed_pointer(state);
      const tail = memory().slice(pointer, pointer + exports.remote_raster_received_compressed_length(state));
      const pathLength = field(5);
      const decoder = new TextDecoder("utf-8", { fatal: true });
      const request = {
        request: field(0), operation: field(1), offset: field(2) + field(3) * 2 ** 32, length: field(4),
        path: decoder.decode(tail.subarray(0, pathLength)), data: tail.subarray(pathLength),
      };
      if (request.operation === 4) request.to = decoder.decode(request.data);
      const folder = sharedFolder;
      const answering = folder === null
        ? Promise.resolve({ status: FOLDER_STATUS.notShared, data: new Uint8Array() })
        : answerFolderRequest(folder.handle, folder.writable, request);
      answering.then(({ status, data }) => {
        if (failure !== null || closing) return;
        socket.send(folderMessage(data, (target) => exports.remote_raster_folder_answer(state, request.request, status, target, data.length),
          "folder answer"));
        onFolderRequest?.({ ...request, status });
      }).catch(fail);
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
  if (drawing === null) {
    socket.send(message(exports.remote_raster_hello(state, codecs), "hello"));
  } else {
    // A drawing's messages follow a Hello of codec none; the core splits
    // the payload into its messages.
    exports.remote_raster_drawing_start(state);
    codecDecompress = DECOMPRESS.get(exports.remote_raster_codec(state));
    const at = exports.abi_malloc(Math.max(1, drawing.length));
    if (at === 0) throw new RangeError(`The Glint core could not allocate ${drawing.length} bytes for a document drawing`);
    const messages = [];
    try {
      memory().set(drawing, at);
      for (let offset = 0; offset < drawing.length;) {
        const size = exports.remote_raster_message_size(state, at + offset, drawing.length - offset);
        if (size <= 0) throw remoteRasterError(exports, state, `document drawing message at byte ${offset} of ${drawing.length}`);
        messages.push(memory().slice(at + offset, at + offset + size).buffer);
        offset += size;
      }
    } finally {
      exports.abi_free(at);
    }
    for (const data of messages) deliver(data);
  }

  // A message whose bytes after its fields are `tail`: the tail goes to the
  // core's compressed input, which the core keeps while `write(target)`
  // writes the message.
  const folderMessage = (tail, write, operation) => {
    const target = tail.length === 0 ? 0 : check(exports.remote_raster_compressed_input(state, tail.length), `${operation} input`);
    memory().set(tail, target);
    return message(write(target), operation);
  };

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
    renderer,
    // A page message of the worker input protocol (Sandom's src/dom/worker-input.js).
    sendInput,
    resize,
    // Takes control of the document; a Session state message follows.
    takeControl() {
      socket.send(message(exports.remote_raster_take_control(state), "take control"));
    },
    // Asks the controller for control of the document.
    requestControl() {
      socket.send(message(exports.remote_raster_request_control(state), "request control"));
    },
    // Answers the controller's Control request `request`.
    answerControl(request, accept) {
      socket.send(message(exports.remote_raster_control_answer(state, request, accept ? 1 : 0), "control answer"));
    },
    // Shares the folder of FileSystemDirectoryHandle `handle`; `writable`
    // lets the server change it. A later share replaces it.
    shareFolder(handle, { writable = false } = {}) {
      const name = new TextEncoder().encode(folderShareName(handle));
      socket.send(folderMessage(name, (target) => exports.remote_raster_folder_shared(state, writable ? 1 : 0, target, name.length),
        "folder shared"));
      sharedFolder = { handle, writable };
    },
    // Stops sharing the folder.
    stopSharingFolder() {
      if (sharedFolder === null) return;
      sharedFolder = null;
      socket.send(message(exports.remote_raster_folder_closed(state), "folder closed"));
    },
    // The shared folder: { handle, writable }, or null.
    get sharedFolder() {
      return sharedFolder;
    },
    // The newest Session state message: `{ role, clients, grants, viewport }`, or
    // null before the first.
    get session() {
      return session;
    },
    get failure() {
      return failure;
    },
    settled: () => work,
    // Starts a new connection of the server on this client, as a clip
    // player does at a seek (sandom-glint docs/clips.md, "Seeking"): the
    // messages that follow start with the server's Hello. The resources of
    // the connection before stay until the first frame of the new one: an
    // Image message at the same index with the same bytes, the Canvas data
    // and the canvases of the same identities, and the engine fonts of the
    // same files keep theirs, and the first frame releases the others.
    restart() {
      work = work.then(() => {
        if (failure !== null || closing) return;
        state = exports.remote_raster_endpoint_restart(state);
        codecDecompress = null;
        configuration = null;
        retiredPaths = new Map([...pathDefinitions].map(([pathIndex, definition]) =>
          [pathIndex, { definition, bytes: pathMessages.get(pathIndex) }]));
        pathDefinitions.clear();
        pathMessages.clear();
        waiting = null;
        undrawn = false;
        retiredImages = new Set(planImages);
        planImages.clear();
        canvases.retire();
      });
    },
    // Returns a promise that settles once the connection's resources, the
    // endpoint and, for a renderer the client made, its render contexts and
    // devices are released: the plan images it set, and in the engine the
    // fonts it registered and the Color glyph slots it installed
    // (remote_raster_endpoint_destroy) with the glyph atlases of the fonts
    // that the release freed, so a renderer plays connection after
    // connection without growth (renderer.resourceCounts()).
    close() {
      closing = true;
      socket.close();
      input?.close();
      // A message in progress finishes first; later messages skip.
      work = work.then(() => {
        rendererImages.close();
        planImages.clear();
        retiredImages = null;
        imageMessages.clear();
        canvases.close();
        exports.remote_raster_endpoint_destroy(state);
        renderer.releaseRetiredGlyphAtlases();
      });
      if (drawings !== null) work = work.then(() => drawings.close());
      if (ownsRenderer) work = work.then(() => renderer.release());
      return work;
    },
  });
}

function sameBytes(left, right) {
  return left !== undefined && left.length === right.length && left.every((value, index) => value === right[index]);
}
