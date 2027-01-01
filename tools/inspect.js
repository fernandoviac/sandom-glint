// Reads a Glint clip (docs/clips.md) with tools/glint-clips.js and writes
// one JSON line for its Header, then one for each record with its Glint
// message: the message's byte offset, kind, name and body length, and the
// fields of the kinds that this tool reads. With codec none, the tool
// checks the payload of each Font, Glyphs, Path, Color glyph and Canvas
// data message, keeps the font files that the file ranges write, and
// decodes the six streams of every Keyframe and Delta with the record
// tables of docs/streams.md and validates them against the resources
// before them (tools/glint-streams.js). The line of a frame then gives the
// byte length of each stream and the number of records of each kind; with
// --records, each decoded record follows as one JSON line. A malformed
// clip record throws with its offset and the error code of docs/clips.md;
// a malformed message throws with its byte offset and its error code of
// docs/specification.md, "Errors"; a malformed stream record throws with
// the stream, its byte offset in the stream and the value.
//
//   deno run --allow-read tools/inspect.js [--records] <clip path>

import { readClip } from "./glint-clips.js";
import { decodeStreams, IMAGE_KIND_SPACES, PATH_KIND_SPACES, readRecordTables, StreamError } from "./glint-streams.js";
import { f32Steps, pathBounds } from "./glint-path-bounds.js";

export const FORMAT_VERSION = 17;

export const KINDS = new Map([
  [1, "Hello"], [2, "Configuration"], [3, "Font"], [4, "Image"], [5, "Image release"], [6, "Path"],
  [7, "Keyframe"], [8, "Delta"], [9, "Acknowledge"], [10, "Input"], [11, "Size"], [12, "Document state"],
  [13, "Glyphs"], [14, "Color glyph"], [15, "Take control"], [16, "Session state"], [17, "Variation"], [18, "Canvas data"],
  [19, "Canvas"], [20, "Refused"], [21, "Request control"], [22, "Control request"], [23, "Control answer"],
  [24, "Folder shared"], [25, "Folder closed"], [26, "Folder request"], [27, "Folder answer"],
]);
// The kinds of the resource messages: the server messages that a frame can
// read (Configuration, Font, Image, Image release, Path, Glyphs, Color
// glyph, Variation, Canvas data, Canvas).
const RESOURCE_KINDS = new Set([2, 3, 4, 5, 6, 13, 14, 17, 18, 19]);
// The kinds of the messages of a document drawing after its Configuration:
// Font, Image, Path, Keyframe, Glyphs, Color glyph, Variation, Canvas
// data and Canvas.
const DRAWING_KINDS = new Set([3, 4, 6, 7, 13, 14, 17, 18, 19]);

