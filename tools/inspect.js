// Reads a Glint clip (docs/clips.md) with tools/glint-clips.js and writes
// one JSON line for its Header, then one for each record with its Glint
// message: the message's byte offset, kind, name and body length, and the
// header fields of the kinds that this tool reads. With codec none, the
// tool checks the payload of each Path message, and decodes the six
// streams of every Keyframe and Delta with the record tables of
// docs/streams.md and validates them against the resources before them
// (tools/glint-streams.js). The line of a frame then gives the byte length
// of each stream and the number of records of each kind; with --records,
// each decoded record follows as one JSON line. A malformed clip record
// throws with its offset and the error code of docs/clips.md; a malformed
// message throws with its byte offset; a malformed stream record throws
// with the stream, its byte offset in the stream and the value.
//
//   deno run --allow-read tools/inspect.js [--records] <clip path>

import { readClip } from "./glint-clips.js";
import { decodeStreams, IMAGE_KIND_SPACES, PATH_KIND_SPACES, readRecordTables, StreamError } from "./glint-streams.js";
import { f32Steps, pathBounds } from "./glint-path-bounds.js";

export const FORMAT_VERSION = 8;

export const KINDS = new Map([
  [1, "Hello"], [2, "Configuration"], [3, "Font"], [4, "Image"], [5, "Image release"], [6, "Path"],
  [7, "Keyframe"], [8, "Delta"], [9, "Acknowledge"], [10, "Input"], [11, "Size"], [12, "Document state"],
  [13, "Glyphs"], [14, "Color glyph"], [15, "Take control"], [16, "Role"], [17, "Variation"],
]);
// The kinds of the resource messages: the server messages that a frame can
// read (Configuration, Font, Image, Image release, Path, Glyphs, Color
// glyph, Variation).
const RESOURCE_KINDS = new Set([2, 3, 4, 5, 6, 13, 14, 17]);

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
// A Font body: face index, file source and file length (u32 each), the
// axis count (u16), then 6 bytes for each axis: tag u32, coordinate i16
// (docs/resources.md, "Font").
const FONT_FIXED = 14;
const FONT_AXIS_RECORD = 6;
const COORDINATE_LIMIT = 16384;
const TEXT_AXES = new Set([0x77676874, 0x6f70737a]);
const FONT_LIMIT = 512;
const FILE_SOURCE_NEW = 0xFFFFFFFF;
// An Image body: 41 bytes before the pixels; a glyph bitmap (entry kind 1)
// inserts a 20-byte glyph box after byte 5 (docs/resources.md, "Image").
// The image index is in the space of the entry kind.
const IMAGE_FIXED = 41;
const IMAGE_GLYPH_BOX = 20;
// An Image release body: image index u32, entry kind u8.
const IMAGE_RELEASE_BODY = 5;
// The enumerations of an Image body of entry kind 0: [field, body byte,
// largest value].
const IMAGE_ENUMERATIONS = [
  ["channelLayout", 18, 3], ["sampleType", 19, 3], ["alphaMode", 21, 2], ["transferFunction", 22, 6], ["primaries", 23, 6],
];
// A Path body: path index u32, path kind u8, then the compressed part. A
// Path payload: the 40-byte record (its bounds at bytes 24 to 39), the
// path text and the f32 dashes (docs/resources.md, "Path"). Each bound is
// within one f32 step of the bounds that tools/glint-path-bounds.js
// computes, else error 13.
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
// the frame that the Delta names as its base.
export function createMessageReader(records = RECORDS) {
  const resources = {
    fontCount: 0,
    variationKeyCount: 0,
    images: IMAGE_KIND_SPACES.map(() => new Set()),
    paths: PATH_KIND_SPACES.map(() => new Set()),
    colorGlyphCount: 0,
    pathSlotCount: 0,
  };
  let codec = null;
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
      message.formatVersion = u32(0);
      if (body.length < 5) throw new RangeError(`The Hello message at byte ${offset} lacks its codec byte`);
      message.codecs = body[4];
      if (message.formatVersion !== FORMAT_VERSION) {
        throw new RangeError(`The Hello message at byte ${offset} names format version ${message.formatVersion}; this tool reads format version ${FORMAT_VERSION} only (error 10). Record the document again with a server of format version ${FORMAT_VERSION}`);
      }
      codec = message.codecs;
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
      if (body.length < 5) throw new RangeError(`The Role message at byte ${offset} has ${body.length} body bytes; it has 5`);
      message.role = body[0] === 1 ? "controller" : "viewer";
      message.clients = u32(1);
    } else if (kind === 17) {
      Object.assign(message, readVariation(body, view, offset, resources.variationKeyCount));
      resources.variationKeyCount++;
    } else if (kind === 3) {
      Object.assign(message, readFont(body, view, offset, resources.fontCount));
      resources.fontCount++;
    } else if (kind === 4) {
      Object.assign(message, readImage(body, view, offset));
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
        message.pathSlots = [];
        for (let row = 0; row < rows; row++) {
          const at = COLOR_GLYPH_FIXED + row * COLOR_GLYPH_PATH_ROW;
          if (resources.pathSlotCount >= COLOR_GLYPH_PATH_SLOTS) {
            throw new RangeError(`Path row ${row} of the Color glyph message at byte ${offset} is path row ${resources.pathSlotCount} of the connection; a connection has ${COLOR_GLYPH_PATH_SLOTS} path slots (error 20)`);
          }
          checkFont(u32(at), `Path row ${row} of the Color glyph message at byte ${offset}`, resources.fontCount);
          message.pathSlots.push(resources.pathSlotCount++);
        }
      }
    } else if (kind === 9) {
      message.sequence = u32(0);
    }
    if (RESOURCE_KINDS.has(kind)) resourceCount++;
    message.end = bodyEnd;
    return message;
  };
  return { read };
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

