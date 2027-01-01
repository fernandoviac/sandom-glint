// Decodes and validates the six streams of a Glint frame of format 17
// (docs/streams.md). The record layouts come from the tables of
// docs/streams.md: each table that follows a `<!-- record: NAME SIZE -->`
// marker gives the fields of record NAME, SIZE bytes. This module holds
// only the rules that the tables do not state: the record that each
// opcode selects, the extensions that each flag adds, the order of the
// commands, the numbering of the scroll entries, the gradient stops, the
// scrollbar groups and the variation keys by first use, the order of the
// resource requests, and the references between the streams and to the
// resources. Each violation throws a StreamError that names the stream,
// the byte offset in that stream and the value.

export const STREAM_NAMES = ["commands", "glyphs", "scroll table", "gradient stops", "scrollbar rows", "resource requests"];

const TYPES = new Map([
  ["u8", { size: 1, read: (view, at) => view.getUint8(at) }],
  ["u16", { size: 2, read: (view, at) => view.getUint16(at, true) }],
  ["u32", { size: 4, read: (view, at) => view.getUint32(at, true) }],
  ["f32", { size: 4, read: (view, at) => view.getFloat32(at, true) }],
  ["f64", { size: 8, read: (view, at) => view.getFloat64(at, true) }],
]);

export class StreamError extends RangeError {
  constructor(stream, offset, value, message) {
    super(`Stream ${stream} (${STREAM_NAMES[stream]}), byte ${offset}: ${message} (value ${value})`);
    this.stream = stream;
    this.offset = offset;
    this.value = value;
  }
}

// The record layouts of the tables in `markdown`: a Map from the record
// name to { name, size, fields: [{ name, offset, type, count }] }. A table
// whose rows overlap, leave the record, or name an unknown type throws
// with its line.
export function readRecordTables(markdown) {
  const records = new Map();
  const lines = markdown.split("\n");
  for (let index = 0; index < lines.length; index++) {
    const marker = lines[index].match(/^<!-- record: ([a-z][a-z-]*) (\d+) -->$/);
    if (marker === null) continue;
    const [, name, sizeText] = marker;
    if (records.has(name)) throw new Error(`docs/streams.md line ${index + 1}: record ${name} has two tables`);
    let row = index + 1;
    while (lines[row]?.trim() === "") row++;
    const header = cells(lines[row]);
    if (header.join("|") !== "Offset|Size|Type|Field|Meaning") {
      throw new Error(`docs/streams.md line ${row + 1}: the table of record ${name} has the columns ${header.join(", ")}`);
    }
    row += 2;
    const fields = [];
    let end = 0;
    for (; lines[row]?.startsWith("|"); row++) {
      const [offsetText, fieldSizeText, typeText, fieldText] = cells(lines[row]);
      const type = typeText.match(/^(u8|u16|u32|f32|f64)(?:\[(\d+)\])?$/);
      const field = fieldText.match(/^`([a-zA-Z][a-zA-Z0-9]*)`$/);
      const offset = Number(offsetText);
      if (type === null || field === null || !Number.isInteger(offset)) {
        throw new Error(`docs/streams.md line ${row + 1}: record ${name} has the row ${lines[row]}`);
      }
      const count = type[2] === undefined ? 0 : Number(type[2]);
      const size = TYPES.get(type[1]).size * Math.max(count, 1);
      if (Number(fieldSizeText) !== size || offset < end || offset + size > Number(sizeText)) {
        throw new Error(`docs/streams.md line ${row + 1}: field ${field[1]} of record ${name} is ${fieldSizeText} bytes at ${offset}; it must follow byte ${end}, be ${size} bytes and end in the ${sizeText}-byte record`);
      }
      fields.push({ name: field[1], offset, type: type[1], count });
      end = offset + size;
    }
    records.set(name, { name, size: Number(sizeText), fields });
  }
  return records;
}

function cells(line) {
  return (line ?? "").split("|").slice(1, -1).map((cell) => cell.trim());
}