// The record layouts of the stream tables (docs/streams.md, beside the tools
// as ../docs/streams.md). Deno reads the file; a browser fetches it, so the
// decoder of the site runs this module unchanged.
async function readText(url) {
  if (url.protocol === "file:") return await Deno.readTextFile(url);
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url} answered HTTP ${response.status}`);
  return await response.text();
}
export const RECORDS = readRecordTables(await readText(new URL("../docs/streams.md", import.meta.url)));

const STREAM_COUNT = 6;
const CODEC_NONE = 4;
// Delta operation bytes: a COPY is the stream index, an INSERT 8 + the
// stream index, and 255 ends the operations.
const DELTA_INSERT = 8;
const DELTA_END = 255;
// A Color glyph body: the fixed fields end at byte 49; the path row count
// is the u32 at byte 45; a path row is 24 bytes and starts with its font
// (docs/resources.md, "Color glyph"). The n-th Color glyph message of the
// connection installs cache slot n, the n-th path row path slot n.
const COLOR_GLYPH_FIXED = 49;
const COLOR_GLYPH_ROW_COUNT = 45;
const COLOR_GLYPH_PATH_ROW = 24;
const COLOR_GLYPH_CACHE_SLOTS = 16128;
const COLOR_GLYPH_PATH_SLOTS = 16384;
// The operations of a color glyph program (docs/resources.md, "Program
// operations"): the name and the length of each code; 0 is any length,
// and a FILL is 68 bytes, or 112 + 24 × stops with a gradient.
const PROGRAM_OPERATIONS = [
  ["NOP", 0], ["FILL", 68], ["PUSH_GROUP", 16], ["POP_GROUP", 4], ["PUSH_CLIP", 44], ["POP_CLIP", 4], ["PUSH_MASK", 32], ["POP_MASK", 4],
];
const PROGRAM_HEADER = 8;
const PROGRAM_DEPTH = 32;
const FILL_TEXT_COLOR = 0x01;
const FILL_GRADIENT = 0x02;
const FILL_GRADIENT_FIXED = 112;
const FILL_STOP = 24;
const FILL_STOP_LIMIT = 255;
// The opening operation of each closing one: groups, clips and masks.
const PROGRAM_OPENERS = new Map([[3, 2], [5, 4], [7, 6]]);
// A Configuration body (docs/resources.md, "Configuration (2)").
const CONFIGURATION_BODY = 61;
// A file range of a Font or Glyphs payload: file offset u32, length u32,
// then the bytes (docs/resources.md, "File ranges").
const RANGE_HEADER = 8;
// A Font body: face index, file source and file length (u32 each), the
// file identity (the SHA-256 of the whole file, 32 bytes), the axis count
// (u16), then 6 bytes for each axis: tag u32, coordinate i16
// (docs/resources.md, "Font").
const FONT_IDENTITY = 12;
const FONT_AXIS_COUNT = 44;
const FONT_FIXED = 46;
const FONT_AXIS_RECORD = 6;
const COORDINATE_LIMIT = 16384;
const TEXT_AXES = new Set([0x77676874, 0x6f70737a]);
const FONT_LIMIT = 512;
const FILE_SOURCE_NEW = 0xFFFFFFFF;
// The file source of a Font message of a document drawing whose file is
// Canvas data of data kind 0 of the connection that carries the drawing.
const FILE_SOURCE_CANVAS_DATA = 0xFFFFFFFE;
// An Image body: 41 bytes before the pixels; a glyph bitmap (entry kind 1)
// inserts a 20-byte glyph box after byte 5 (docs/resources.md, "Image").
// The image index is in the space of the entry kind.
const IMAGE_FIXED = 41;
const IMAGE_GLYPH_BOX = 20;
// An Image release body: image index u32, entry kind u8.
const IMAGE_RELEASE_BODY = 5;
// The enumerations of an Image body of entry kind 0: [field, body byte,
// largest value]. The image of a Canvas data message has the same fields
// at its header byte, 6 bytes earlier.
const IMAGE_ENUMERATIONS = [
  ["channelLayout", 18, 3], ["sampleType", 19, 4], ["alphaMode", 21, 2], ["transferFunction", 22, 6], ["primaries", 23, 6],
];
// The sample type of a payload that is an image file (docs/resources.md,
// "Image files"), and the first bytes of the files that a message carries.
const SAMPLE_IMAGE_FILE = 4;
const IMAGE_FILES = [
  ["jpeg", (file) => file[0] === 0xFF && file[1] === 0xD8 && file[2] === 0xFF],
  ["png", (file) => [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A].every((byte, index) => file[index] === byte)],
  ["webp", (file) => new TextDecoder().decode(file.subarray(0, 4)) === "RIFF" && new TextDecoder().decode(file.subarray(8, 12)) === "WEBP"],
];
const CHANNELS = [1, 2, 3, 4];
const SAMPLE_BYTES = [1, 2, 2, 4];
// A Path body: path index u32, path kind u8, then the compressed part. A
// Path payload: the 40-byte record (its bounds at bytes 24 to 39), the
// path text and the f32 dashes (docs/resources.md, "Path"). Each bound is
// within one f32 step of the bounds that tools/glint-path-bounds.js
// computes, else error 13.
// Canvas data (18) and Canvas (19) (docs/resources.md): the identity and
// the data kind before the compressed part, the Canvas body, the parts of
// a command list, and the messages of a document drawing.
const CANVAS_DATA_FIXED = 33;
const CANVAS_BODY = 36;
const CANVAS_DATA_KINDS = ["font file", "image", "command list", "document drawing"];
const CANVAS_IMAGE_HEADER = 35;
const CANVAS_IMAGE_SHIFT = 6;
const CANVAS_LIST_HEADER = 52;
const CANVAS_RECORD_VERSION = 1;
const CANVAS_SPAN_RECORDS = [128, 8, 32, 32, 8, 16];
const CANVAS_SOURCE_ROW = 33;
const CANVAS_FONT_ROW = 72;
const CANVAS_PIXEL_BLOCK_HEADER = 9;
const IDENTITY_DIFFERS = 0xFFFFFFFF;
const PATH_FIXED = 5;
const PATH_RECORD = 40;
const COLOR_GLYPH_LAYER_PATH_KIND = 1;

// A little-endian LEB128 varint of at most five bytes at `offset`:
// { value, length }.
export function readVarint(bytes, offset) {
  let value = 0;
  for (let index = 0; index < 5; index++) {
    if (offset + index >= bytes.length) {
      throw new RangeError(`The varint at byte ${offset} runs past the end of the ${bytes.length} bytes`);
    }
    const byte = bytes[offset + index];
    value += (byte & 0x7f) * 2 ** (7 * index);
    if ((byte & 0x80) === 0) return { value, length: index + 1 };
  }
  throw new RangeError(`The varint at byte ${offset} is longer than five bytes`);
}

// The messages of `bytes`, in order. A decoded Keyframe or Delta holds its
// records in `frame` (tools/glint-streams.js, decodeStreams).
export function readMessages(bytes, records = RECORDS) {
  const reader = createMessageReader(records);
  const messages = [];
  for (let offset = 0; offset < bytes.length;) {
    const message = reader.read(bytes, offset);
    messages.push(message);
    offset = message.end;
    delete message.end;
  }
  return messages;
}

// A reader of the messages of one connection, in order: read(bytes,
// offset) reads the message at `offset` of `bytes` and returns its fields,
// with `end`, the offset after it. Its errors name `offset`. With codec
// none, it decodes the streams of each Keyframe, and of each Delta from
// the frame that the Delta names as its base. `codec` is the codec before
// a Hello: codec none for the messages of a document drawing.
export function createMessageReader(records = RECORDS, { codec: startCodec = null, canvasData = null } = {}) {
  const resources = {
    fontCount: 0,
    variationKeyCount: 0,
    images: IMAGE_KIND_SPACES.map(() => new Set()),
    paths: PATH_KIND_SPACES.map(() => new Set()),
    colorGlyphCount: 0,
    pathSlotCount: 0,
    // The Canvas data of the connection: "<data kind>:<identity hex>".
    canvasData: new Set(),
    // The font file of each font number: the bytes that the file ranges
    // of its Font and Glyphs messages wrote, 0 elsewhere. The instances
    // of one file share it.
    files: [],
  };
  let codec = startCodec;
  // The resource messages so far: a frame names their count.
  let resourceCount = 0;
  // The six streams of each decoded frame that a later Delta can name, by
  // sequence.
  const frames = new Map();
  const decodeFrame = (message, streams, offset) => {
    message.streamLengths = streams.map((stream) => stream.length);
    try {
      message.frame = decodeStreams(streams, records, resources);
    } catch (error) {
      if (error instanceof StreamError) error.message = `The ${message.name} at byte ${offset}: ${error.message}`;
      throw error;
    }
    message.records = recordCounts(message.frame);
    frames.set(message.sequence, streams);
  };
  const read = (bytes, offset) => {
    const kind = bytes[offset];
    const name = KINDS.get(kind);
    if (name === undefined) throw new RangeError(`The message at byte ${offset} has kind ${kind}; the kinds are 1 to ${KINDS.size}`);
    const length = readVarint(bytes, offset + 1);
    const bodyStart = offset + 1 + length.length;
    const bodyEnd = bodyStart + length.value;
    if (bodyEnd > bytes.length) {
      throw new RangeError(`The ${name} message at byte ${offset} has a body of ${length.value} bytes; only ${bytes.length - bodyStart} remain`);
    }
    const body = bytes.subarray(bodyStart, bodyEnd);
    const view = new DataView(body.buffer, body.byteOffset, body.byteLength);
    const message = { offset, kind, name, bodyLength: body.length };
    const u32 = (at) => {
      if (at + 4 > body.length) throw new RangeError(`The ${name} message at byte ${offset} ends before its field at body byte ${at}`);
      return view.getUint32(at, true);
    };
    if (kind === 1) {
      // The format count, each format, the codec bits.
      const count = body.length === 0 ? 0 : body[0];
      if (body.length !== 2 + 4 * count) {
        throw new RangeError(`The Hello message at byte ${offset} has ${body.length} body bytes; its ${count} formats and codec byte take ${2 + 4 * count} (error ${body.length < 2 + 4 * count ? 3 : 19})`);
      }
      message.formats = Array.from({ length: count }, (_, index) => u32(1 + 4 * index));
      message.codecs = body[1 + 4 * count];
      if (!message.formats.includes(FORMAT_VERSION)) {
        throw new RangeError(`The Hello message at byte ${offset} names format versions ${message.formats.join(", ") || "none"}; this tool reads format version ${FORMAT_VERSION} only (error 10). Record the document again with a server of format version ${FORMAT_VERSION}`);
      }
      message.formatVersion = FORMAT_VERSION;
      codec = message.codecs;
    } else if (kind === 2) {
      Object.assign(message, readConfiguration(body, view, offset));
    } else if (kind === 7) {
      message.sequence = u32(0);
      message.commandRevision = u32(4);
      message.resourceMessages = u32(8);
      checkCommandRevision(message);
      checkResourceMessages(message, offset, resourceCount);
      frames.clear();
      if (codec === CODEC_NONE) decodeFrame(message, readStreams(body.subarray(12), offset), offset);
    } else if (kind === 8) {
      message.sequence = u32(0);
      message.baseSequence = u32(4);
      message.commandRevision = u32(8);
      message.resourceMessages = u32(12);
      checkCommandRevision(message);
      checkResourceMessages(message, offset, resourceCount);
      if (codec === CODEC_NONE) {
        const base = frames.get(message.baseSequence);
        if (base === undefined) {
          throw new RangeError(`The Delta at byte ${offset} names base frame ${message.baseSequence}, which no earlier frame of the bytes is (error 7)`);
        }
        // The frames before the base are no Delta's base any more.
        for (const sequence of frames.keys()) if (sequence < message.baseSequence) frames.delete(sequence);
        decodeFrame(message, applyDelta(base, body.subarray(16), offset), offset);
      }
    } else if (kind === 16) {
      if (body.length < 13) throw new RangeError(`The Session state message at byte ${offset} has ${body.length} body bytes; it has 13`);
      message.role = body[0] === 1 ? "controller" : "viewer";
      message.clients = u32(1);
      message.grants = (BigInt(u32(9)) << 32n | BigInt(u32(5))).toString(2);
    } else if (kind === 17) {
      Object.assign(message, readVariation(body, view, offset, resources.variationKeyCount));
      resources.variationKeyCount++;
    } else if (kind === 3) {
      Object.assign(message, readFont(body, view, offset, resources.fontCount, canvasData));
      // A font of a drawing whose file is Canvas data has the whole file,
      // which the drawing does not carry.
      const file = message.fileSource === FILE_SOURCE_NEW || message.fileSource === FILE_SOURCE_CANVAS_DATA
        ? { bytes: new Uint8Array(message.fileLength), identity: message.fileIdentity }
        : resources.files[message.fileSource];
      resources.files.push(file);
      if (codec === CODEC_NONE) {
        const ranges = writeRanges(file.bytes, body.subarray(FONT_FIXED + FONT_AXIS_RECORD * message.axes.length), `The Font message at byte ${offset}`);
        message.ranges = ranges.length;
        message.wholeFile = message.fileSource === FILE_SOURCE_CANVAS_DATA ||
          ranges.some(([at, length]) => at === 0 && length === file.bytes.length);
      }
      resources.fontCount++;
    } else if (kind === 4) {
      Object.assign(message, readImage(body, view, offset, codec === CODEC_NONE));
      resources.images[message.entryKind].add(message.image);
    } else if (kind === 5) {
      if (body.length !== IMAGE_RELEASE_BODY) {
        throw new RangeError(`The Image release message at byte ${offset} has ${body.length} body bytes; its body is the ${IMAGE_RELEASE_BODY} bytes of the image index and the entry kind (error 3)`);
      }
      message.image = u32(0);
      message.entryKind = body[4];
      checkIndex(message.image, message.entryKind, IMAGE_KIND_SPACES, `The Image release message at byte ${offset}`, "entry kind");
      resources.images[message.entryKind].delete(message.image);
    } else if (kind === 6) {
      if (body.length < PATH_FIXED) {
        throw new RangeError(`The Path message at byte ${offset} has ${body.length} body bytes; the path index and the path kind take ${PATH_FIXED} (error 3)`);
      }
      message.path = u32(0);
      message.pathKind = body[4];
      checkIndex(message.path, message.pathKind, PATH_KIND_SPACES, `The Path message at byte ${offset}`, "path kind");
      if (message.pathKind === COLOR_GLYPH_LAYER_PATH_KIND) {
        const layers = resources.paths[COLOR_GLYPH_LAYER_PATH_KIND];
        if (!layers.has(message.path) && message.path !== layers.size) {
          throw new RangeError(`The Path message at byte ${offset} names color glyph layer path ${message.path}; the connection numbers these paths in the order of their first Path message, so a new one is path ${layers.size}`);
        }
      }
      if (codec === CODEC_NONE) Object.assign(message, readPathPayload(body.subarray(PATH_FIXED), offset));
      resources.paths[message.pathKind].add(message.path);
    } else if (kind === 13) {
      message.font = u32(0);
      checkFont(message.font, `The Glyphs message at byte ${offset}`, resources.fontCount);
      if (codec === CODEC_NONE) {
        message.ranges = writeRanges(resources.files[message.font].bytes, body.subarray(4), `The Glyphs message at byte ${offset}`).length;
      }
    } else if (kind === 14) {
      if (body.length < COLOR_GLYPH_FIXED) {
        throw new RangeError(`The Color glyph message at byte ${offset} has ${body.length} body bytes; its fields take ${COLOR_GLYPH_FIXED} (error 3)`);
      }
      message.slot = resources.colorGlyphCount;
      if (message.slot >= COLOR_GLYPH_CACHE_SLOTS) {
        throw new RangeError(`The Color glyph message at byte ${offset} is the ${message.slot + 1}th Color glyph message of the connection; a connection has ${COLOR_GLYPH_CACHE_SLOTS} cache slots (error 20)`);
      }
      message.font = u32(0);
      checkFont(message.font, `The Color glyph message at byte ${offset}`, resources.fontCount);
      resources.colorGlyphCount++;
      if (codec === CODEC_NONE) {
        const rows = u32(COLOR_GLYPH_ROW_COUNT);
        const payload = body.subarray(COLOR_GLYPH_FIXED);
        if (payload.length < rows * COLOR_GLYPH_PATH_ROW + PROGRAM_HEADER) {
          throw new RangeError(`The Color glyph message at byte ${offset} has a ${payload.length}-byte payload; its ${rows} path rows and the program header take ${rows * COLOR_GLYPH_PATH_ROW + PROGRAM_HEADER} (error 3)`);
        }
        message.pathSlots = [];
        for (let row = 0; row < rows; row++) {
          const at = COLOR_GLYPH_FIXED + row * COLOR_GLYPH_PATH_ROW;
          if (resources.pathSlotCount >= COLOR_GLYPH_PATH_SLOTS) {
            throw new RangeError(`Path row ${row} of the Color glyph message at byte ${offset} is path row ${resources.pathSlotCount} of the connection; a connection has ${COLOR_GLYPH_PATH_SLOTS} path slots (error 20)`);
          }
          checkFont(u32(at), `Path row ${row} of the Color glyph message at byte ${offset}`, resources.fontCount);
          message.pathSlots.push(resources.pathSlotCount++);
        }
        message.operations = readProgram(payload.subarray(rows * COLOR_GLYPH_PATH_ROW), resources.pathSlotCount, `The Color glyph message at byte ${offset}`);
      }
    } else if (kind === 18) {
      if (body.length < CANVAS_DATA_FIXED) {
        throw new RangeError(`The Canvas data message at byte ${offset} has ${body.length} body bytes; its identity and data kind take ${CANVAS_DATA_FIXED} (error 3)`);
      }
      message.identity = hex(body.subarray(0, 32));
      message.dataKind = body[32];
      if (message.dataKind >= CANVAS_DATA_KINDS.length) {
        throw new RangeError(`The Canvas data message at byte ${offset} has data kind ${message.dataKind}; the kinds are 0 to ${CANVAS_DATA_KINDS.length - 1} (error 36)`);
      }
      message.data = CANVAS_DATA_KINDS[message.dataKind];
      if (codec === CODEC_NONE) {
        const payload = body.subarray(CANVAS_DATA_FIXED);
        if (hex(sha256(payload)) !== message.identity) {
          throw new RangeError(`The Canvas data message at byte ${offset} has identity ${message.identity}; the SHA-256 of its payload is ${hex(sha256(payload))} (error 37, value ${IDENTITY_DIFFERS})`);
        }
        Object.assign(message, readCanvasPayload(payload, message.dataKind, offset, canvasData ?? resources.canvasData, records));
      }
      resources.canvasData.add(`${message.dataKind}:${message.identity}`);
    } else if (kind === 19) {
      if (body.length !== CANVAS_BODY) {
        throw new RangeError(`The Canvas message at byte ${offset} has ${body.length} body bytes; its body is ${CANVAS_BODY} (error 3)`);
      }
      message.image = u32(0);
      message.list = hex(body.subarray(4, 36));
      checkIndex(message.image, 0, IMAGE_KIND_SPACES, `The Canvas message at byte ${offset}`, "entry kind");
      if (!resources.canvasData.has(`2:${message.list}`) && !resources.canvasData.has(`3:${message.list}`)) {
        throw new RangeError(`The Canvas message at byte ${offset} names command list or document drawing ${message.list}, which no earlier Canvas data message installed (error 37, value 2, offset 4)`);
      }
      resources.images[0].add(message.image);
    } else if (kind === 9) {
      message.sequence = u32(0);
    }
    if (RESOURCE_KINDS.has(kind)) resourceCount++;
    message.end = bodyEnd;
    return message;
  };
  return { read };
}

// The messages of a document drawing (docs/resources.md, "Document drawing
// (data kind 3)"), read as the messages of a connection of their own with
// codec none: a Configuration, resource messages and one Keyframe, which
// the reader decodes. Returns the drawing's bitmap size and its messages.
function readDrawing(payload, where, records, canvasData) {
  const reader = createMessageReader(records, { codec: CODEC_NONE, canvasData });
  const messages = [];
  for (let offset = 0; offset < payload.length;) {
    const kind = payload[offset];
    const first = messages.length === 0;
    if (first ? kind !== 2 : !DRAWING_KINDS.has(kind)) {
      throw new RangeError(`${where}: the document drawing has a ${KINDS.get(kind) ?? `kind ${kind}`} message at payload byte ${offset}; ` +
        "a drawing holds a Configuration, then resource messages, then one Keyframe (error 36)");
    }
    let message;
    try {
      message = reader.read(payload, offset);
    } catch (error) {
      if (error instanceof RangeError) error.message = `${where}, document drawing: ${error.message}`;
      throw error;
    }
    if (kind === 7 && message.end !== payload.length) {
      throw new RangeError(`${where}: the Keyframe of the document drawing at payload byte ${offset} is not its last message (error 36)`);
    }
    // The target size of the Configuration: the bitmap of the drawing.
    if (first) {
      const view = new DataView(payload.buffer, payload.byteOffset + message.end - message.bodyLength, message.bodyLength);
      message.width = view.getUint32(0, true);
      message.height = view.getUint32(4, true);
    }
    offset = message.end;
    delete message.end;
    messages.push(message);
  }
  if (messages.length < 2 || messages.at(-1).kind !== 7) {
    throw new RangeError(`${where}: the document drawing of ${payload.length} bytes does not end with a Keyframe (error 36)`);
  }
  return { width: messages[0].width, height: messages[0].height, messages };
}

// The 64 hexadecimal digits of a 32-byte identity.
function hex(bytes) {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

// The SHA-256 (FIPS 180-4) of `bytes`, as 32 bytes. The decoder of the
// site runs this module in a page, so the tool computes the hash itself
// and does not use a runtime's asynchronous digest.
const SHA256_ROUNDS = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);
export function sha256(bytes) {
  const blocks = Math.ceil((bytes.length + 9) / 64);
  const padded = new Uint8Array(blocks * 64);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const padding = new DataView(padded.buffer);
  padding.setUint32(padded.length - 8, Math.floor(bytes.length / 0x20000000), false);
  padding.setUint32(padded.length - 4, (bytes.length * 8) >>> 0, false);
  const state = new Uint32Array([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]);
  const words = new Uint32Array(64);
  const rotate = (value, count) => (value >>> count) | (value << (32 - count));
  for (let block = 0; block < blocks; block++) {
    for (let index = 0; index < 16; index++) words[index] = padding.getUint32(block * 64 + index * 4, false);
    for (let index = 16; index < 64; index++) {
      const low = words[index - 15];
      const high = words[index - 2];
      words[index] = words[index - 16] + (rotate(low, 7) ^ rotate(low, 18) ^ (low >>> 3)) + words[index - 7] +
        (rotate(high, 17) ^ rotate(high, 19) ^ (high >>> 10));
    }
    let [a, b, c, d, e, f, g, h] = state;
    for (let index = 0; index < 64; index++) {
      const first = (h + (rotate(e, 6) ^ rotate(e, 11) ^ rotate(e, 25)) + ((e & f) ^ (~e & g)) + SHA256_ROUNDS[index] + words[index]) >>> 0;
      const second = ((rotate(a, 2) ^ rotate(a, 13) ^ rotate(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) >>> 0;
      [h, g, f, e, d, c, b, a] = [g, f, e, (d + first) >>> 0, c, b, a, (first + second) >>> 0];
    }
    for (const [index, value] of [a, b, c, d, e, f, g, h].entries()) state[index] += value;
  }
  const digest = new Uint8Array(32);
  const view = new DataView(digest.buffer);
  state.forEach((value, index) => view.setUint32(index * 4, value, false));
  return digest;
}

// The fields of a Configuration body (docs/resources.md, "Configuration
// (2)").
function readConfiguration(body, view, offset) {
  if (body.length < CONFIGURATION_BODY) {
    throw new RangeError(`The Configuration message at byte ${offset} has ${body.length} body bytes; its fields take ${CONFIGURATION_BODY} (error 3)`);
  }
  const f32 = (at) => view.getFloat32(at, true);
  return {
    width: view.getUint32(0, true),
    height: view.getUint32(4, true),
    deviceScale: f32(8),
    renderMode: body[12],
    visible: [13, 17, 21, 25].map(f32),
    background: [29, 33, 37, 41].map(f32),
    thickening: [45, 49].map(f32),
    page: { index: view.getUint32(53, true), count: view.getUint32(57, true) },
  };
}

// Writes the file ranges of a Font or Glyphs `payload` into the font
// file `file` (docs/resources.md, "File ranges" and "Lifetimes") and gives
// [file offset, length] of each range. A range that the payload cuts is
// error 3; a range past the file, or whose bytes differ from nonzero bytes
// that the file holds, is error 17.
function writeRanges(file, payload, where) {
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  const ranges = [];
  for (let at = 0; at < payload.length;) {
    if (at + RANGE_HEADER > payload.length) throw new RangeError(`${where}: the payload ends in the header of the file range at payload byte ${at} (error 3)`);
    const start = view.getUint32(at, true);
    const length = view.getUint32(at + 4, true);
    const bytes = payload.subarray(at + RANGE_HEADER, at + RANGE_HEADER + length);
    if (bytes.length !== length) throw new RangeError(`${where}: the ${length}-byte file range at payload byte ${at} ends past the payload (error 3)`);
    if (start + length > file.length) {
      throw new RangeError(`${where}: the ${length}-byte file range at file offset ${start} ends past the ${file.length}-byte file (error 17, value ${length}, offset ${start})`);
    }
    for (let index = 0; index < length; index++) {
      const held = file[start + index];
      if (held !== 0 && held !== bytes[index]) {
        throw new RangeError(`${where}: the ${length}-byte file range at file offset ${start} has ${bytes[index]} at file byte ${start + index}, where the file holds ${held}: the data is inconsistent (error 17, value ${length}, offset ${start})`);
      }
    }
    file.set(bytes, start);
    ranges.push([start, length]);
    at += RANGE_HEADER + length;
  }
  return ranges;
}

// The operations of a color glyph program (`program`: the operation
// length, the text color flag and the operations), checked against the
// rules of docs/resources.md, "Program operations" (error 20). The path
// slots 0 to `pathSlots` − 1 are installed. Gives the name of each
// operation; a FILL also names its text color and its gradient.
function readProgram(program, pathSlots, where) {
  const view = new DataView(program.buffer, program.byteOffset, program.byteLength);
  const length = view.getUint32(0, true);
  if (PROGRAM_HEADER + length !== program.length) {
    throw new RangeError(`${where}: the program has an operation length of ${length}; the payload holds ${program.length - PROGRAM_HEADER} bytes of operations (error 3)`);
  }
  const fail = (at, value, rule) => new RangeError(`${where}: the operation at program byte ${PROGRAM_HEADER + at} has ${rule} (error 20, value ${value})`);
  const operations = [];
  const open = [];
  for (let at = PROGRAM_HEADER; at < program.length;) {
    const header = view.getUint32(at, true);
    const code = header & 0xFF;
    const size = header >>> 8;
    if (size < 4 || at + size > program.length) throw fail(at - PROGRAM_HEADER, size, `the length ${size}, below 4 or past the program`);
    if (code >= PROGRAM_OPERATIONS.length) throw fail(at - PROGRAM_HEADER, code, `the unknown code ${code}`);
    const [name, codeLength] = PROGRAM_OPERATIONS[code];
    let operation = name;
    if (code === 1) {
      const flags = view.getUint32(at + 8, true);
      const stops = (flags & FILL_GRADIENT) !== 0 ? view.getUint32(at + 104, true) : 0;
      const expected = (flags & FILL_GRADIENT) !== 0 ? FILL_GRADIENT_FIXED + FILL_STOP * stops : codeLength;
      if ((flags & FILL_GRADIENT) !== 0 && (stops === 0 || stops > FILL_STOP_LIMIT)) throw fail(at - PROGRAM_HEADER, stops, `a stop count of ${stops}, not 1 to ${FILL_STOP_LIMIT}`);
      if (size !== expected) throw fail(at - PROGRAM_HEADER, size, `the length ${size}; a FILL of ${stops} stops is ${expected}`);
      if ((flags & FILL_TEXT_COLOR) !== 0) operation += " text color";
      if ((flags & FILL_GRADIENT) !== 0) {
        const kind = view.getUint32(at + 68, true);
        operation += ` gradient ${kind & 0x3F}${(kind & 0x40) !== 0 ? " reflect" : ""}${(kind & 0x80) !== 0 ? " repeat" : ""}`;
      }
    } else if (codeLength !== 0 && size !== codeLength) {
      throw fail(at - PROGRAM_HEADER, size, `the length ${size}; ${name} is ${codeLength}`);
    }
    if (code === 1 || code === 6) {
      const slot = view.getUint32(at + 4, true);
      if (slot >= pathSlots) throw fail(at - PROGRAM_HEADER, slot, `path slot ${slot}, which no path row installed`);
    }
    if (code === 2 || code === 4 || code === 6) {
      open.push(code);
      if (open.length > PROGRAM_DEPTH) throw fail(at - PROGRAM_HEADER, open.length, `a depth of ${open.length}, above ${PROGRAM_DEPTH}`);
    }
    if (PROGRAM_OPENERS.has(code) && open.pop() !== PROGRAM_OPENERS.get(code)) {
      throw fail(at - PROGRAM_HEADER, code, `${name}, which does not close the innermost open group, clip or mask`);
    }
    operations.push(operation);
    at += size;
  }
  if (open.length > 0) throw fail(program.length - PROGRAM_HEADER, open.length, `${open.length} groups, clips or masks open at the end`);
  return operations;
}

// The fields of the payload of a Canvas data message at byte `offset`, of
// data kind `kind`, checked against its layout (docs/resources.md,
// "Canvas data (18)"; error 36) and against the data `held` before it
// (error 37). The messages of a document drawing are read with `records`.
function readCanvasPayload(payload, kind, offset, held, records) {
  const where = `The Canvas data message at byte ${offset}`;
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  const layout = (field, value) => new RangeError(`${where} has ${value} at payload byte ${field} (error 36)`);
  if (kind === 0) {
    if (payload.length === 0) throw layout(0, "an empty font file");
    return { payloadLength: payload.length };
  }
  if (kind === 1) {
    if (payload.length < CANVAS_IMAGE_HEADER) throw layout(0, `a payload of ${payload.length} bytes, shorter than the image header of ${CANVAS_IMAGE_HEADER}`);
    const width = view.getUint32(0, true);
    const height = view.getUint32(4, true);
    const stride = view.getUint32(8, true);
    if (width === 0 || height === 0) throw layout(width === 0 ? 0 : 4, "a side of 0");
    const fields = { width, height, rowStride: stride };
    for (const [field, at, largest] of IMAGE_ENUMERATIONS) {
      const value = payload[at - CANVAS_IMAGE_SHIFT];
      if (value > largest) throw layout(at - CANVAS_IMAGE_SHIFT, `${field} ${value}, outside 0 to ${largest}`);
      fields[field] = value;
    }
    if (fields.sampleType === SAMPLE_IMAGE_FILE) {
      fields.file = imageFileOf(payload.subarray(CANVAS_IMAGE_HEADER), (detail) => new RangeError(`${where} ${detail} (error 36)`));
      return fields;
    }
    const sampleBytes = SAMPLE_BYTES[fields.sampleType];
    if (stride < width * CHANNELS[fields.channelLayout] * sampleBytes || stride % sampleBytes !== 0) {
      throw layout(8, `a row stride of ${stride} for ${width} pixels of ${CHANNELS[fields.channelLayout]} samples of ${sampleBytes} bytes`);
    }
    if (payload.length !== CANVAS_IMAGE_HEADER + stride * height) {
      throw layout(CANVAS_IMAGE_HEADER, `${payload.length - CANVAS_IMAGE_HEADER} pixel bytes for ${height} rows of ${stride} bytes`);
    }
    return fields;
  }
  if (kind === 3) return readDrawing(payload, where, records, held);
  if (payload.length < CANVAS_LIST_HEADER) throw layout(0, `a payload of ${payload.length} bytes, shorter than the list header of ${CANVAS_LIST_HEADER}`);
  const version = view.getUint32(0, true);
  if (version !== CANVAS_RECORD_VERSION) throw layout(0, `record version ${version}; format ${FORMAT_VERSION} carries ${CANVAS_RECORD_VERSION}`);
  const width = view.getUint32(4, true);
  const height = view.getUint32(8, true);
  if (width === 0 || height === 0) throw layout(width === 0 ? 4 : 8, "a side of 0");
  for (const [at, name, largest] of [[12, "bitmap format", 1], [13, "color space", 1], [14, "opaque byte", 1], [15, "reserved byte", 0]]) {
    if (payload[at] > largest) throw layout(at, `${name} ${payload[at]}, outside 0 to ${largest}`);
  }
  const spans = CANVAS_SPAN_RECORDS.map((size, span) => {
    const length = view.getUint32(16 + span * 4, true);
    if (length % size !== 0) throw layout(16 + span * 4, `span ${span} of ${length} bytes, not a multiple of its ${size}-byte record`);
    return length;
  });
  const sources = view.getUint32(40, true);
  const fonts = view.getUint32(44, true);
  const blocks = view.getUint32(48, true);
  let at = CANVAS_LIST_HEADER + spans.reduce((sum, length) => sum + length, 0);
  if (at + sources * CANVAS_SOURCE_ROW + fonts * CANVAS_FONT_ROW > payload.length) throw layout(0, `a payload of ${payload.length} bytes, shorter than its rows`);
  const sourceKinds = [];
  for (let row = 0; row < sources; row++, at += CANVAS_SOURCE_ROW) {
    const source = payload[at];
    if (source > 3) throw layout(at, `source kind ${source}`);
    if (source !== 0 && !held.has(`${source}:${hex(payload.subarray(at + 1, at + 33))}`)) {
      throw new RangeError(`${where}: source row ${row} at payload byte ${at + 1} names ${CANVAS_DATA_KINDS[source]} ${hex(payload.subarray(at + 1, at + 33))}, which no earlier Canvas data message installed (error 37, value ${source})`);
    }
    sourceKinds.push(source);
  }
  for (let row = 0; row < fonts; row++, at += CANVAS_FONT_ROW) {
    if (!held.has(`0:${hex(payload.subarray(at, at + 32))}`)) {
      throw new RangeError(`${where}: font row ${row} at payload byte ${at} names font file ${hex(payload.subarray(at, at + 32))}, which no earlier Canvas data message installed (error 37, value 0)`);
    }
  }
  const blockFormats = [];
  for (let block = 0; block < blocks; block++) {
    if (at + CANVAS_PIXEL_BLOCK_HEADER > payload.length) throw layout(0, `a payload of ${payload.length} bytes, which ends in pixel block ${block}`);
    const format = payload[at + 8];
    if (format > 1) throw layout(at + 8, `pixel block format ${format}`);
    blockFormats.push(format);
    at += CANVAS_PIXEL_BLOCK_HEADER + view.getUint32(at, true) * view.getUint32(at + 4, true) * (4 << format);
  }
  if (at !== payload.length) throw layout(0, `a payload of ${payload.length} bytes; its parts take ${at}`);
  return {
    width,
    height,
    bitmapFormat: payload[12],
    colorSpace: payload[13],
    opaque: payload[14],
    commands: spans[0] / CANVAS_SPAN_RECORDS[0],
    sources: sourceKinds,
    fonts,
    pixelBlocks: blockFormats,
  };
}

// The six streams of a Delta's frame: its operations (`operations`, the
// payload of the Delta at byte `offset`) applied to the streams of its
// base frame (docs/specification.md, "Delta operations").
export function applyDelta(base, operations, offset) {
  const parts = base.map(() => []);
  let stream = 0;
  for (let at = 0; ;) {
    if (at >= operations.length) throw new RangeError(`The Delta at byte ${offset} ends its operations without the end byte 255`);
    const operation = operations[at++];
    if (operation === DELTA_END) {
      if (at !== operations.length) throw new RangeError(`The Delta at byte ${offset} has ${operations.length - at} bytes after its end byte`);
      break;
    }
    const target = operation < DELTA_INSERT ? operation : operation - DELTA_INSERT;
    if (target >= STREAM_COUNT) {
      throw new RangeError(`The Delta at byte ${offset} has operation byte ${operation} at payload byte ${at - 1}; the operations are 0 to 5, 8 to 13 and 255 (error 4)`);
    }
    if (target < stream) {
      throw new RangeError(`The Delta at byte ${offset} writes stream ${target} at payload byte ${at - 1}, after stream ${stream} (error 6)`);
    }
    stream = target;
    if (operation < DELTA_INSERT) {
      const source = readVarint(operations, at);
      const length = readVarint(operations, at + source.length);
      at += source.length + length.length;
      if (source.value + length.value > base[target].length) {
        throw new RangeError(`The Delta at byte ${offset} copies stream ${target} bytes ${source.value} to ${source.value + length.value}; the base stream has ${base[target].length} (error 5)`);
      }
      parts[target].push(base[target].subarray(source.value, source.value + length.value));
    } else {
      const length = readVarint(operations, at);
      at += length.length;
      if (at + length.value > operations.length) {
        throw new RangeError(`The Delta at byte ${offset} inserts ${length.value} bytes in stream ${target}; the payload ends first`);
      }
      parts[target].push(operations.subarray(at, at + length.value));
      at += length.value;
    }
  }
  return parts.map((list) => {
    const joined = new Uint8Array(list.reduce((total, part) => total + part.length, 0));
    let at = 0;
    for (const part of list) {
      joined.set(part, at);
      at += part.length;
    }
    return joined;
  });
}

// Every server writes the sequence of a frame as its command revision
// (docs/specification.md, "Messages").
function checkCommandRevision(message) {
  if (message.commandRevision !== message.sequence) {
    throw new RangeError(`The ${message.name} message at byte ${message.offset} has command revision ${message.commandRevision}; a server writes the sequence ${message.sequence} there`);
  }
}

// A frame names the resource messages before it; in a clip they all
// precede it (docs/specification.md, "Transports").
function checkResourceMessages(message, offset, resourceCount) {
  if (message.resourceMessages !== resourceCount) {
    throw new RangeError(`The ${message.name} message at byte ${offset} names ${message.resourceMessages} resource messages before it; the clip holds ${resourceCount}`);
  }
}

// An index of an Image, Image release, Path or Canvas message must name a
// kind of format 17 and lie in the index space of that kind (error 23).
function checkIndex(index, kind, spaces, where, kindName) {
  if (kind >= spaces.length) {
    throw new RangeError(`${where} has ${kindName} ${kind}; format ${FORMAT_VERSION} has the ${kindName}s 0 to ${spaces.length - 1} (error 23)`);
  }
  if (index >= spaces[kind]) {
    throw new RangeError(`${where} has index ${index}; ${kindName} ${kind} takes the indices 0 to ${spaces[kind] - 1} (error 23)`);
  }
}

// A font number of a message must name an earlier Font message (error 8).
function checkFont(font, where, fontCount) {
  if (font >= fontCount) {
    throw new RangeError(`${where} names font ${font}; the connection has ${fontCount} Font messages, so the fonts are numbers below ${fontCount} (error 8). Send the Font message before the message that names the font`);
  }
}

// The fields of a Variation message body: key u16, optical sizing off
// u8, pair count u16, then the (tag u32, value f32) pairs. The n-th
// Variation message of a connection defines key n (docs/resources.md,
// "Variation").
function readVariation(body, view, offset, defined) {
  if (body.length < 5) throw new RangeError(`The Variation message at byte ${offset} has ${body.length} body bytes; its fields take 5 (error 3)`);
  const key = view.getUint16(0, true);
  const opticalSizingOff = body[2];
  const pairCount = view.getUint16(3, true);
  const expected = 5 + 8 * pairCount;
  if (body.length !== expected) {
    throw new RangeError(`The Variation message at byte ${offset} has ${body.length} body bytes; its ${pairCount} pairs make ${expected} (error ${body.length < expected ? 3 : 19})`);
  }
  if (key !== defined + 1) throw new RangeError(`The Variation message at byte ${offset} defines key ${key}; the next key is ${defined + 1} (error 19)`);
  if (opticalSizingOff > 1) throw new RangeError(`The Variation message at byte ${offset} has optical sizing off ${opticalSizingOff}; it is 0 or 1 (error 19)`);
  const pairs = Array.from({ length: pairCount }, (_, index) => ({
    tag: view.getUint32(5 + 8 * index, true),
    value: view.getFloat32(9 + 8 * index, true),
  }));
  return { key, opticalSizingOff: opticalSizingOff === 1, pairs };
}

// The fields of a Font message body; `font` is its number, the number of
// Font messages before it (docs/resources.md, "Font").
function readFont(body, view, offset, font, canvasData = null) {
  if (body.length < FONT_FIXED) {
    throw new RangeError(`The Font message at byte ${offset} has ${body.length} body bytes; its fields take ${FONT_FIXED} (error 3)`);
  }
  if (font >= FONT_LIMIT) {
    throw new RangeError(`The Font message at byte ${offset} is font ${font}; a connection has at most ${FONT_LIMIT} fonts (error 8)`);
  }
  const axisCount = view.getUint16(FONT_AXIS_COUNT, true);
  const end = FONT_FIXED + FONT_AXIS_RECORD * axisCount;
  if (body.length < end) {
    throw new RangeError(`The Font message at byte ${offset} has ${body.length} body bytes; its ${axisCount} axis records end at ${end} (error 3)`);
  }
  const axes = Array.from({ length: axisCount }, (_, index) => {
    const at = FONT_FIXED + FONT_AXIS_RECORD * index;
    return { tag: view.getUint32(at, true), coordinate: view.getInt16(at + 4, true) };
  });
  const seen = new Set();
  for (const { tag, coordinate } of axes) {
    const name = String.fromCharCode(tag >>> 24, (tag >>> 16) & 0xFF, (tag >>> 8) & 0xFF, tag & 0xFF);
    if (TEXT_AXES.has(tag) || seen.has(tag) || Math.abs(coordinate) > COORDINATE_LIMIT) {
      throw new RangeError(`The Font message at byte ${offset} has axis '${name}' at ${coordinate}; an axis is not 'wght' or 'opsz', appears once and is −16384 to 16384 (error 8)`);
    }
    seen.add(tag);
  }
  const fields = {
    font,
    faceIndex: view.getUint32(0, true),
    fileSource: view.getUint32(4, true),
    fileLength: view.getUint32(8, true),
    fileIdentity: Array.from(body.subarray(FONT_IDENTITY, FONT_IDENTITY + 32), (byte) => byte.toString(16).padStart(2, "0")).join(""),
    axes,
  };
  if (fields.fileSource === FILE_SOURCE_CANVAS_DATA) {
    if (canvasData === null) throw new RangeError(`The Font message at byte ${offset} names its file as Canvas data outside a document drawing (error 8)`);
    if (!canvasData.has(`0:${fields.fileIdentity}`)) {
      throw new RangeError(`The Font message at byte ${offset} names font file ${fields.fileIdentity}, which no earlier Canvas data message of the connection installed (error 37)`);
    }
    return fields;
  }
  if (fields.fileSource !== FILE_SOURCE_NEW && fields.fileSource >= font) {
    throw new RangeError(`The Font message at byte ${offset} is font ${font}; its file source ${fields.fileSource} is not an earlier font (0 to ${font - 1}) or 0xFFFFFFFF (error 8)`);
  }
  return fields;
}

// The file format of the image file `bytes` and its length.
function imageFileOf(bytes, refuse) {
  const format = IMAGE_FILES.find(([, starts]) => bytes.length > 12 && starts(bytes));
  if (format === undefined) throw refuse(`carries ${bytes.length} bytes that are not a JPEG, PNG or WebP file`);
  return { format: format[0], length: bytes.length };
}

// The header fields of an Image message body (docs/resources.md, "Image").
// With `payload`, the pixel bytes are exactly `row stride × height`.
function readImage(body, view, offset, payload) {
  if (body.length < 5) throw new RangeError(`The Image message at byte ${offset} has ${body.length} body bytes; it ends before its entry kind at byte 4 (error 3)`);
  const image = view.getUint32(0, true);
  const entryKind = body[4];
  checkIndex(image, entryKind, IMAGE_KIND_SPACES, `The Image message at byte ${offset}`, "entry kind");
  const shift = entryKind === 1 ? IMAGE_GLYPH_BOX : 0;
  if (body.length < IMAGE_FIXED + shift) {
    throw new RangeError(`The Image message at byte ${offset} has ${body.length} body bytes; the fields of entry kind ${entryKind} take ${IMAGE_FIXED + shift} (error 3)`);
  }
  const fields = {
    image,
    entryKind,
    contentsOpaque: body[5],
    ...(entryKind === 1 ? { glyphBox: [6, 10, 14, 18, 22].map((at) => view.getFloat32(at, true)) } : {}),
    width: view.getUint32(6 + shift, true),
    height: view.getUint32(10 + shift, true),
    rowStride: view.getUint32(14 + shift, true),
  };
  for (const [field, at, largest] of IMAGE_ENUMERATIONS) {
    const value = body[at + shift];
    if (value > largest) {
      throw new RangeError(`The Image message at byte ${offset} has ${field} ${value} at body byte ${at + shift}; format ${FORMAT_VERSION} defines the values 0 to ${largest} (error 22)`);
    }
    fields[field] = value;
  }
  fields.gamma = view.getFloat64(24 + shift, true);
  fields.referenceWhite = view.getFloat64(32 + shift, true);
  fields.canvasToneMapping = body[40 + shift];
  if (fields.sampleType === SAMPLE_IMAGE_FILE) {
    if (payload) fields.file = imageFileOf(body.subarray(IMAGE_FIXED + shift), (detail) => new RangeError(`The Image message at byte ${offset} ${detail} (error 22)`));
    return fields;
  }
  if (payload && body.length - IMAGE_FIXED - shift !== fields.rowStride * fields.height) {
    throw new RangeError(`The Image message at byte ${offset} has ${body.length - IMAGE_FIXED - shift} pixel bytes; ${fields.height} rows of ${fields.rowStride} bytes take ${fields.rowStride * fields.height} (error 3)`);
  }
  return fields;
}

// The record fields of an uncompressed Path payload. The payload length
// must be exactly the record, the text and the dashes (docs/resources.md,
// "Path").
function readPathPayload(payload, offset) {
  if (payload.length < PATH_RECORD) {
    throw new RangeError(`The Path message at byte ${offset} has a ${payload.length}-byte payload; the path record takes ${PATH_RECORD} (error 3)`);
  }
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  const fields = {
    fillRule: payload[0],
    strokeKind: payload[1],
    cap: payload[2],
    join: payload[3],
    strokeWidth: view.getFloat32(4, true),
    miterLimit: view.getFloat32(8, true),
    dashCount: view.getUint32(16, true),
    textLength: view.getUint32(20, true),
    bounds: [24, 28, 32, 36].map((at) => view.getFloat32(at, true)),
  };
  const expected = PATH_RECORD + fields.textLength + 4 * fields.dashCount;
  if (payload.length !== expected) {
    throw new RangeError(`The Path message at byte ${offset} has a ${payload.length}-byte payload; its record names ${expected} bytes: the ${PATH_RECORD}-byte record, ${fields.textLength} bytes of path text and ${fields.dashCount} f32 dashes (error 3)`);
  }
  fields.text = new TextDecoder().decode(payload.subarray(PATH_RECORD, PATH_RECORD + fields.textLength));
  const computed = pathBounds({
    text: payload.subarray(PATH_RECORD, PATH_RECORD + fields.textLength),
    strokeKind: fields.strokeKind,
    strokeWidth: fields.strokeWidth,
    cap: fields.cap,
    join: fields.join,
    miterLimit: fields.miterLimit,
  });
  fields.bounds.forEach((value, bound) => {
    const steps = f32Steps(value, computed[bound]);
    if (steps > 1) {
      throw new RangeError(`The Path message at byte ${offset} has bound ${bound} ${value}; the path's bound is ${computed[bound]}, ${steps} f32 steps away; at most 1 (error 13)`);
    }
  });
  return fields;
}

