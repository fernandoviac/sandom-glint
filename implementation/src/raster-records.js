// The records of the remote raster stream's Input and Document state
// messages (docs/specifications/remote-raster-stream.md, "Input and
// document state records") and the messages of the worker input protocol
// (Sandom's src/dom/worker-input.js) that they carry. The renderer core writes and
// reads each record field by field; this module gives it the fields of a
// message and builds a message from the fields it read.
import { layoutConstant } from "sandom/src/wasm/layout-table.js";
import { remoteRasterError } from "./raster-stream-error.js";

const KIND_INPUT = layoutConstant("REMOTE_RASTER_KIND_INPUT");
const KIND_DOCUMENT_STATE = layoutConstant("REMOTE_RASTER_KIND_DOCUMENT_STATE");
const input = (name) => layoutConstant(`REMOTE_RASTER_INPUT_${name}`);
const FLAG = Object.freeze({
  primary: input("FLAG_PRIMARY"),
  shift: input("FLAG_SHIFT"),
  alt: input("FLAG_ALT"),
  ctrl: input("FLAG_CTRL"),
  meta: input("FLAG_META"),
  repeat: input("FLAG_REPEAT"),
  cancelled: input("FLAG_CANCELLED"),
});
// The input method of each input record type, and its type.
const METHODS = Object.freeze(Object.fromEntries([
  ["POINTER_DOWN", "pointerDown"], ["POINTER_MOVE", "pointerMove"], ["POINTER_UP", "pointerUp"],
  ["POINTER_LEAVE", "pointerLeave"], ["POINTER_CANCEL", "pointerCancel"], ["WHEEL", "wheel"],
  ["KEY_DOWN", "keydown"], ["KEY_UP", "keyup"], ["INSERT_TEXT", "insertText"],
  ["COMPOSITION_START", "compositionStart"], ["COMPOSITION_UPDATE", "compositionUpdate"],
  ["COMPOSITION_END", "compositionEnd"], ["SYSTEM_FOCUS", "systemFocus"], ["PASTE", "paste"],
].map(([name, method]) => [input(name), method])));
const TYPES = Object.freeze(Object.fromEntries(Object.entries(METHODS).map(([type, method]) => [method, Number(type)])));
const POINTER_TYPES = ["mouse", "pen", "touch"];
// The pointer type field of a pointer record that names no pointer type.
const POINTER_TYPE_ABSENT = 255;
const STATE = Object.freeze({
  state: layoutConstant("REMOTE_RASTER_STATE_STATE"),
  clipboard: layoutConstant("REMOTE_RASTER_STATE_CLIPBOARD"),
  failed: layoutConstant("REMOTE_RASTER_STATE_FAILED"),
});

const number = (value) => (typeof value === "number" ? value : NaN);
const modifiers = (options) =>
  (options?.shiftKey ? FLAG.shift : 0) | (options?.altKey ? FLAG.alt : 0) |
  (options?.ctrlKey ? FLAG.ctrl : 0) | (options?.metaKey ? FLAG.meta : 0);
const modifierOptions = (flags) => ({
  shiftKey: (flags & FLAG.shift) !== 0,
  altKey: (flags & FLAG.alt) !== 0,
  ctrlKey: (flags & FLAG.ctrl) !== 0,
  metaKey: (flags & FLAG.meta) !== 0,
});

// Writes one record of message `kind` and returns the message bytes.
function writeRecord(core, state, kind, type, fields) {
  const { exports } = core;
  const check = (value, operation) => {
    if (value < 0 || value === 0 && operation === "record string") throw remoteRasterError(exports, state, operation);
    return value;
  };
  check(exports.remote_raster_record_begin(state, kind, type), "record begin");
  const encoder = new TextEncoder();
  for (const field of fields) {
    if (typeof field === "string") {
      const bytes = encoder.encode(field);
      const target = check(exports.remote_raster_record_string(state, bytes.length), "record string");
      new Uint8Array(core.memory.buffer).set(bytes, target);
    } else {
      check(exports.remote_raster_record_number(state, field), "record number");
    }
  }
  const length = check(exports.remote_raster_record_finish(state), "record finish");
  const pointer = exports.remote_raster_message_pointer(state);
  return new Uint8Array(core.memory.buffer).slice(pointer, pointer + length);
}

