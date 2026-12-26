// Reads a Glint clip of clip format version 2 (docs/clips.md): its Header,
// then each record, with the Glint message of each Resource and Frame
// record read as the messages of one connection
// (tools/inspect.js, createMessageReader), and the segments and
// hotspots of its Segment and Hotspots records. A record that breaks a rule
// of docs/clips.md throws with its byte offset, its value and the error
// code of "Errors" in docs/clips.md.

import { createMessageReader, FORMAT_VERSION, readVarint, RECORDS } from "./inspect.js";

export const CLIP_VERSION = 2;
export const CLIP_SIGNATURE = Object.freeze([0x89, 0x47, 0x4C, 0x43, 0x0D, 0x0A, 0x1A, 0x0A]);
export const RECORD_KINDS = new Map([[1, "Header"], [2, "Resource"], [3, "Frame"], [4, "Index"], [5, "Segment"], [6, "Hotspots"]]);
const HEADER_BODY = 45;
const HEADER_SIZE = 47;
const HELLO = 1;
const CONFIGURATION = 2;
const KEYFRAME = 7;
const DELTA = 8;
const IMAGE = 4;
const IMAGE_RELEASE = 5;
const PATH = 6;
const CANVAS = 19;
const COLOR_GLYPH_LAYER_PATH_KIND = 1;
// The Glint resource message kinds that a Resource record holds.
const RESOURCE_KINDS = new Set([2, 3, 4, 5, 6, 13, 14, 17, 18, 19]);
// The largest presentation time: a JavaScript number holds every
// microsecond to it.
const TIME_LIMIT = 2n ** 53n;
// The longest segment name in bytes.
const NAME_LIMIT = 255;
// The records since the last Frame record (docs/clips.md, "Order").
const GROUP_SEGMENT = 1;
const GROUP_HOTSPOTS = 2;
const GROUP_RESOURCE = 4;

// Whether `bytes` start with the Header record of a clip.
export function isClip(bytes) {
  return bytes.length >= 2 + CLIP_SIGNATURE.length && bytes[0] === 1 && bytes[1] === HEADER_BODY &&
    CLIP_SIGNATURE.every((byte, index) => bytes[2 + index] === byte);
}

// The Header fields of `bytes`.
export function readClipHeader(bytes) {
  const fail = (offset, value, rule) => {
    throw new RangeError(`The clip header field at byte ${offset} is ${value}; ${rule} (error 24)`);
  };
  if (bytes.length < HEADER_SIZE) throw new RangeError(`The clip has ${bytes.length} bytes; its Header record takes ${HEADER_SIZE} (error 29)`);
  if (bytes[0] !== 1) fail(0, bytes[0], "the first record of a clip is its Header, kind 1");
  if (bytes[1] !== HEADER_BODY) fail(1, bytes[1], `the Header body is ${HEADER_BODY} bytes`);
  CLIP_SIGNATURE.forEach((byte, index) => {
    if (bytes[2 + index] !== byte) fail(2 + index, bytes[2 + index], `the signature is ${CLIP_SIGNATURE.map((value) => value.toString(16).padStart(2, "0")).join(" ")}`);
  });
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const header = {
    clipVersion: view.getUint32(10, true),
    formatVersion: view.getUint32(14, true),
    codec: bytes[18],
    viewport: { width: view.getFloat32(19, true), height: view.getFloat32(23, true), deviceScale: view.getFloat32(27, true) },
    duration: Number(view.getBigUint64(31, true)),
    indexOffset: Number(view.getBigUint64(39, true)),
  };
  if (header.clipVersion !== CLIP_VERSION) fail(10, header.clipVersion, `this tool reads clip format version ${CLIP_VERSION}`);
  if (header.formatVersion !== FORMAT_VERSION) fail(14, header.formatVersion, `this tool reads Glint format version ${FORMAT_VERSION}`);
  if (![1, 2, 4].includes(header.codec)) fail(18, header.codec, "the codec is one codec bit: 1 zstd, 2 deflate-raw, 4 none");
  return header;
}