// The fields of `record` at `at` in `view`, as an object.
function readRecord(view, at, record) {
  const value = {};
  for (const field of record.fields) {
    const { size, read } = TYPES.get(field.type);
    if (field.count === 0) value[field.name] = read(view, at + field.offset);
    else value[field.name] = Array.from({ length: field.count }, (_, item) => read(view, at + field.offset + item * size));
  }
  return value;
}

// The command opcodes and their records (docs/streams.md, "Command
// opcodes"). Opcodes 0, 19, 21 and 26 to 255 are not commands.
export const COMMAND_OPCODES = new Map([
  [1, "rect"], [2, "text"], [3, "image"], [4, "box-shadow"], [5, "push-clip"], [6, "pop-clip"],
  [7, "push-group"], [8, "pop-group"], [9, "svg-path"], [10, "push-backdrop-filter"], [11, "pop-backdrop-filter"],
  [12, "push-mask"], [13, "push-mask-layer"], [14, "pop-mask-layer"], [15, "push-background"],
  [16, "push-blend-layer"], [17, "pop-blend-layer"], [18, "pop-background"], [20, "set-scroll"],
  [22, "scrollbar"], [23, "color-glyph"], [24, "push-pattern"], [25, "pop-pattern"],
]);

// The index space of each image kind and of each path kind: entry k is
// the number of indices of kind k (docs/resources.md, "Identities").
export const IMAGE_KIND_SPACES = [32768, 16384];
export const PATH_KIND_SPACES = [32768, 16384, 16381];

// The extensions of each opcode, in stream order: [field, record, flag
// mask]. An extension is present when `flags & mask` is not 0. The mask
// ALWAYS marks an extension that every command of the opcode carries.
const ALWAYS = "always";
const EXTENSIONS = new Map([
  [1, [["transform", "transform", 0x08], ["gradient", "gradient", 0x04]]],
  [2, [["transform", "transform", 0x01], ["shadow", "text-shadow", 0x02]]],
  [3, [["transform", "transform", 0x01]]],
  [4, [["transform", "transform", 0x02], ["borderBox", "box-shadow-border-box", ALWAYS]]],
  [9, [["transform", "transform", 0x01], ["gradient", "gradient", 0x02]]],
]);

// The closing opcode of each opening opcode (docs/streams.md, "Order of
// the commands"). Push clip and pop clip nest on the clip stack; the other
// opening and closing commands nest on the group stack.
const CLOSERS = new Map([[5, 6], [7, 8], [10, 11], [13, 14], [15, 18], [16, 17], [24, 25]]);
const OPENERS = new Map([...CLOSERS].map(([open, close]) => [close, open]));
const CLIP_STACK_OPCODES = new Set([5, 6]);

// The glyph entries that fit the glyph buffer of the reference client
// (docs/specification.md, "Limits").
const GLYPH_ENTRY_LIMIT = 161319;
const INVISIBLE_GLYPH = 65535;
const CLIP_ENTRY_LIMIT = 8;
const RECT_PAINT = 0x03;
const PATH_MASK = 0x08;
const GROUP_MASK = 0x20;
const IMAGE_RESERVED_FLAG = 0x80;
const VARIATION_KEY_LIMIT = 256;
const WEIGHT_LIMIT = 1000;
const VIEWPORT_GROUP = 0xFFFFFFFF;
const GRADIENT_KINDS = new Map([[1, new Set([1, 2, 3])], [9, new Set([1, 2, 4, 5, 6, 7])]]);
const COLR_GRADIENT_KINDS = new Set([4, 5, 6, 7]);
const GRADIENT_FLAG_TILED = 0x01;
const EXTEND_MODE_COUNT = 3;
const EXTEND_REFLECT = 2;
const STOP_HINT = 0x10;