// An index of an Image, Image release or Path message must name a kind of
// format 8 and lie in the index space of that kind (error 23).
function checkIndex(index, kind, spaces, where, kindName) {
  if (kind >= spaces.length) {
    throw new RangeError(`${where} has ${kindName} ${kind}; format 8 has the ${kindName}s 0 to ${spaces.length - 1} (error 23)`);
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
function readFont(body, view, offset, font) {
  if (body.length < FONT_FIXED) {
    throw new RangeError(`The Font message at byte ${offset} has ${body.length} body bytes; its fields take ${FONT_FIXED} (error 3)`);
  }
  if (font >= FONT_LIMIT) {
    throw new RangeError(`The Font message at byte ${offset} is font ${font}; a connection has at most ${FONT_LIMIT} fonts (error 8)`);
  }
  const axisCount = view.getUint16(12, true);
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
    axes,
  };
  if (fields.fileSource !== FILE_SOURCE_NEW && fields.fileSource >= font) {
    throw new RangeError(`The Font message at byte ${offset} is font ${font}; its file source ${fields.fileSource} is not an earlier font (0 to ${font - 1}) or 0xFFFFFFFF (error 8)`);
  }
  return fields;
}

// The header fields of an Image message body (docs/resources.md, "Image").
function readImage(body, view, offset) {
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
    width: view.getUint32(6 + shift, true),
    height: view.getUint32(10 + shift, true),
    rowStride: view.getUint32(14 + shift, true),
  };
  for (const [field, at, largest] of IMAGE_ENUMERATIONS) {
    const value = body[at + shift];
    if (value > largest) {
      throw new RangeError(`The Image message at byte ${offset} has ${field} ${value} at body byte ${at + shift}; format 8 defines the values 0 to ${largest} (error 22)`);
    }
    fields[field] = value;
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
    dashCount: view.getUint32(16, true),
    textLength: view.getUint32(20, true),
    bounds: [24, 28, 32, 36].map((at) => view.getFloat32(at, true)),
  };
  const expected = PATH_RECORD + fields.textLength + 4 * fields.dashCount;
  if (payload.length !== expected) {
    throw new RangeError(`The Path message at byte ${offset} has a ${payload.length}-byte payload; its record names ${expected} bytes: the ${PATH_RECORD}-byte record, ${fields.textLength} bytes of path text and ${fields.dashCount} f32 dashes (error 3)`);
  }
  const computed = pathBounds({
    text: payload.subarray(PATH_RECORD, PATH_RECORD + fields.textLength),
    strokeKind: fields.strokeKind,
    strokeWidth: view.getFloat32(4, true),
    cap: payload[2],
    join: payload[3],
    miterLimit: view.getFloat32(8, true),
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
