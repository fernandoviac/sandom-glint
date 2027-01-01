// The 2D canvases and the document drawings of a Glint connection
// (sandom-glint docs/resources.md, "Canvas data (18)" and "Canvas (19)"):
// the payloads of the Canvas data messages, which a server writes from a
// canvas's recorded command list (Sandom's `paintSource.recordCommands()`)
// or from the drawing frame of an SVG image (src/raster-stream-server.js),
// and which a client reads back into a list that Sandom draws
// (src/dom/canvas-2d-recorded.js) or into the bitmap of a drawing
// (src/raster-drawing.js). The renderer core names, checks and numbers the
// messages; this module lays out and reads the payloads.
import {
  CANVAS_RECORD_VERSION,
  createRecordedCanvas,
  paintEnumName,
  paintEnumValue,
  recordedListSource,
  releaseRecordedList,
  SAMPLE_TYPES,
} from "sandom/paint";
import { glintConstant } from "./glint-constants.js";
import { carriedImageFile, decodeCarriedImageFile, SAMPLE_IMAGE_FILE } from "./raster-image-file.js";
import { RemoteRasterError } from "./raster-stream-error.js";

// The data kinds of a Canvas data message.
export const DATA = Object.freeze({
  fontFile: glintConstant("REMOTE_RASTER_CANVAS_FONT_FILE"),
  image: glintConstant("REMOTE_RASTER_CANVAS_IMAGE"),
  list: glintConstant("REMOTE_RASTER_CANVAS_LIST"),
  drawing: glintConstant("REMOTE_RASTER_CANVAS_DRAWING"),
});
const WIRE_RECORD_VERSION = glintConstant("REMOTE_RASTER_CANVAS_RECORD_VERSION");
const IMAGE_HEADER = glintConstant("REMOTE_RASTER_CANVAS_IMAGE_HEADER");
const LIST_HEADER = glintConstant("REMOTE_RASTER_CANVAS_LIST_HEADER");
const SOURCE_ROW = glintConstant("REMOTE_RASTER_CANVAS_SOURCE_ROW");
const FONT_ROW = glintConstant("REMOTE_RASTER_CANVAS_FONT_ROW");
const PIXEL_BLOCK_HEADER = glintConstant("REMOTE_RASTER_CANVAS_PIXEL_BLOCK_HEADER");
// The spans of a list, in span order.
const SPANS = ["bytes", "geometry", "clips", "masks", "maskGeometry", "paints"];
const FORMATS = ["rgba8unorm", "rgba16float"];
const COLOR_SPACES = ["srgb", "display-p3"];
const SOURCE_KIND = Object.freeze({ none: 0, image: 1, list: 2, drawing: 3 });

// Format 17 carries the records of one version of Sandom's canvas core.
if (CANVAS_RECORD_VERSION !== WIRE_RECORD_VERSION) {
  throw new Error(`Sandom's canvas core writes record version ${CANVAS_RECORD_VERSION}; Glint format 17 carries record ` +
    `version ${WIRE_RECORD_VERSION} (sandom-glint docs/resources.md, "Command records"). Build the Glint core from a ` +
    "Sandom whose canvas records are that version, or change the format");
}

// ------------------------------------------------------------- the server