// The records of the clip `bytes`: { header, records, points, segments,
// hotspots, index }. Each record has its offset, kind, name and body
// length; a Resource or Frame record has the fields of its Glint message in
// `message` (tools/inspect.js), and a Frame record its
// presentation time in microseconds. `points` are the keyframe points:
// { offset, time, list } with the numbers of the Resource records of the
// list. `segments` are { name, offset, point, time }: the Segment record's
// offset, the number of its keyframe point and its start time. `hotspots`
// are the Hotspots records: { offset, time, hotspots } with the time of
// their frame and each hotspot as { x, y, width, height, time, segment }.
// `index` is the Index record's fields, or null for a clip without one.
export function readClip(bytes, records = RECORDS) {
  const header = readClipHeader(bytes);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const reader = createMessageReader(records);
  reader.read(Uint8Array.of(HELLO, 6, 1, FORMAT_VERSION, 0, 0, 0, header.codec), 0);
  const list = [];
  let resourceCount = 0;
  let configuration = false;
  let previous = null;
  let index = null;
  let group = 0;
  const segments = [];
  const hotspots = [];
  const decoder = new TextDecoder();
  // Reads the one Glint message that fills the record body from `start` to
  // `end`.
  const message = (record, start, end) => {
    if (end - start < 2) throw new RangeError(`The ${record.name} record at byte ${record.offset} holds no Glint message (error 26)`);
    const read = reader.read(bytes, start);
    if (read.end !== end) {
      throw new RangeError(`The ${record.name} record at byte ${record.offset} holds a ${read.name} message of ${read.end - start} bytes; its body holds ${end - start} (error 26)`);
    }
    delete read.end;
    return read;
  };
  for (let offset = HEADER_SIZE; offset < bytes.length;) {
    const kind = bytes[offset];
    const name = RECORD_KINDS.get(kind);
    if (name === undefined) throw new RangeError(`The record at byte ${offset} has kind ${kind}; a clip has the record kinds 1 to ${RECORD_KINDS.size} (error 25)`);
    if (kind === 1) throw new RangeError(`The record at byte ${offset} is a second Header; a clip has one Header, its first record (error 26)`);
    const length = readVarint(bytes, offset + 1);
    const bodyStart = offset + 1 + length.length;
    const bodyEnd = bodyStart + length.value;
    if (bodyEnd > bytes.length) {
      throw new RangeError(`The ${name} record at byte ${offset} has a body of ${length.value} bytes; only ${bytes.length - bodyStart} remain (error 29)`);
    }
    const record = { offset, kind, name, bodyLength: length.value };
    if (kind === 4) {
      if (bodyEnd !== bytes.length) {
        throw new RangeError(`The Index record at byte ${offset} ends at byte ${bodyEnd}; the Index is the last record of the ${bytes.length}-byte clip (error 26)`);
      }
      index = readIndex(bytes, bodyStart, bodyEnd, offset);
      list.push(record);
      offset = bodyEnd;
      continue;
    }
    if (kind === 5) {
      if (group !== 0) {
        throw new RangeError(`The Segment record at byte ${offset} follows a Hotspots or Resource record of its frame; a Segment record starts the records of its frame (error 26)`);
      }
      const name = bytes.subarray(bodyStart, bodyEnd);
      if (name.length === 0 || name.length > NAME_LIMIT || name.includes(0x40)) {
        throw new RangeError(`The Segment record at byte ${offset} has a name of ${name.length} bytes; a segment name has 1 to ${NAME_LIMIT} bytes without "@" (error 33)`);
      }
      record.segment = decoder.decode(name);
      const earlier = segments.findIndex((segment) => segment.name === record.segment);
      if (earlier >= 0) throw new RangeError(`The Segment record at byte ${offset} names "${record.segment}", the name of segment ${earlier} (error 33)`);
      segments.push({ name: record.segment, offset, point: null, time: null });
      group |= GROUP_SEGMENT;
      list.push(record);
      offset = bodyEnd;
      continue;
    }
    if (kind === 6) {
      if (group & (GROUP_HOTSPOTS | GROUP_RESOURCE)) {
        throw new RangeError(`The Hotspots record at byte ${offset} follows a Hotspots or Resource record of its frame; it precedes the Resource records (error 26)`);
      }
      record.hotspots = readHotspots(bytes, bodyStart, bodyEnd, offset, decoder);
      hotspots.push({ offset, time: null, hotspots: record.hotspots });
      group |= GROUP_HOTSPOTS;
      list.push(record);
      offset = bodyEnd;
      continue;
    }
    if (kind === 2) {
      if (!RESOURCE_KINDS.has(bytes[bodyStart])) {
        throw new RangeError(`The Resource record at byte ${offset} holds message kind ${bytes[bodyStart]}; a Resource record holds a resource message, kinds ${[...RESOURCE_KINDS].join(", ")} (error 26)`);
      }
      record.message = message(record, bodyStart, bodyEnd);
      if (record.message.kind === CONFIGURATION) configuration = true;
      resourceCount++;
      group |= GROUP_RESOURCE;
    } else {
      if (length.value < 8) throw new RangeError(`The Frame record at byte ${offset} has ${length.value} body bytes; its presentation time takes 8 (error 26)`);
      const time = view.getBigUint64(bodyStart, true);
      if (time >= TIME_LIMIT) throw new RangeError(`The Frame record at byte ${offset} has presentation time ${time} µs; a time is below 2^53 µs (error 27)`);
      record.time = Number(time);
      const kindOfMessage = bytes[bodyStart + 8];
      if (kindOfMessage !== KEYFRAME && kindOfMessage !== DELTA) {
        throw new RangeError(`The Frame record at byte ${offset} holds message kind ${kindOfMessage}; a Frame record holds a Keyframe (7) or a Delta (8) (error 26)`);
      }
      if ((group & GROUP_SEGMENT) && kindOfMessage === DELTA) {
        throw new RangeError(`The Frame record at byte ${offset} holds a Delta after a Segment record; a segment starts at a Keyframe (error 26)`);
      }
      checkFrame(record, kindOfMessage, previous, configuration, resourceCount, bytes, bodyStart + 8);
      record.message = message(record, bodyStart + 8, bodyEnd);
      if (group & GROUP_SEGMENT) segments.at(-1).time = record.time;
      if (group & GROUP_HOTSPOTS) hotspots.at(-1).time = record.time;
      previous = record;
      configuration = false;
      group = 0;
    }
    list.push(record);
    offset = bodyEnd;
  }
  if (previous === null) throw new RangeError(`The clip of ${bytes.length} bytes holds no Frame record (error 26)`);
  const last = list.findLast((record) => record.kind !== 4);
  if (last.kind !== 3) throw new RangeError(`The clip ends with the ${last.name} record at byte ${last.offset}; a clip ends with a Frame record (error 26)`);
  const resources = list.filter((record) => record.kind === 2);
  const points = keyframePoints(list, resources);
  for (const segment of segments) segment.point = points.findIndex((point) => point.time === segment.time);
  checkTargets(hotspots, segments, previous.time);
  const indexRecord = list.at(-1).kind === 4 ? list.at(-1) : null;
  if (indexRecord === null) {
    if (header.indexOffset !== 0 && header.indexOffset < bytes.length) {
      throw new RangeError(`The clip header names index offset ${header.indexOffset}, where no Index record is (error 31)`);
    }
  } else {
    if (header.indexOffset !== indexRecord.offset) {
      throw new RangeError(`The clip header names index offset ${header.indexOffset}; the Index record is at byte ${indexRecord.offset} (error 31)`);
    }
    if (header.duration < previous.time || header.duration >= 2 ** 53) {
      throw new RangeError(`The clip header names duration ${header.duration} µs; its last Frame record is at ${previous.time} µs, and the duration is at or after it and below 2^53 µs (error 31)`);
    }
    checkIndex(index, points, resources, segments, hotspots, indexRecord.offset);
  }
  return { header, records: list, points, segments, hotspots, index };
}