// The six streams of an uncompressed Keyframe payload.
function readStreams(payload, messageOffset) {
  const streams = [];
  let at = 0;
  for (let stream = 0; stream < STREAM_COUNT; stream++) {
    const length = readVarint(payload, at);
    at += length.length;
    if (at + length.value > payload.length) {
      throw new RangeError(`Stream ${stream} of the Keyframe at byte ${messageOffset} has ${length.value} bytes; the payload ends first`);
    }
    streams.push(payload.subarray(at, at + length.value));
    at += length.value;
  }
  if (at !== payload.length) {
    throw new RangeError(`The Keyframe at byte ${messageOffset} has ${payload.length - at} bytes after its six streams`);
  }
  return streams;
}

// The number of records of each kind in a decoded frame.
function recordCounts(frame) {
  const counts = {};
  for (const command of frame.commands) counts[`command ${command.name}`] = (counts[`command ${command.name}`] ?? 0) + 1;
  counts.glyphs = frame.glyphs.length;
  counts["scroll entries"] = frame.scrollEntries.length;
  counts["gradient stops"] = frame.gradientStops.length;
  counts["scrollbar rows"] = frame.scrollbarRows.length;
  counts["resource requests"] = frame.requests.rows.length;
  return counts;
}

// The lines of `deno task inspect`, as objects: the clip's Header, then
// each record with its message. With `records`, the records of each decoded
// frame follow its message, each with its stream. A malformed clip, message
// or stream throws, as the readers do.
export function inspect(bytes, { records: withRecords = false } = {}) {
  const lines = [];
  const { header, records } = readClip(bytes);
  lines.push({ record: "Header", ...header });
  // The Index record holds no message.
  for (const { message, ...record } of records) {
    const { frame, ...fields } = message ?? {};
    lines.push({ ...record, record: record.name, name: undefined, message: message && fields });
    if (!withRecords || frame === undefined) continue;
    for (const [stream, list] of [["commands", frame.commands], ["glyphs", frame.glyphs], ["scroll entries", frame.scrollEntries],
      ["gradient stops", frame.gradientStops], ["scrollbar rows", frame.scrollbarRows], ["resource requests", frame.requests.rows]]) {
      for (const record of list) lines.push({ stream, ...record });
    }
  }
  return lines;
}

if (import.meta.main) {
  const withRecords = Deno.args.includes("--records");
  const path = Deno.args.find((argument) => argument !== "--records");
  if (path === undefined) throw new Error("inspect needs a clip path: deno task inspect [--records] <path>");
  for (const line of inspect(await Deno.readFile(path), { records: withRecords })) console.log(JSON.stringify(line));
}