// The Canvas data of one connection's server side: `item(snapshot,
// label)` gives the data item of a recorded list ({ kind, payload,
// identity, dependencies }), whose payload and identity the server
// computes once (`identify`), and `drawing(payload)` the data item of a
// document drawing. Items are shared by every client.
export function createCanvasData(identify) {
  const lists = new WeakMap();
  const images = new WeakMap();
  const files = new WeakMap();

  // The 32-byte identity of `item`, computed once.
  const identityOf = (item) => {
    if (item.identity === null) item.identity = identify(payloadOf(item));
    return item.identity;
  };
  const payloadOf = (item) => {
    item.payload ??= item.write();
    return item.payload;
  };

  function fontFileItem(bytes) {
    let item = files.get(bytes);
    if (item === undefined) {
      item = { kind: DATA.fontFile, payload: bytes, identity: null, dependencies: [] };
      files.set(bytes, item);
    }
    return item;
  }

  function imageItem(image) {
    let item = images.get(image);
    if (item === undefined) {
      item = { kind: DATA.image, payload: null, identity: null, dependencies: [], write: () => imagePayload(image) };
      images.set(image, item);
    }
    return item;
  }

  function listItem(snapshot, label) {
    let item = lists.get(snapshot);
    if (item !== undefined) return item;
    const { list } = snapshot;
    const sources = list.sources.map((source, slot) => {
      if (source === null || source === undefined) return null;
      // The image of an SVG image in a recorded document is its drawing,
      // the item that the server returned for its drawing frame.
      if (source.kind === "image" && source.image.drawing !== undefined) {
        if (source.image.drawing?.kind !== DATA.drawing) {
          throw new Error(`${label}: its command list draws source ${slot}, the SVG image ${source.image.source}, whose ` +
            "drawing another recorder made. Record the document with one Glint server");
        }
        return source.image.drawing;
      }
      if (source.kind === "image") return imageItem(source.image);
      if (source.kind === "commands") return listItem(source, `${label}, source ${slot}`);
      throw new Error(`${label}: its command list draws source ${slot}, whose pixels are only in a GPU texture ` +
        `(a ${source.kind} source: a WebGPU canvas, or an ImageBitmap of one). A Glint server without a GPU cannot ` +
        "send it (remote raster error 16); draw a 2D canvas or an image there");
    });
    const fonts = list.fonts.map((font) => fontFileItem(font.bytes));
    item = {
      kind: DATA.list,
      payload: null,
      identity: null,
      dependencies: [...sources.filter((source) => source !== null), ...fonts],
      write: () => listPayload(snapshot, sources.map((source) => source === null ? null : identityOf(source)),
        fonts.map(identityOf)),
    };
    lists.set(snapshot, item);
    return item;
  }

  // The data item of the document drawing `payload` (the messages of one
  // frame, src/raster-stream-server.js), which names the font files
  // `fonts` (items of fontFile): the connection sends them before it.
  const drawingItem = (payload, fonts) => ({ kind: DATA.drawing, payload, identity: null, dependencies: [], fonts });

  return Object.freeze({ item: listItem, drawing: drawingItem, fontFile: fontFileItem, identity: identityOf, payload: payloadOf });
}

// The payload of an image (data kind 1): a renderer image entry
// { width, height, descriptor, file }.
function imagePayload(entry) {
  const { descriptor } = entry;
  const file = carriedImageFile(entry);
  if (file !== null) {
    const payload = new Uint8Array(IMAGE_HEADER + file.byteLength);
    const view = new DataView(payload.buffer);
    view.setUint32(0, descriptor.width, true);
    view.setUint32(4, descriptor.height, true);
    payload[13] = SAMPLE_IMAGE_FILE;
    payload.set(file, IMAGE_HEADER);
    return payload;
  }
  const encoding = descriptor.colorEncoding;
  const pixels = new Uint8Array(descriptor.pixels.buffer, descriptor.pixels.byteOffset, descriptor.pixels.byteLength);
  const payload = new Uint8Array(IMAGE_HEADER + pixels.byteLength);
  const view = new DataView(payload.buffer);
  view.setUint32(0, descriptor.width, true);
  view.setUint32(4, descriptor.height, true);
  view.setUint32(8, descriptor.rowStride, true);
  payload.set([paintEnumValue("layout", descriptor.channelLayout), paintEnumValue("sample", descriptor.sampleType), descriptor.bitsPerSample,
    paintEnumValue("alpha", descriptor.alphaMode), paintEnumValue("transfer", encoding.transferFunction), paintEnumValue("primaries", encoding.primaries)], 12);
  view.setFloat64(18, encoding.transferFunction === "gamma" ? encoding.transferFunctionParameters : NaN, true);
  view.setFloat64(26, encoding.referenceWhiteLuminance, true);
  payload[34] = descriptor.sampleType === "float16" && descriptor.canvasToneMapping === "standard" ? 1 : 0;
  payload.set(pixels, IMAGE_HEADER);
  return payload;
}