// The hotspots of the Hotspots body from `start` to `end` (docs/clips.md,
// "Hotspots").
function readHotspots(bytes, start, end, offset, decoder) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const fail = (hotspot, rule) => {
    throw new RangeError(`The Hotspots record at byte ${offset}: hotspot ${hotspot} ${rule} (error 34)`);
  };
  if (end - start < 4) fail(0, "has no hotspot count");
  const count = view.getUint32(start, true);
  const list = [];
  let at = start + 4;
  for (let number = 0; number < count; number++) {
    if (end - at < 24) fail(number, "ends after the record body");
    const [x, y, width, height] = [0, 4, 8, 12].map((field) => view.getFloat32(at + field, true));
    if (![x, y, width, height].every(Number.isFinite) || width <= 0 || height <= 0) {
      fail(number, `has the rectangle ${x}, ${y}, ${width} × ${height}; its values are finite, its width and height above 0`);
    }
    const time = view.getBigUint64(at + 16, true);
    if (time >= TIME_LIMIT) fail(number, `has time ${time} µs; a time is below 2^53 µs`);
    at += 24;
    if (at >= end) fail(number, "ends after the record body");
    const length = readVarint(bytes, at);
    at += length.length;
    if (length.value === 0 || length.value > NAME_LIMIT || length.value > end - at) {
      fail(number, `has a target name of ${length.value} bytes; a name has 1 to ${NAME_LIMIT} bytes inside the body`);
    }
    list.push({ x, y, width, height, time: Number(time), segment: decoder.decode(bytes.subarray(at, at + length.value)) });
    at += length.value;
  }
  if (at !== end) fail(count, `follows the last hotspot with ${end - at} bytes`);
  return list;
}