// Reads the fields of the received record: `number(index)` and
// `string(index)`.
function receivedFields(core, state) {
  const { exports } = core;
  const decoder = new TextDecoder();
  return {
    type: exports.remote_raster_record_type(state),
    number: (index) => exports.remote_raster_field(state, index),
    string(index) {
      const pointer = exports.remote_raster_field_pointer(state, index);
      return decoder.decode(new Uint8Array(core.memory.buffer, pointer, exports.remote_raster_field(state, index)));
    },
  };
}

// Client: the Input message of a page message of the worker input protocol
// other than "size".
export function writeInputRecord(core, state, data) {
  if (data.kind === "preferences") {
    const { colorScheme, reducedMotion, forcedColors } = data.preferences;
    return writeRecord(core, state, KIND_INPUT, input("PREFERENCES"), [colorScheme, reducedMotion, forcedColors]);
  }
  if (data.kind === "clipboard") {
    if (data.method !== "copy" && data.method !== "cut") {
      throw new Error(`A clipboard message names method ${JSON.stringify(data.method)}; the remote raster stream carries copy and cut`);
    }
    return writeRecord(core, state, KIND_INPUT, input(data.method === "copy" ? "COPY" : "CUT"), []);
  }
  if (data.kind !== "input") {
    throw new Error(`The remote raster stream carries input, preferences and clipboard messages; this one is ${JSON.stringify(data.kind)}`);
  }
  const type = TYPES[data.method];
  if (type === undefined) throw new Error(`The remote raster stream carries no input method ${JSON.stringify(data.method)}`);
  const values = data.arguments_;
  switch (data.method) {
    case "pointerDown":
    case "pointerMove":
    case "pointerUp": {
      const [x, y, options] = values;
      const pointerType = options?.pointerType === undefined ? POINTER_TYPE_ABSENT : POINTER_TYPES.indexOf(options.pointerType);
      if (pointerType < 0) throw new Error(`A pointer record names pointer type ${JSON.stringify(options.pointerType)}`);
      return writeRecord(core, state, KIND_INPUT, type, [
        x, y, modifiers(options) | (options?.isPrimary === false ? 0 : FLAG.primary),
        number(options?.button), number(options?.buttons), number(options?.pointerId), pointerType,
        number(options?.pressure), number(options?.tiltX), number(options?.tiltY), number(options?.twist),
        number(options?.tangentialPressure), number(options?.timeMilliseconds), number(options?.width), number(options?.height),
      ]);
    }
    case "pointerLeave":
    case "pointerCancel":
      return writeRecord(core, state, KIND_INPUT, type, [values[0]]);
    case "wheel":
      return writeRecord(core, state, KIND_INPUT, type, [values[0], values[1], values[2], values[3], values[4] ?? 0, modifiers(values[5])]);
    case "keydown":
    case "keyup":
      return writeRecord(core, state, KIND_INPUT, type, [
        values[0], values[1]?.code ?? "", values[1]?.location ?? 0, modifiers(values[1]) | (values[1]?.repeat ? FLAG.repeat : 0),
      ]);
    case "insertText":
      return writeRecord(core, state, KIND_INPUT, type, [values[0], values[1]?.inputType ?? ""]);
    case "compositionStart":
    case "compositionUpdate":
    case "compositionEnd":
      return writeRecord(core, state, KIND_INPUT, type, [values[0], modifiers(values[1]) | (values[1]?.cancelled ? FLAG.cancelled : 0)]);
    case "systemFocus":
      return writeRecord(core, state, KIND_INPUT, type, [values[0] ? 1 : 0]);
    case "paste":
      return writeRecord(core, state, KIND_INPUT, type, [values[0]]);
  }
  throw new Error(`The remote raster stream writes no record for input method ${data.method}`);
}