// The payload of a command list (data kind 2): `snapshot` is { width,
// height, opaque, colorSpace, format, list }; `sources` the identity of
// each source row (null for none), `fonts` the identity of each font
// file, in row order.
function listPayload(snapshot, sources, fonts) {
  const { list } = snapshot;
  const blocks = list.payloads.reduce((sum, block) => sum + PIXEL_BLOCK_HEADER + block.bytes.byteLength, 0);
  const spans = SPANS.reduce((sum, span) => sum + list[span].byteLength, 0);
  const payload = new Uint8Array(LIST_HEADER + spans + sources.length * SOURCE_ROW + fonts.length * FONT_ROW + blocks);
  const view = new DataView(payload.buffer);
  view.setUint32(0, WIRE_RECORD_VERSION, true);
  view.setUint32(4, snapshot.width, true);
  view.setUint32(8, snapshot.height, true);
  payload[12] = wireIndex(FORMATS, snapshot.format, "bitmap format");
  payload[13] = wireIndex(COLOR_SPACES, snapshot.colorSpace, "color space");
  payload[14] = snapshot.opaque ? 1 : 0;
  SPANS.forEach((span, index) => view.setUint32(16 + index * 4, list[span].byteLength, true));
  view.setUint32(40, sources.length, true);
  view.setUint32(44, fonts.length, true);
  view.setUint32(48, list.payloads.length, true);
  let at = LIST_HEADER;
  for (const span of SPANS) {
    payload.set(list[span], at);
    at += list[span].byteLength;
  }
  sources.forEach((identity, slot) => {
    if (identity !== null) {
      const source = list.sources[slot];
      payload[at] = source.kind !== "image" ? SOURCE_KIND.list
        : source.image.drawing === undefined ? SOURCE_KIND.image : SOURCE_KIND.drawing;
      payload.set(identity, at + 1);
    }
    at += SOURCE_ROW;
  });
  list.fonts.forEach((font, index) => {
    payload.set(fonts[index], at);
    view.setUint32(at + 32, font.faceIndex, true);
    view.setUint32(at + 36, font.upem, true);
    view.setFloat64(at + 40, font.weight, true);
    view.setFloat64(at + 48, font.variationWidth, true);
    view.setFloat64(at + 56, font.variationSlant, true);
    view.setFloat64(at + 64, font.opticalSize, true);
    at += FONT_ROW;
  });
  for (const block of list.payloads) {
    view.setUint32(at, block.width, true);
    view.setUint32(at + 4, block.height, true);
    payload[at + 8] = wireIndex(FORMATS, block.format, "putImageData() format");
    payload.set(block.bytes, at + PIXEL_BLOCK_HEADER);
    at += PIXEL_BLOCK_HEADER + block.bytes.byteLength;
  }
  return payload;
}

function wireIndex(values, value, name) {
  const index = values.indexOf(value);
  if (index < 0) throw new RangeError(`A recorded canvas has the ${name} ${value}; Glint format 17 carries ${values.join(" and ")}`);
  return index;
}

// ------------------------------------------------------------- the client