// The target of each hotspot is a segment of the clip, and its time is at
// most the length of that segment; the last segment ends at `duration`.
function checkTargets(hotspots, segments, duration) {
  for (const record of hotspots) {
    record.hotspots.forEach((hotspot, number) => {
      const target = segments.findIndex((segment) => segment.name === hotspot.segment);
      if (target < 0) {
        throw new RangeError(`The Hotspots record at byte ${record.offset}: hotspot ${number} names segment "${hotspot.segment}", which the clip does not have (error 35)`);
      }
      const length = (segments[target + 1]?.time ?? duration) - segments[target].time;
      if (hotspot.time > length) {
        throw new RangeError(`The Hotspots record at byte ${record.offset}: hotspot ${number} has time ${hotspot.time} µs in segment "${hotspot.segment}" of ${length} µs (error 35)`);
      }
    });
  }
}

// The keyframe points of the records (docs/clips.md, "Keyframe points"):
// each Frame record of a Keyframe, with its list: the Resource records
// before it that define the connection there.
function keyframePoints(list, resources) {
  const points = [];
  const live = new Set();
  // The Resource record number that holds each replaceable resource.
  const holders = new Map();
  let next = 0;
  for (const record of list) {
    if (record.kind === 2) {
      const message = record.message;
      const key = resourceKey(message);
      if (key !== null && holders.has(key)) live.delete(holders.get(key));
      if (message.kind === IMAGE_RELEASE) {
        holders.delete(key);
      } else {
        live.add(next);
        if (key !== null) holders.set(key, next);
      }
      next++;
    } else if (record.kind === 3 && record.message.kind === KEYFRAME) {
      points.push({ offset: record.offset, time: record.time, list: [...live].sort((left, right) => left - right) });
    }
  }
  return points;
}

// The key of the resource that a later message replaces: the
// Configuration, an image index of an entry kind (a Canvas holds an index
// of kind 0) or a path index of path kind 0 or 2; null for a Font, Glyphs,
// Color glyph, Variation, Canvas data or a Path of kind 1, which no message
// replaces.
function resourceKey(message) {
  if (message.kind === CONFIGURATION) return "configuration";
  if (message.kind === IMAGE || message.kind === IMAGE_RELEASE) return `image ${message.entryKind} ${message.image}`;
  if (message.kind === CANVAS) return `image 0 ${message.image}`;
  if (message.kind === PATH && message.pathKind !== COLOR_GLYPH_LAYER_PATH_KIND) return `path ${message.pathKind} ${message.path}`;
  return null;
}

// The fields of the Index body from `start` to `end`.
function readIndex(bytes, start, end, offset) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = start;
  const take = (size, field) => {
    if (at + size > end) throw new RangeError(`The Index record at byte ${offset} ends inside its ${field} (error 31)`);
    at += size;
    return at - size;
  };
  const u32 = (field) => view.getUint32(take(4, field), true);
  const u64 = (field) => Number(view.getBigUint64(take(8, field), true));
  const points = Array.from({ length: u32("point count") }, () => {
    const point = { offset: u64("point offset"), time: u64("point time") };
    point.list = Array.from({ length: u32("list length") }, () => u32("list entry"));
    return point;
  });
  const resources = Array.from({ length: u32("resource count") }, () => u64("resource offset"));
  const segments = Array.from({ length: u32("segment count") }, () => ({ offset: u64("segment offset"), point: u32("segment point") }));
  const hotspots = Array.from({ length: u32("Hotspots record count") },
    () => ({ offset: u64("Hotspots record offset"), time: u64("Hotspots record time") }));
  if (at !== end) throw new RangeError(`The Index record at byte ${offset} has ${end - at} bytes after its fields (error 31)`);
  return { points, resources, segments, hotspots };
}