// Decodes and validates `streams` (six Uint8Arrays) with the record
// layouts `records` (readRecordTables). `resources` holds the state of
// the connection before the frame: `fontCount` (the number of Font
// messages), `variationKeyCount` (the number of Variation messages: the
// defined keys are 1 to variationKeyCount), `images` (a Set of installed
// indices for each image kind), `paths` (a Set of defined indices for each
// path kind) and `colorGlyphCount` (the number of Color glyph messages:
// the installed cache slots are 0 to colorGlyphCount − 1).
// Returns the records of each stream.
export function decodeStreams(streams, records, resources) {
  if (streams.length !== 6) throw new RangeError(`A frame has six streams; this one has ${streams.length}`);
  const record = (name) => {
    const layout = records.get(name);
    if (layout === undefined) throw new Error(`docs/streams.md has no table for record ${name}`);
    return layout;
  };
  const views = streams.map((bytes) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength));
  const fail = (stream, offset, value, message) => {
    throw new StreamError(stream, offset, value, message);
  };
  const entries = (stream, name) => {
    const { size } = record(name);
    const length = streams[stream].length;
    if (length % size !== 0) fail(stream, length - length % size, length, `the stream is ${length} bytes, not a whole number of ${size}-byte ${name} records`);
    const list = [];
    for (let at = 0; at < length; at += size) list.push(readRecord(views[stream], at, record(name)));
    return list;
  };

  const glyphEntrySize = record("glyph").size;
  const glyphs = entries(1, "glyph");
  if (glyphs.length > GLYPH_ENTRY_LIMIT) {
    fail(1, GLYPH_ENTRY_LIMIT * glyphEntrySize, glyphs.length, `the stream holds more than the ${GLYPH_ENTRY_LIMIT} glyph entries that the glyph buffer of a client holds; split the text into frames with fewer glyphs`);
  }

  const scrollEntries = entries(2, "scroll-entry");
  if (scrollEntries.length === 0) fail(2, 0, 0, "the scroll table has no entry 0; stream 2 holds at least 8 bytes");
  if (scrollEntries[0].x !== 0 || scrollEntries[0].y !== 0) {
    fail(2, 0, `${scrollEntries[0].x}, ${scrollEntries[0].y}`, "scroll entry 0 is not zero");
  }
  let scrollEntriesNumbered = 0;
  const scrollReference = (offset, reference) => {
    if (reference >= scrollEntries.length) {
      fail(0, offset, reference, `the scroll reference is past the ${scrollEntries.length} scroll entries`);
    }
    if (reference <= scrollEntriesNumbered) return;
    if (reference !== scrollEntriesNumbered + 1) {
      fail(0, offset, reference, `the first reference to scroll entry ${reference} comes before the first reference to entry ${scrollEntriesNumbered + 1}; the producer numbers the scroll entries from 1 in the order of first reference`);
    }
    scrollEntriesNumbered = reference;
  };

  // A key other than 0 names a control that a Variation message defined.
  const variationKey = (stream, offset, key) => {
    if (key > resources.variationKeyCount) {
      fail(stream, offset, key, `no Variation message defines variation key ${key}; the connection defines keys 1 to ${resources.variationKeyCount}`);
    }
  };

  const scrollbarRows = entries(4, "scrollbar-row");
  let scrollbarGroups = 0;

  const requests = decodeRequests(streams[5], views[5], record, resources, fail);
  const glyphRows = new Set(requests.rows.filter((row) => row.kind === 0)
    .map((row) => [row.font, row.variationKey, row.weight, row.opticalSize, row.fontSize, row.glyph].join()));
  const pathRows = new Set(requests.rows.filter((row) => row.kind === 1 && row.coverage === 0).map((row) => `${row.pathKind}:${row.path}`));

  // Stream 3. Each set of equal stops is written once, in the order of
  // first use: `stopSets` maps the bytes of a set to its first entry.
  const stopSize = record("gradient-stop").size;
  const gradientStops = entries(3, "gradient-stop");
  const stopSets = new Map();
  let stopsWritten = 0;
  const gradient = (offset, opcode, extension) => {
    const kind = extension.kind & 0x3F;
    const mode = extension.kind >> 6;
    const kinds = GRADIENT_KINDS.get(opcode);
    if (!kinds.has(kind)) fail(0, offset, kind, `gradient kind ${kind} is not a kind of opcode ${opcode}; its kinds are ${[...kinds].join(", ")}`);
    if (mode >= EXTEND_MODE_COUNT) fail(0, offset, mode, "extend mode 3 is not defined; the modes are 0 pad, 1 repeat and 2 reflect");
    if (mode === EXTEND_REFLECT && !COLR_GRADIENT_KINDS.has(kind)) fail(0, offset, kind, "the extend mode reflect is for the COLR kinds 4 to 7 only");
    if ((extension.flags & ~GRADIENT_FLAG_TILED) !== 0) fail(0, offset + 2, extension.flags, "a gradient flag other than TILED (bit 0) is set");
    if ((extension.interpolation & 0x0F) > 14) fail(0, offset + 3, extension.interpolation, "the interpolation space is not 0 to 14");
    if (extension.stopCount === 0) fail(0, offset + 1, 0, "the gradient has no stops; kinds 1 to 7 have 1 to 255");
    const end = extension.stopIndex + extension.stopCount;
    if (end > gradientStops.length) {
      fail(0, offset + 4, extension.stopIndex, `the ${extension.stopCount} gradient stops from entry ${extension.stopIndex} end past the ${gradientStops.length} entries of stream 3`);
    }
    for (const entry of [extension.stopIndex, end - 1]) {
      if ((gradientStops[entry].missing & STOP_HINT) !== 0) fail(3, entry * stopSize, gradientStops[entry].missing, "a color hint is the first or the last stop of a gradient");
    }
    const set = streams[3].subarray(extension.stopIndex * stopSize, end * stopSize).join();
    const first = stopSets.get(set);
    if (first === undefined && extension.stopIndex === stopsWritten) {
      stopSets.set(set, stopsWritten);
      stopsWritten = end;
    } else if (first === undefined) {
      fail(0, offset + 4, extension.stopIndex, `the gradient stops start at entry ${extension.stopIndex}, not at entry ${stopsWritten}, the next unused entry; the producer writes the stops in the order of first use`);
    } else if (first !== extension.stopIndex) {
      fail(0, offset + 4, extension.stopIndex, `equal stops start at entry ${first}; the producer writes each set of equal stops once`);
    }
  };

  // The path kind at `kindOffset` and the path index at `offset` of an
  // SVG path command or a path-mask clip entry.
  const path = (offset, kindOffset, kind, index) => {
    if (kind >= PATH_KIND_SPACES.length) fail(0, kindOffset, kind, "the path kind is not 0 (SVG path), 1 (color glyph layer) or 2 (text stroke)");
    if (index >= PATH_KIND_SPACES[kind]) fail(0, offset, index, `the path index is outside the space of path kind ${kind}, 0 to ${PATH_KIND_SPACES[kind] - 1}`);
    if (!resources.paths[kind].has(index)) fail(0, offset, index, `no Path message of path kind ${kind} defines the path`);
    if (!pathRows.has(`${kind}:${index}`)) fail(0, offset, index, `stream 5 has no path row of path kind ${kind} for the path`);
  };

  const image = (at, command) => {
    if ((command.flags & IMAGE_RESERVED_FLAG) !== 0) fail(0, at + 1, command.flags, "flag bit 7 of an image command is reserved; the image kind replaces it");
    if (command.kind >= IMAGE_KIND_SPACES.length) fail(0, at + 36, command.kind, "the image kind is not 0 (decoded image) or 1 (color glyph bitmap)");
    const space = IMAGE_KIND_SPACES[command.kind];
    if (command.image >= space) fail(0, at + 2, command.image, `the image index is outside the space of image kind ${command.kind}, 0 to ${space - 1}`);
    if (!resources.images[command.kind].has(command.image)) fail(0, at + 2, command.image, `no Image message of entry kind ${command.kind} installs the image`);
  };

  // The glyph span, the font, the weight, the variation key and the glyph
  // rows of a text command.
  const text = (command, at) => {
    if (command.glyphOffset % glyphEntrySize !== 0) {
      fail(0, at + 4, command.glyphOffset, `the glyph offset is not a multiple of the ${glyphEntrySize}-byte glyph entry`);
    }
    if (command.glyphOffset + command.glyphCount * glyphEntrySize > streams[1].length) {
      fail(0, at + 4, command.glyphOffset, `the ${command.glyphCount} glyphs end past the ${streams[1].length}-byte glyph stream`);
    }
    if (command.font >= resources.fontCount) {
      fail(0, at + 46, command.font, `no Font message installs the font; the connection has ${resources.fontCount} fonts`);
    }
    if (command.weight < 1 || command.weight > WEIGHT_LIMIT) fail(0, at + 48, command.weight, `the weight is not 1 to ${WEIGHT_LIMIT}`);
    variationKey(0, at + 50, command.variationKey);
    if (command.unitsPerEm === 0) fail(0, at + 44, 0, "units per em is 0");
    const first = command.glyphOffset / glyphEntrySize;
    for (let index = 0; index < command.glyphCount; index++) {
      const { glyph } = glyphs[first + index];
      if (glyph === INVISIBLE_GLYPH) continue;
      const key = [command.font, command.variationKey, command.weight, command.opticalSize, command.fontSize, glyph].join();
      if (!glyphRows.has(key)) fail(0, at, glyph, `stream 5 has no glyph row for glyph ${index} of the command`);
    }
  };

  const commands = [];
  const clipStack = [];
  const groupStack = [];
  const bytes = streams[0];
  const view = views[0];
  let previous = 0;
  for (let at = 0; at < bytes.length;) {
    if (bytes.length - at < 4) fail(0, at, bytes[at], "the command header is cut");
    const opcode = bytes[at];
    const name = COMMAND_OPCODES.get(opcode);
    if (name === undefined) fail(0, at, opcode, `unknown opcode; the opcodes are ${[...COMMAND_OPCODES.keys()].join(", ")}`);
    const flags = bytes[at + 1];
    const word = view.getUint16(at + 2, true);
    const base = record(name);
    const extensions = (EXTENSIONS.get(opcode) ?? []).filter(([, , mask]) => mask === ALWAYS || (flags & mask) !== 0);
    let size = base.size + extensions.reduce((total, [, extension]) => total + record(extension).size, 0);
    if (opcode === 5) size += word * record("clip-entry").size;
    if (opcode === 7 || opcode === 10) size += word * record("filter-segment").size;
    if (opcode === 10) size += record("clip-entry").size;
    if (size > bytes.length - at) fail(0, at, opcode, `the ${size}-byte command ends past the ${bytes.length}-byte stream`);
    const command = { offset: at, name, ...readRecord(view, at, base) };
    let cursor = at + base.size;

    if (opcode === 7 || opcode === 10) {
      command.segments = [];
      for (let item = 0; item < word; item++, cursor += record("filter-segment").size) {
        const segment = readRecord(view, cursor, record("filter-segment"));
        if (segment.kind < 1 || segment.kind > 3) fail(0, cursor, segment.kind, "unknown filter segment kind");
        command.segments.push(segment);
      }
    }
    if (opcode === 5 || opcode === 10) {
      const count = opcode === 5 ? word : 1;
      if (count > CLIP_ENTRY_LIMIT) fail(0, at + 2, count, `a push clip has more than ${CLIP_ENTRY_LIMIT} entries`);
      command.entries = [];
      for (let item = 0; item < count; item++, cursor += record("clip-entry").size) {
        const entry = readRecord(view, cursor, record("clip-entry"));
        if (entry.flags > 0x3F) fail(0, cursor, entry.flags, "the clip entry has flag bits that are not defined");
        if ((entry.flags & PATH_MASK) !== 0) {
          delete entry.radii;
          Object.assign(entry, readRecord(view, cursor, record("clip-path-mask")));
          path(cursor + 20, cursor + 44, entry.pathKind, entry.path);
        }
        scrollReference(cursor + 76, entry.scrollReference);
        command.entries.push(entry);
      }
    }
    for (const [field, extension] of extensions) {
      command[field] = readRecord(view, cursor, record(extension));
      if (field === "gradient") gradient(cursor, opcode, command[field]);
      cursor += record(extension).size;
    }

    if (opcode === 1 && (flags & RECT_PAINT) === 0) fail(0, at + 1, flags, "flags & 3 is 0; a rect paints its fill (1), its border (2) or both (3)");
    if (opcode === 2) text(command, at);
    if (opcode === 3) image(at, command);
    if (opcode === 9) path(at + 2, at + 36, command.kind, command.path);
    if (opcode === 23 && command.slot >= resources.colorGlyphCount) {
      fail(0, at + 2, command.slot, `no Color glyph message installs the cache slot; the connection has ${resources.colorGlyphCount} cache slots`);
    }
    if (opcode === 20) scrollReference(at + 2, command.scrollReference);
    if (opcode === 22 && command.group !== VIEWPORT_GROUP && command.group >= scrollbarGroups) {
      if (command.group !== scrollbarGroups) {
        fail(0, at + 4, command.group, `scrollbar group ${command.group} comes before group ${scrollbarGroups}; the producer numbers the groups from 0 in the order of the scrollbar commands`);
      }
      scrollbarGroups++;
    }
    if (opcode === 7 && command.composite > 13) fail(0, at + 4, command.composite, "the composite operator is not 0 to 13");
    if (opcode === 13 && (command.mode > 2 || command.composite > 3)) fail(0, at + 1, `${command.mode}, ${command.composite}`, "the mask layer mode or composite is not defined");
    if (opcode === 16 && command.mode > 15) fail(0, at + 1, command.mode, "the blend mode is not 0 to 15");

    // The mask sequence.
    const masked = opcode === 7 && (flags & GROUP_MASK) !== 0;
    if (previous === 12 && opcode !== 13) fail(0, at, opcode, "push mask is not followed by push mask layer");
    if (previous === 14 && opcode !== 13 && !masked) fail(0, at, opcode, "pop mask layer is not followed by push mask layer or a masked push group");
    if (opcode === 13 && previous !== 12 && previous !== 14) fail(0, at, opcode, "push mask layer does not follow push mask or pop mask layer");
    if (masked && previous !== 14) fail(0, at, opcode, "a masked push group does not follow pop mask layer");

    const stack = CLIP_STACK_OPCODES.has(opcode) ? clipStack : groupStack;
    if (CLOSERS.has(opcode)) stack.push({ opcode, offset: at });
    if (OPENERS.has(opcode)) {
      const top = stack.pop();
      if (top === undefined) fail(0, at, opcode, "a closing command without an open command on its stack");
      if (top.opcode !== OPENERS.get(opcode)) fail(0, at, opcode, `the closing command does not close opcode ${top.opcode} at byte ${top.offset}, the innermost open command of its stack`);
    }
    commands.push(command);
    if (opcode !== 20) previous = opcode;
    at += size;
  }
  for (const stack of [groupStack, clipStack]) {
    if (stack.length > 0) fail(0, stack.at(-1).offset, stack.at(-1).opcode, "an open command has no closing command");
  }
  if (previous === 12 || previous === 14) fail(0, bytes.length, previous, "the stream ends in a mask sequence");

  if (scrollEntries.length !== 1 + scrollEntriesNumbered) {
    fail(2, (1 + scrollEntriesNumbered) * record("scroll-entry").size, scrollEntries.length, `the scroll table holds ${scrollEntries.length} entries; it holds entry 0 and the ${scrollEntriesNumbered} entries that stream 0 references`);
  }
  if (stopsWritten !== gradientStops.length) {
    fail(3, stopsWritten * stopSize, gradientStops.length, `stream 3 holds ${gradientStops.length} stop entries; the gradients of stream 0 use ${stopsWritten}`);
  }
  for (const row of requests.rows) {
    if (row.kind === 0) variationKey(5, row.offset + 16, row.variationKey);
  }

  return {
    commands,
    glyphs,
    scrollEntries,
    gradientStops,
    scrollbarRows,
    requests,
  };
}

