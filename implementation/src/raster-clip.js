// Glint clips (sandom-glint docs/clips.md): the paint of a document over
// time, as the Glint messages that a server sends one client and the
// presentation time of each frame, with the segments that the recorder
// names and the hotspots of the document.
//
//   const recorder = createRemoteRasterClipRecorder({ core });
//   const surface = backend.createRenderSurface(root, { onRasterPlan: recorder.onRasterPlan, now: () => clock, ... });
//   recorder.segment("intro");
//   for (const time of times) {
//     clock = time / 1000;
//     await surface.renderNow();
//     recorder.frame(time, surface);
//   }
//   const clip = await recorder.finish();
//
// A still is a clip of one frame: `await recorder.still(surface)` renders
// the surface once and resolves to the clip.
//
// The recorder is the one client of a Glint server
// (src/raster-stream-server.js). The client connects at the first
// frame() or still(): the server then sends the newest render as the first
// Keyframe, so that the renders before it (for example those that load
// images) are not frames of the clip. The renderer core writes and reads
// every clip record (core/remote-raster-clip.watpart and
// remote-raster-clip-segments.watpart): this module moves the server's
// messages into the core's clip writer, gives the server the writer's
// Hello and Acknowledges, gives the core the surface's presented geometry,
// in which it finds the hotspots, and copies the clip out.
import { layoutConstant } from "sandom/src/wasm/layout-table.js";
import { remoteRasterError } from "./raster-stream-error.js";
import { createRemoteRasterServer } from "./raster-stream-server.js";


// The document drawing of a drawing frame, for a host that has no
// recorder when Sandom plans an SVG image (src/raster-stream-server.js).
export { recordDocumentDrawing } from "./raster-stream-server.js";

const CODEC_NONE = layoutConstant("REMOTE_RASTER_CODEC_NONE");
const CODEC_NAMES = new Map([["ZSTD", "zstd"], ["DEFLATE_RAW", "deflate-raw"]]
  .map(([constant, name]) => [layoutConstant(`REMOTE_RASTER_CODEC_${constant}`), name]));
const FRAME_KINDS = new Set([layoutConstant("REMOTE_RASTER_KIND_KEYFRAME"), layoutConstant("REMOTE_RASTER_KIND_DELTA")]);