// The Index names the keyframe points, their lists, the Resource records,
// the Segment records and the Hotspots records of the clip.
function checkIndex(index, points, resources, segments, hotspots, offset) {
  const expected = JSON.stringify(points.map(({ offset: pointOffset, time, list }) => ({ offset: pointOffset, time, list })));
  if (JSON.stringify(index.points) !== expected) {
    const point = index.points.findIndex((entry, ordinal) => JSON.stringify(entry) !== JSON.stringify(points[ordinal]));
    throw new RangeError(`The Index record at byte ${offset} names keyframe point ${point} as ${JSON.stringify(index.points[point] ?? null)}; the records make it ${JSON.stringify(points[point] ?? null)} (error 31)`);
  }
  const offsets = resources.map((record) => record.offset);
  if (JSON.stringify(index.resources) !== JSON.stringify(offsets)) {
    throw new RangeError(`The Index record at byte ${offset} names ${index.resources.length} Resource records; the clip holds ${offsets.length} at other offsets (error 31)`);
  }
  const segmentRows = segments.map((segment) => ({ offset: segment.offset, point: segment.point }));
  if (JSON.stringify(index.segments) !== JSON.stringify(segmentRows)) {
    throw new RangeError(`The Index record at byte ${offset} names the segments ${JSON.stringify(index.segments)}; the records make them ${JSON.stringify(segmentRows)} (error 31)`);
  }
  const hotspotRows = hotspots.map((record) => ({ offset: record.offset, time: record.time }));
  if (JSON.stringify(index.hotspots) !== JSON.stringify(hotspotRows)) {
    throw new RangeError(`The Index record at byte ${offset} names the Hotspots records ${JSON.stringify(index.hotspots)}; the records make them ${JSON.stringify(hotspotRows)} (error 31)`);
  }
}

// The rules of a Frame record that follows `previous` (docs/clips.md,
// "Frames"): its time, its sequence, its base and its command revision,
// the Configuration before a Keyframe only, and its count of the
// `resourceCount` Resource records before it.
function checkFrame(record, kind, previous, configuration, resourceCount, bytes, messageOffset) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const body = messageOffset + 1 + readVarint(bytes, messageOffset + 1).length;
  const where = `The Frame record at byte ${record.offset}`;
  if (previous === null) {
    if (record.time !== 0) throw new RangeError(`${where} is the first frame at ${record.time} µs; the first frame is at 0 (error 27)`);
    if (kind !== KEYFRAME) throw new RangeError(`${where} is the first frame and holds a Delta; the first frame is a Keyframe (error 26)`);
    if (!configuration) throw new RangeError(`${where} is the first frame and has no Configuration before it (error 26)`);
  } else if (record.time <= previous.time) {
    throw new RangeError(`${where} is at ${record.time} µs; the frame before it is at ${previous.time} µs, and times increase (error 27)`);
  }
  if (kind === DELTA && configuration) {
    throw new RangeError(`${where} holds a Delta after a Configuration; the Configuration changes only at a Keyframe (error 26)`);
  }
  const sequence = view.getUint32(body, true);
  const expected = previous === null ? 1 : previous.message.sequence + 1;
  if (sequence !== expected) throw new RangeError(`${where} holds frame ${sequence}; the frame after the one before it is ${expected} (error 28)`);
  if (kind === DELTA && view.getUint32(body + 4, true) !== expected - 1) {
    throw new RangeError(`${where} holds a Delta of base ${view.getUint32(body + 4, true)}; its base is the frame before it, ${expected - 1} (error 28)`);
  }
  // The resource count follows the sequence, a Delta's base and the
  // command revision.
  const count = view.getUint32(body + (kind === DELTA ? 12 : 8), true);
  if (count !== resourceCount) {
    throw new RangeError(`${where} names ${count} resource messages before it; the clip holds ${resourceCount} Resource records before it (error 30)`);
  }
}