// Server: the worker input message of the received Input record.
export function readInputRecord(core, state) {
  const { type, number: field, string } = receivedFields(core, state);
  if (type === input("PREFERENCES")) {
    return { kind: "preferences", preferences: { colorScheme: string(0), reducedMotion: string(1), forcedColors: string(2) } };
  }
  if (type === input("COPY") || type === input("CUT")) return { kind: "clipboard", method: type === input("COPY") ? "copy" : "cut" };
  const method = METHODS[type];
  const record = (...arguments_) => ({ kind: "input", method, arguments_ });
  switch (method) {
    case "pointerDown":
    case "pointerMove":
    case "pointerUp": {
      const options = { ...modifierOptions(field(2)), isPrimary: (field(2) & FLAG.primary) !== 0 };
      const optional = [["button", 3], ["buttons", 4], ["pointerId", 5], ["pressure", 7], ["tiltX", 8], ["tiltY", 9], ["twist", 10],
        ["tangentialPressure", 11], ["timeMilliseconds", 12], ["width", 13], ["height", 14]];
      for (const [name, index] of optional) if (!Number.isNaN(field(index))) options[name] = field(index);
      if (field(6) !== POINTER_TYPE_ABSENT) options.pointerType = POINTER_TYPES[field(6)];
      return record(field(0), field(1), options);
    }
    case "pointerLeave":
    case "pointerCancel":
      return record(field(0));
    case "wheel":
      return record(field(0), field(1), field(2), field(3), field(4), modifierOptions(field(5)));
    case "keydown":
    case "keyup":
      return record(string(0), { ...modifierOptions(field(3)), code: string(1), location: field(2), repeat: (field(3) & FLAG.repeat) !== 0 });
    case "insertText":
      return string(1) === "" ? record(string(0)) : record(string(0), { inputType: string(1) });
    case "compositionStart":
    case "compositionUpdate":
    case "compositionEnd":
      return record(string(0), { ...modifierOptions(field(1)), cancelled: (field(1) & FLAG.cancelled) !== 0 });
    case "systemFocus":
      return record(field(0) === 1);
    case "paste":
      return record(string(0));
  }
  throw new Error(`A remote raster Input record has type ${type}, which names no input method`);
}

// Server: the Document state message of a worker message of the worker
// input protocol.
export function writeDocumentStateRecord(core, state, data) {
  if (data.kind === "state") {
    const caret = data.caret;
    const point = caret?.point ?? null;
    return writeRecord(core, state, KIND_DOCUMENT_STATE, STATE.state, [
      data.cursor === null ? 0 : 1, data.cursor ?? "", data.textControlFocused ? 1 : 0,
      caret === null ? 0 : 1, caret?.control ?? 0, point === null ? 0 : 1, point?.x ?? 0, point?.y ?? 0,
    ]);
  }
  if (data.kind === "clipboard") {
    return writeRecord(core, state, KIND_DOCUMENT_STATE, STATE.clipboard, [data.text === null ? 0 : 1, data.text ?? ""]);
  }
  if (data.kind === "failed") {
    return writeRecord(core, state, KIND_DOCUMENT_STATE, STATE.failed, [data.message ?? "", data.stack ?? ""]);
  }
  throw new Error(`The remote raster stream carries state, clipboard and failed messages; this one is ${JSON.stringify(data.kind)}`);
}

// Client: the worker message of the received Document state record.
export function readDocumentStateRecord(core, state) {
  const { type, number: field, string } = receivedFields(core, state);
  if (type === STATE.state) {
    return {
      kind: "state",
      cursor: field(0) === 1 ? string(1) : null,
      textControlFocused: field(2) === 1,
      caret: field(3) === 1 ? { control: field(4), point: field(5) === 1 ? { x: field(6), y: field(7) } : null } : null,
    };
  }
  if (type === STATE.clipboard) return { kind: "clipboard", text: field(0) === 1 ? string(1) : null };
  if (type === STATE.failed) return { kind: "failed", message: string(0), stack: string(1) };
  throw new Error(`A remote raster Document state record has type ${type}`);
}