// A recorder of the frames of one render surface. `core` is the renderer
// core of the recorded document. `codec` is the one codec bit that the
// clip's compressed parts use; a browser compresses only with codec none.
// `keyframeInterval` is the time in microseconds after a keyframe point at
// which the next frame becomes a keyframe point (docs/clips.md, "Keyframe
// points").
export function createRemoteRasterClipRecorder({ core, codec = CODEC_NONE, keyframeInterval = 1_000_000 }) {
  const { exports } = core;
  const server = createRemoteRasterServer({ core });
  server.port.onmessage = ({ data }) => {
    throw new Error(`A Glint clip recorder received a ${data.kind} message; a recorded document takes no input`);
  };
  const clip = exports.remote_raster_clip_writer_create();
  const memory = () => new Uint8Array(core.memory.buffer);
  const check = (value, operation) => {
    if (value < 0 || (value === 0 && operation.endsWith("input"))) throw remoteRasterError(exports, clip, `Glint clip ${operation}`);
    return value;
  };
  const message = (length) => {
    const pointer = exports.remote_raster_clip_message_pointer(clip);
    return memory().slice(pointer, pointer + length);
  };
  // The server sends during a render, while the frame's views of the core
  // memory are live: its messages wait here, and frame() gives them to the
  // writer after the render.
  const sent = [];
  const listeners = { message: [], close: [] };
  let closed = null;
  const socket = {
    binaryType: "arraybuffer",
    addEventListener(type, listener) {
      listeners[type]?.push(listener);
    },
    send(bytes) {
      sent.push(bytes.slice());
    },
    close(code = 1000, reason = "") {
      if (closed !== null) return;
      closed = { code, reason };
      for (const listener of listeners.close) listener(closed);
    },
  };
  const toServer = (bytes) => {
    if (closed !== null) throw new Error(`The Glint server closed the clip recorder's connection: code ${closed.code}, "${closed.reason}"`);
    for (const listener of listeners.message) listener({ data: bytes.buffer });
  };
  const receiveSent = () => {
    let frame = false;
    for (const bytes of sent.splice(0)) {
      const target = check(exports.remote_raster_clip_input(clip, bytes.length), "message input");
      memory().set(bytes, target);
      if (FRAME_KINDS.has(check(exports.remote_raster_clip_receive(clip), "receive"))) frame = true;
    }
    return frame;
  };
  let finished = false;
  // Ends the clip with `write` (an export that finishes it), copies the
  // clip out and releases the recorder.
  const close = (operation, write) => {
    if (finished) throw new Error("A Glint clip recorder finishes once");
    finished = true;
    try {
      const length = check(write(), operation);
      const pointer = exports.remote_raster_clip_bytes_pointer(clip);
      return memory().slice(pointer, pointer + length);
    } finally {
      socket.close();
      exports.remote_raster_clip_destroy(clip);
    }
  };
  const checkSurface = (surface, method) => {
    if (typeof surface?.root?._coreHandle !== "bigint") {
      throw new TypeError(`A Glint clip recorder's ${method} takes the render surface of the recorded document`);
    }
  };
  const hello = message(check(exports.remote_raster_clip_hello(clip, codec, keyframeInterval), "hello"));
  let connected = false;
  const connect = () => {
    if (connected) return;
    connected = true;
    // Each Delta of a clip comes from the frame before it: one frame in
    // flight, which frame() acknowledges before the next render leaves.
    server.attach(socket, { framesInFlight: 1 });
    toServer(hello);
  };
  // The live surface that attach() gave the recorder, or null; the end of
  // its frame listener (attach() with `now`), or null; and the first error
  // of a frame that the listener recorded, or null.
  let attached = null;
  let stopListening = null;
  let frameFailure = null;
  // The last render of `surface` as a Frame record at `timeMicroseconds`;
  // false when the render changed nothing and sent no frame.
  // The time of the last Frame record, or −1, and its surface.
  let lastTime = -1;
  let lastSurface = null;
  const recordFrame = (timeMicroseconds, surface) => {
    connect();
    receiveSent();
    const length = check(exports.remote_raster_clip_frame(clip, timeMicroseconds, surface.root._coreHandle,
      surface.presentedFrame?.geometryHandle ?? 0n), `frame at ${timeMicroseconds} µs`);
    if (length === 0) return false;
    lastTime = timeMicroseconds;
    lastSurface = surface;
    toServer(message(length));
    if (exports.remote_raster_clip_keyframe_due(clip) === 1) server.requireKeyframe(socket);
    return true;
  };

  return Object.freeze({
    onRasterPlan: server.onRasterPlan,

    // The presentation time of the last frame in microseconds, or −1.
    get lastFrameTime() {
      return lastTime;
    },

    // Records the live render surface `surface` from now on, as a surface
    // created with onRasterPlan is recorded: the surface gives its frames
    // to the recorder (setRasterPlanRecorder), renders once with its plan,
    // and that render becomes a frame at `time` microseconds: 0, the first
    // frame, by default. A render of an unchanged surface prepares no
    // raster plan, so that render is forced. After a detach() the clip goes
    // on from another surface, such as the new surface of a new document,
    // with a later `time`.
    //
    // With `now`, a function that gives the time in whole microseconds of
    // the clip, the recorder records each later frame that the surface
    // presents (surface.onFrame), at `now()` and at least 1 µs after the
    // frame before it. Each render that the server sends must become a
    // frame before the next, so a surface that renders on its own schedule
    // takes `now`. Without it, the page calls frame() after each render.
    async attach(surface, { time = 0, now = null } = {}) {
      checkSurface(surface, "attach()");
      if (finished) throw new Error("A Glint clip recorder attaches to no surface after finish()");
      if (attached !== null) throw new Error("A Glint clip recorder records one surface; detach() it first");
      // A surface takes a recorder between frames: a frame that its own
      // schedule started ends first.
      await surface.whenIdle();
      surface.setRasterPlanRecorder(server.onRasterPlan);
      attached = surface;
      if (now === null) {
        await surface.renderNow({ force: true });
        if (!recordFrame(time, surface)) throw new Error("The forced render of the attached surface sent no frame");
        return;
      }
      // Each frame from the forced render on, the forced render at `time`.
      // A listener of the surface reports its own error; the error of a
      // frame stops the recording of this surface and goes to the next
      // frame() or finish().
      const startedAt = lastTime;
      stopListening = surface.onFrame(() => {
        if (attached !== surface || frameFailure !== null) return;
        const at = lastTime === startedAt ? time : Math.max(lastTime + 1, now());
        try {
          recordFrame(at, surface);
        } catch (error) {
          frameFailure = error;
          throw error;
        }
      });
      await surface.renderNow({ force: true });
      if (frameFailure !== null) throw frameFailure;
      if (lastTime === startedAt) throw new Error("The forced render of the attached surface sent no frame");
    },

    // Gives the surface of attach() its frames again and records no more of
    // them. The clip stays open for finish().
    detach() {
      if (attached === null) throw new Error("A Glint clip recorder detaches only after attach()");
      stopListening?.();
      stopListening = null;
      attached.setRasterPlanRecorder(null);
      attached = null;
    },

    // Starts the segment `name` at the next frame, which becomes a
    // keyframe point (docs/clips.md, "Segments"). A segment name has 1 to
    // 255 UTF-8 bytes, no "@", and differs from the name of each earlier
    // segment.
    segment(name) {
      if (finished) throw new Error("A Glint clip recorder starts no segment after finish()");
      const [pointer, length] = core.input(name);
      check(exports.remote_raster_clip_segment(clip, pointer, length), `segment "${name}"`);
      if (connected && exports.remote_raster_clip_keyframe_due(clip) === 1) server.requireKeyframe(socket);
    },

    // The frame of the last render of `surface` becomes a Frame record at
    // presentation time `timeMicroseconds`, a whole number of microseconds
    // from the start of the clip: 0 for the first frame, then increasing.
    // The core reads the hotspots of the frame from the surface's presented
    // geometry: the elements with a data-glint-hotspot attribute
    // (docs/clips.md, "Hotspots"). Returns false for a render that changed
    // nothing and sent no frame: the frame before it shows on.
    frame(timeMicroseconds, surface) {
      if (finished) throw new Error("A Glint clip recorder records no frame after finish()");
      checkSurface(surface, "frame()");
      return recordFrame(timeMicroseconds, surface);
    },

    // Releases the recorder without a clip, such as after a failed attach
    // or frame: it detaches from its surface first.
    abandon() {
      if (finished) throw new Error("A Glint clip recorder finishes once");
      finished = true;
      stopListening?.();
      stopListening = null;
      try {
        if (attached !== null) attached.setRasterPlanRecorder(null);
      } finally {
        attached = null;
        socket.close();
        exports.remote_raster_clip_destroy(clip);
      }
    },

    // Resolves to the clip's bytes, and releases the recorder. `duration`
    // is the time in whole microseconds at which the clip ends: the last
    // frame shows until then (docs/clips.md, "Header"). It is at or after
    // the presentation time of the last frame, which it is when omitted. A
    // cyclic animation recorded over one cycle ends at the cycle's length,
    // so that a loop shows its last frame for its full time.
    //
    // A render that the server sent and no frame() took, such as one that
    // a surface presented after detach(), becomes a frame at `duration`, or
    // 1 µs after the frame before it.
    async finish({ duration } = {}) {
      if (frameFailure !== null) throw frameFailure;
      return close("finish", () => {
        let end = duration ?? -1;
        if (receiveSent()) {
          const time = Math.max(end, lastTime + 1);
          const length = exports.remote_raster_clip_frame(clip, time, lastSurface.root._coreHandle,
            lastSurface.presentedFrame?.geometryHandle ?? 0n);
          if (length < 0) return length;
          lastTime = time;
          end = time;
          // The writer holds the frame's Acknowledge until it leaves.
          toServer(message(length));
        }
        return end < 0 || exports.remote_raster_clip_set_duration(clip, end) > 0
          ? exports.remote_raster_clip_finish(clip)
          : -1;
      });
    },

    // Renders `surface` once and resolves to a still: a clip whose one
    // frame is that render, a Keyframe at presentation time 0. Releases the
    // recorder, as finish() does. A render of an unchanged surface
    // delivers the presented frame again and prepares no raster plan, so a
    // recorder that a host made after the surface's last plan would have
    // no frame: the still's render is forced, and prepares its plan.
    async still(surface) {
      checkSurface(surface, "still()");
      if (finished) throw new Error("A Glint clip recorder finishes once");
      await surface.renderNow({ force: true });
      connect();
      return close("still", () => {
        receiveSent();
        return exports.remote_raster_clip_still(clip, surface.root._coreHandle, surface.presentedFrame?.geometryHandle ?? 0n);
      });
    },
  });
}