// The order of the rows (docs/streams.md, "Stream 5: resource requests"):
// the glyph rows first, in strictly increasing order of font, variation
// key, weight, optical size, font size and glyph; then the path rows, in
// strictly increasing order of path kind, path and coverage.
function requestKey(row) {
  return row.kind === 0
    ? [row.font, row.variationKey, row.weight, row.opticalSize, row.fontSize, row.glyph]
    : [row.pathKind, row.path, row.coverage];
}

function compareKeys(left, right) {
  for (let index = 0; index < left.length; index++) {
    if (left[index] !== right[index]) return left[index] < right[index] ? -1 : 1;
  }
  return 0;
}

function decodeRequests(bytes, view, record, resources, fail) {
  const header = record("request-header");
  const glyphRow = record("glyph-request");
  const pathRow = record("path-request");
  if (bytes.length === 0) return { count: 0, rows: [] };
  if (bytes.length < header.size) fail(5, 0, bytes.length, `the stream is ${bytes.length} bytes, shorter than the ${header.size}-byte request header`);
  const head = readRecord(view, 0, header);
  if (bytes.length !== header.size + head.count * glyphRow.size) {
    fail(5, 0, head.count, `the stream has ${bytes.length} bytes, not the ${header.size}-byte header and ${head.count} rows of ${glyphRow.size} bytes`);
  }
  const rows = [];
  let previous = null;
  for (let index = 0; index < head.count; index++) {
    const at = header.size + index * glyphRow.size;
    const kind = view.getUint16(at + 14, true);
    if (kind > 1) fail(5, at + 14, kind, "unknown request kind");
    const row = readRecord(view, at, kind === 0 ? glyphRow : pathRow);
    const reserved = kind === 0 ? row.reserved !== 0 : row.reserved.some((byte) => byte !== 0);
    if (reserved) fail(5, at + (kind === 0 ? 18 : 17), row.reserved, "the reserved field is not 0");
    if (kind === 0) {
      if (row.font >= resources.fontCount) fail(5, at, row.font, `no Font message installs the font of the glyph row; the connection has ${resources.fontCount} fonts`);
      if (row.variationKey >= VARIATION_KEY_LIMIT) fail(5, at + 16, row.variationKey, `the variation key is not less than ${VARIATION_KEY_LIMIT}`);
      if (row.glyph === INVISIBLE_GLYPH) fail(5, at + 12, row.glyph, "a glyph row names the invisible glyph");
      if (!(row.opticalSize >= 0) || !(row.fontSize >= 0) || row.opticalSize === Infinity || row.fontSize === Infinity) {
        fail(5, at + 4, `${row.opticalSize}, ${row.fontSize}`, "a size is negative, infinite or NaN");
      }
    } else {
      if (!(row.screenSize >= 0) || row.screenSize === Infinity) fail(5, at + 4, row.screenSize, "the screen size is negative, infinite or NaN");
      if (row.coverage > 1) fail(5, at + 12, row.coverage, "the coverage field is not 0 or 1");
      if (row.pathKind >= PATH_KIND_SPACES.length) fail(5, at + 16, row.pathKind, "the path kind is not 0 to 2");
      if (row.path >= PATH_KIND_SPACES[row.pathKind]) {
        fail(5, at, row.path, `the path index is outside the space of path kind ${row.pathKind}, 0 to ${PATH_KIND_SPACES[row.pathKind] - 1}`);
      }
    }
    const key = requestKey(row);
    if (previous !== null) {
      if (kind < previous.kind) fail(5, at, index, `glyph row ${index} follows a path row; the glyph rows come first`);
      if (kind === previous.kind && compareKeys(previous.key, key) >= 0) {
        fail(5, at, index, `row ${index} does not follow row ${index - 1} in strictly increasing order`);
      }
    }
    previous = { kind, key };
    rows.push({ offset: at, ...row });
  }
  return { count: head.count, rows };
}