// The Canvas data that one client endpoint holds, by identity (hex) and
// data kind, and the canvases it installed by engine image index. The
// renderer core checked each payload (remote_raster_apply) before it
// comes here. `drawDrawing(payload, identity)` gives the image entry of a
// document drawing (src/raster-drawing.js).
export function createCanvasHoldings(drawDrawing) {
  let held = new Map();
  let lists = [];
  let canvases = new Map();
  // After retire(): the holdings of the connection before, which a new
  // connection adopts by identity until releaseRetired().
  let retiredHeld = new Map();
  let retiredLists = [];
  let retiredCanvases = new Map();
  const key = (kind, identity) => `${kind}:${identity.toHex()}`;
  const get = (kind, identity) => {
    const value = held.get(key(kind, identity));
    if (value === undefined) throw new Error(`The client holds no Canvas data of kind ${kind} with identity ${identity.toHex()}`);
    return value;
  };

  return Object.freeze({
    // Keeps the Canvas data `payload` (a copy) of data kind `kind`; a
    // document drawing is the image entry of its bitmap.
    async add(kind, identity, payload) {
      const name = key(kind, identity);
      if (held.has(name)) return;
      if (retiredHeld.has(name)) {
        const value = retiredHeld.get(name);
        retiredHeld.delete(name);
        held.set(name, value);
        const listAt = retiredLists.indexOf(value);
        if (listAt >= 0) lists.push(...retiredLists.splice(listAt, 1));
        return;
      }
      if (kind === DATA.fontFile) held.set(name, payload);
      else if (kind === DATA.image) held.set(name, await readImage(payload));
      else if (kind === DATA.drawing) held.set(name, await drawDrawing(payload, identity, (file) => get(DATA.fontFile, file)));
      else {
        const source = readList(payload, get);
        lists.push(source);
        held.set(name, source);
      }
    },
    // The canvas entry of the command list `identity`, or the image entry
    // of the document drawing `identity`, at image index `imageIndex`: it
    // replaces the canvas there. With `adopt` (the runtime holds at that
    // index the image of the connection before a retire()), the canvas of
    // that connection at that index with that identity stays: `adopted` is
    // then true.
    canvas(imageIndex, identity, adopt = false) {
      canvases.get(imageIndex)?.canvas.release();
      canvases.delete(imageIndex);
      const drawing = held.get(key(DATA.drawing, identity));
      if (drawing !== undefined) return { entry: drawing, adopted: false };
      const name = key(DATA.list, identity);
      const retired = retiredCanvases.get(imageIndex);
      if (adopt && retired?.name === name) {
        retiredCanvases.delete(imageIndex);
        canvases.set(imageIndex, retired);
        return { entry: retired.canvas, adopted: true };
      }
      const canvas = createRecordedCanvas(get(DATA.list, identity));
      canvases.set(imageIndex, { canvas, name });
      return { entry: canvas, adopted: false };
    },
    // Releases the canvas at `imageIndex`, when one is there.
    release(imageIndex) {
      canvases.get(imageIndex)?.canvas.release();
      canvases.delete(imageIndex);
    },
    // A new connection starts: the holdings wait for it to adopt them.
    retire() {
      this.releaseRetired();
      retiredHeld = held;
      retiredLists = lists;
      retiredCanvases = canvases;
      held = new Map();
      lists = [];
      canvases = new Map();
    },
    // Releases the holdings of the connection before that the new one did
    // not adopt.
    releaseRetired() {
      for (const { canvas } of retiredCanvases.values()) canvas.release();
      retiredCanvases.clear();
      for (const source of retiredLists) releaseRecordedList(source);
      retiredLists = [];
      retiredHeld.clear();
    },
    // Releases every canvas and the bitmaps of every list.
    close() {
      this.releaseRetired();
      for (const { canvas } of canvases.values()) canvas.release();
      canvases.clear();
      for (const source of lists) releaseRecordedList(source);
      lists.length = 0;
      held.clear();
    },
  });
}

// The name of `value` in the enumeration `name` of an image descriptor.
const enumName = paintEnumName;