// The segments of the open clip `clip` of renderer core `engine`:
// { name, time } with the start time of each in microseconds, in clip
// order.
export function clipSegments(engine, clip) {
  const { exports } = engine;
  const decoder = new TextDecoder();
  return Object.freeze(Array.from({ length: exports.remote_raster_clip_segment_count(clip) }, (_, segment) => {
    const pointer = exports.remote_raster_clip_segment_name(clip, segment);
    const name = decoder.decode(new Uint8Array(engine.memory.buffer, pointer, exports.remote_raster_clip_segment_name_length(clip, segment)));
    return Object.freeze({ name, time: exports.remote_raster_clip_segment_time(clip, segment) });
  }));
}

// A reader of renderer core `core` that has checked the clip `bytes`
// (remote_raster_clip_open). The caller destroys it.
function openClipReader(core, bytes) {
  const { exports } = core;
  const clip = exports.remote_raster_clip_reader_create();
  const fail = (operation) => {
    const error = remoteRasterError(exports, clip, `Glint clip ${operation}`);
    exports.remote_raster_clip_destroy(clip);
    return error;
  };
  const target = exports.remote_raster_clip_reader_input(clip, bytes.length);
  if (target === 0) throw fail("input");
  new Uint8Array(core.memory.buffer).set(bytes, target);
  if (exports.remote_raster_clip_open(clip) < 0) throw fail(`open of ${bytes.length} bytes`);
  return clip;
}

// The parts of the clip `bytes` for a store that keeps each resource once
// (docs/clips.md, "Parts"): [{ prefix, payload }] in clip order, views of
// `bytes`. Each payload is the bytes of one font file or one image; the
// payload of the last part is empty. The prefixes and payloads in order
// are the clip, and one resource gives equal payload bytes in every clip,
// so the SHA-256 of a payload can key the store. Renderer core `core`
// checks the clip and finds the payloads. A clip whose compressed parts
// use a codec other than none has no parts: clipParts throws.
export function clipParts(core, bytes) {
  const { exports } = core;
  const clip = openClipReader(core, bytes);
  try {
    const codec = exports.remote_raster_clip_codec(clip);
    if (codec !== CODEC_NONE) {
      throw new Error(`Glint clip parts: the clip's compressed parts use codec ${CODEC_NAMES.get(codec) ?? codec}; ` +
        "only a clip of codec none divides into parts, because a compressor can give one resource different bytes in two clips");
    }
    const count = exports.remote_raster_clip_parts(clip);
    if (count < 0) throw remoteRasterError(exports, clip, "Glint clip parts");
    const spans = new DataView(core.memory.buffer, exports.remote_raster_clip_message_pointer(clip), count * 8);
    const parts = [];
    let at = 0;
    for (let part = 0; part < count; part++) {
      const offset = spans.getUint32(part * 8, true);
      const end = offset + spans.getUint32(part * 8 + 4, true);
      parts.push(Object.freeze({ prefix: bytes.subarray(at, offset), payload: bytes.subarray(offset, end) }));
      at = end;
    }
    parts.push(Object.freeze({ prefix: bytes.subarray(at), payload: bytes.subarray(bytes.length) }));
    return Object.freeze(parts);
  } finally {
    exports.remote_raster_clip_destroy(clip);
  }
}