// The renderer image entry of an image payload (data kind 1).
async function readImage(payload) {
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  if (payload[13] === SAMPLE_IMAGE_FILE) {
    const width = view.getUint32(0, true);
    const height = view.getUint32(4, true);
    const refuse = (byte, value, cause) => Object.assign(
      new RemoteRasterError("canvas data", glintConstant("REMOTE_RASTER_ERROR_CANVAS_LAYOUT"), byte, value), { cause });
    return { width, height, descriptor: await decodeCarriedImageFile(payload.slice(IMAGE_HEADER), width, height, refuse) };
  }
  const sampleType = enumName("sample", payload[13]);
  const transferFunction = enumName("transfer", payload[16]);
  const ArrayType = SAMPLE_TYPES[sampleType].arrayConstructor;
  const pixels = payload.slice(IMAGE_HEADER);
  const descriptor = {
    width: view.getUint32(0, true),
    height: view.getUint32(4, true),
    rowStride: view.getUint32(8, true),
    pixels: new ArrayType(pixels.buffer, 0, pixels.byteLength / ArrayType.BYTES_PER_ELEMENT),
    channelLayout: enumName("layout", payload[12]),
    sampleType,
    bitsPerSample: payload[14],
    colorEncoding: {
      primaries: enumName("primaries", payload[17]),
      transferFunction,
      transferFunctionParameters: transferFunction === "gamma" ? view.getFloat64(18, true) : null,
      whitePoint: "d65",
      referenceWhiteLuminance: view.getFloat64(26, true),
      profile: null,
    },
    alphaMode: enumName("alpha", payload[15]),
    metadata: {},
    ...(payload[34] === 1 ? { canvasToneMapping: "standard" } : {}),
  };
  return { width: descriptor.width, height: descriptor.height, descriptor };
}

// The source (Sandom's recordedListSource) of a command list payload
// (data kind 2); `get(kind, identity)` gives held data.
function readList(payload, get) {
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  let at = LIST_HEADER;
  const list = {};
  SPANS.forEach((span, index) => {
    const length = view.getUint32(16 + index * 4, true);
    list[span] = payload.slice(at, at + length);
    at += length;
  });
  list.sources = Array.from({ length: view.getUint32(40, true) }, () => {
    const kind = payload[at];
    const identity = payload.subarray(at + 1, at + SOURCE_ROW);
    at += SOURCE_ROW;
    if (kind === SOURCE_KIND.none) return null;
    if (kind === SOURCE_KIND.image) return { kind: "image", image: get(DATA.image, identity), references: 1 };
    if (kind === SOURCE_KIND.drawing) return { kind: "image", image: get(DATA.drawing, identity), references: 1 };
    return get(DATA.list, identity);
  });
  list.fonts = Array.from({ length: view.getUint32(44, true) }, () => {
    const font = {
      bytes: get(DATA.fontFile, payload.subarray(at, at + 32)),
      faceIndex: view.getUint32(at + 32, true),
      upem: view.getUint32(at + 36, true),
      weight: view.getFloat64(at + 40, true),
      variationWidth: view.getFloat64(at + 48, true),
      variationSlant: view.getFloat64(at + 56, true),
      opticalSize: view.getFloat64(at + 64, true),
    };
    at += FONT_ROW;
    return font;
  });
  list.payloads = Array.from({ length: view.getUint32(48, true) }, () => {
    const width = view.getUint32(at, true);
    const height = view.getUint32(at + 4, true);
    const format = FORMATS[payload[at + 8]];
    const length = width * height * (format === "rgba16float" ? 8 : 4);
    const bytes = payload.slice(at + PIXEL_BLOCK_HEADER, at + PIXEL_BLOCK_HEADER + length);
    at += PIXEL_BLOCK_HEADER + length;
    return { width, height, format, bytes };
  });
  return recordedListSource({
    width: view.getUint32(4, true),
    height: view.getUint32(8, true),
    format: FORMATS[payload[12]],
    colorSpace: COLOR_SPACES[payload[13]],
    opaque: payload[14] === 1,
    list,
  });
}