// Checks the clip `bytes` with renderer core `core` and gives its messages
// to a client endpoint as a server gives them: next() returns the next
// message as { kind, bytes, time } (time: the presentation time in
// microseconds of a Keyframe or Delta, else null), and null after the last
// record. rewind() starts again at the Hello. seek(timeMicroseconds)
// starts at the last keyframe point at or before that time, through the
// clip's index, and returns the point's index in `pointTimes`; the frames
// up to the time follow it. `segments` are the clip's segments
// (clipSegments). close() releases the reader.
export function openRemoteRasterClip(core, bytes) {
  const { exports } = core;
  const clip = openClipReader(core, bytes);
  const check = (value, operation) => {
    if (value < 0) throw remoteRasterError(exports, clip, `Glint clip ${operation}`);
    return value;
  };
  return Object.freeze({
    codec: exports.remote_raster_clip_codec(clip),
    viewport: Object.freeze({
      width: exports.remote_raster_clip_viewport(clip, 0),
      height: exports.remote_raster_clip_viewport(clip, 1),
      deviceScale: exports.remote_raster_clip_viewport(clip, 2),
    }),
    duration: exports.remote_raster_clip_duration(clip),
    frameCount: exports.remote_raster_clip_frame_count(clip),
    indexed: exports.remote_raster_clip_indexed(clip) === 1,
    segments: clipSegments(core, clip),
    pointTimes: Object.freeze(Array.from({ length: exports.remote_raster_clip_point_count(clip) },
      (_, point) => exports.remote_raster_clip_point_time(clip, point))),
    next() {
      const kind = check(exports.remote_raster_clip_next(clip), "next");
      if (kind === 0) return null;
      const pointer = exports.remote_raster_clip_message_pointer(clip);
      return {
        kind,
        bytes: new Uint8Array(core.memory.buffer).slice(pointer, pointer + exports.remote_raster_clip_message_length(clip)),
        time: FRAME_KINDS.has(kind) ? exports.remote_raster_clip_message_time(clip) : null,
      };
    },
    rewind() {
      check(exports.remote_raster_clip_rewind(clip), "rewind");
    },
    seek(timeMicroseconds) {
      return check(exports.remote_raster_clip_seek(clip, timeMicroseconds), `seek to ${timeMicroseconds} µs`);
    },
    close() {
      exports.remote_raster_clip_destroy(clip);
    },
  });
}

const KIND_HELLO = layoutConstant("REMOTE_RASTER_KIND_HELLO");
const KIND_CONFIGURATION = layoutConstant("REMOTE_RASTER_KIND_CONFIGURATION");
const KIND_IMAGE = layoutConstant("REMOTE_RASTER_KIND_IMAGE");
const KIND_IMAGE_RELEASE = layoutConstant("REMOTE_RASTER_KIND_IMAGE_RELEASE");
const KIND_VARIATION = layoutConstant("REMOTE_RASTER_KIND_VARIATION");
// The streams of a frame (docs/streams.md).
const FRAME_STREAMS = 6;

// The digest of each frame of the clip `bytes` of codec none: resolves to
// [{ time, digest }] in clip order, `digest` a hex SHA-256. `engine` is the
// renderer core with the Glint parts of a client runtime
// (runtime.assetIdentities.engine). A frame's digest covers the frame's six
// streams after a client applied it, and every resource message of the
// clip before it, in order. Two frames with one digest draw the same pixels
// on one client, so a comparison of two recordings need not draw them.
// Frames that draw the same pixels can have different digests: a resource
// sent in another order, or streams that differ in bytes alone.
export async function frameDigests(engine, bytes) {
  const { exports } = engine;
  const reader = openRemoteRasterClip(engine, bytes);
  const state = exports.remote_raster_endpoint_create();
  const check = (value, operation) => {
    if (value < 0) throw remoteRasterError(exports, state, `Glint frame digests: ${operation}`);
    return value;
  };
  const memory = () => new Uint8Array(engine.memory.buffer);
  const sha256 = async (data) => new Uint8Array(await crypto.subtle.digest("SHA-256", data));
  const hex = (digest) => Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
  try {
    if (reader.codec !== CODEC_NONE) throw new Error("Glint frame digests read a clip of codec none");
    exports.remote_raster_hello(state, CODEC_NONE);
    // The digest of the resource messages so far, chained.
    let resources = new Uint8Array(32);
    const digests = [];
    for (let message = reader.next(); message !== null; message = reader.next()) {
      const { kind, bytes: messageBytes, time } = message;
      const frame = time !== null;
      if (!frame && kind !== KIND_HELLO) {
        const chained = new Uint8Array(32 + messageBytes.length);
        chained.set(resources);
        chained.set(messageBytes, 32);
        resources = await sha256(chained);
      }
      // The input can grow the memory: its view follows it.
      const target = check(exports.remote_raster_input(state, messageBytes.length), "message input");
      memory().set(messageBytes, target);
      check(exports.remote_raster_receive(state, messageBytes.length), "receive");
      if (kind === KIND_HELLO) {
        check(exports.remote_raster_codec_accept(state), "codec");
        continue;
      }
      if (kind === KIND_CONFIGURATION || kind === KIND_IMAGE_RELEASE) continue;
      // Codec none: the compressed part is the payload. Every message but a
      // Variation has one, also an empty one, such as a Font message that
      // shares the file of an earlier font (the specification, "Compressed
      // parts"): its empty payload replaces the payload before it.
      if (kind !== KIND_VARIATION) {
        const compressedLength = exports.remote_raster_received_compressed_length(state);
        const pointer = exports.remote_raster_received_compressed_pointer(state);
        const compressed = memory().slice(pointer, pointer + compressedLength);
        const target = exports.remote_raster_decompressed_input(state, compressed.length);
        memory().set(compressed, target);
      }
      if (kind === KIND_IMAGE) continue;
      check(exports.remote_raster_apply(state), `apply of message kind ${kind}`);
      if (!frame) continue;
      // The resources' digest, then each stream's length and bytes.
      const streams = Array.from({ length: FRAME_STREAMS }, (_, stream) => {
        const pointer = exports.remote_raster_stream_pointer(state, stream);
        return memory().slice(pointer, pointer + exports.remote_raster_stream_length(state, stream));
      });
      const input = new Uint8Array(32 + streams.reduce((sum, stream) => sum + 4 + stream.length, 0));
      const view = new DataView(input.buffer);
      input.set(resources);
      let at = 32;
      for (const stream of streams) {
        view.setUint32(at, stream.length, true);
        input.set(stream, at + 4);
        at += 4 + stream.length;
      }
      digests.push({ time, digest: hex(await sha256(input)) });
    }
    return digests;
  } finally {
    exports.remote_raster_endpoint_destroy(state);
    reader.close();
  }
}
