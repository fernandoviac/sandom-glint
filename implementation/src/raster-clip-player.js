// A player of Glint clips (sandom-glint docs/clips.md): it draws a clip
// from bytes, with no network and no document, with the client renderer of
// a Glint stream (src/raster-stream-client.js).
//
//   const player = await openGlintClip(bytes, {
//     onFrame: (result, { time, sequence }) => presenter.present(result.textureImage),
//     segmentEnd: "stop",
//   });
//   player.play();
//   player.pause();
//   player.seek(1_500_000);
//   player.seekPoint(1); // the next keyframe point
//   player.press(120, 64); // { segment: "details", time: 250_000 } or null
//
// The renderer core keeps the playback state (core/
// remote-raster-clip.watpart): the current presentation time, the next
// record, pause and seek; the host gives it the time of each display frame
// and it decides which messages are due. It also keeps the segments and
// the hotspots of the clip (remote-raster-clip-segments.watpart), decides
// which hotspot a press hits and where the player goes, and what the
// player does at the end of a segment. This module moves the due messages
// into a client endpoint, starts a new client at each Hello (a seek), and
// asks the display for its next frame while the clip plays. It runs no
// timer: each display frame callback draws the frame that is due.
import { DomCore } from "sandom/src/dom-wasm/core.js";
import { createSceneRendererRuntime } from "sandom/src/scene-renderer.js";
import { layoutConstant } from "sandom/src/wasm/layout-table.js";
import { remoteRasterError } from "./raster-stream-error.js";
import { connectRemoteRaster } from "./raster-stream-client.js";
import { clipSegments } from "./raster-clip.js";

const HELLO = layoutConstant("REMOTE_RASTER_KIND_HELLO");
const FRAME_KINDS = new Set([layoutConstant("REMOTE_RASTER_KIND_KEYFRAME"), layoutConstant("REMOTE_RASTER_KIND_DELTA")]);
// The segment-end modes of the core (sandom-glint docs/clips.md, "Segment
// ends"), by name.
const SEGMENT_END_MODES = new Map(["stop", "loop", "continue"].map((name) =>
  [name, layoutConstant(`REMOTE_RASTER_CLIP_SEGMENT_END_${name.toUpperCase()}`)]));

// Opens the clip `bytes` and draws its first frame. `onFrame(result,
// { time, sequence })` receives each drawn frame: the render() result
// (pixels or a GPU texture, by `readback`) and its presentation time in
// microseconds. `segmentEnd` is what the player does when the clip plays
// to the end of a segment (sandom-glint docs/clips.md, "Segment ends"):
// "stop" pauses on the segment's last frame, "loop" plays the segment
// again from its start, and "continue" plays on into the next segment. A
// clip without segments is one segment. `requestFrame` and `cancelFrame`
// are the display's frame callbacks (requestAnimationFrame in a page), and
// `now` its clock in milliseconds. `graphicsDevice` is the GPU device of
// the player's runtime (null for Sandom's default). `runtime` is a
// renderer runtime (createSceneRendererRuntime) that plays clip after
// clip: its compiled shaders and pipelines serve each clip, and the player
// leaves it open at close. Without it, the player makes a runtime of its
// own and releases it at close.
export async function openGlintClip(bytes, {
  onFrame,
  onFailure = (error) => globalThis.reportError(error),
  segmentEnd = "stop",
  graphicsDevice = null,
  runtime = null,
  readback = "none",
  now = () => performance.now(),
  requestFrame = (callback) => globalThis.requestAnimationFrame(callback),
  cancelFrame = (request) => globalThis.cancelAnimationFrame(request),
} = {}) {
  if (typeof onFrame !== "function") throw new TypeError("openGlintClip takes an onFrame(result, frame) function");
  const segmentEndMode = SEGMENT_END_MODES.get(segmentEnd);
  if (segmentEndMode === undefined) {
    throw new TypeError(`openGlintClip takes a segmentEnd of "stop", "loop" or "continue", not ${JSON.stringify(segmentEnd)}`);
  }
  const ownsRuntime = runtime === null;
  if (!ownsRuntime && graphicsDevice !== null) {
    throw new TypeError("openGlintClip takes a runtime or a graphicsDevice; the runtime has its own device");
  }
  runtime ??= await createSceneRendererRuntime({ core: new DomCore(), graphicsDevice });
  const release = () => ownsRuntime ? runtime.releaseRenderContexts() : undefined;
  const engine = runtime.assetIdentities.engine;
  const { exports } = engine;
  const clip = exports.remote_raster_clip_reader_create();
  const check = (value, operation) => {
    if (value < 0) throw remoteRasterError(exports, clip, `Glint clip ${operation}`);
    return value;
  };
  const target = exports.remote_raster_clip_reader_input(clip, bytes.length);
  if (target === 0) {
    const error = remoteRasterError(exports, clip, "Glint clip input");
    exports.remote_raster_clip_destroy(clip);
    await release();
    throw error;
  }
  new Uint8Array(engine.memory.buffer).set(bytes, target);
  if (exports.remote_raster_clip_open(clip) < 0) {
    const error = remoteRasterError(exports, clip, `Glint clip open of ${bytes.length} bytes`);
    exports.remote_raster_clip_destroy(clip);
    await release();
    throw error;
  }
  exports.remote_raster_clip_segment_end(clip, segmentEndMode);
  const codec = exports.remote_raster_clip_codec(clip);
  const duration = exports.remote_raster_clip_duration(clip);
  const pointTimes = Object.freeze(Array.from({ length: exports.remote_raster_clip_point_count(clip) },
    (_, point) => exports.remote_raster_clip_point_time(clip, point)));
  const segments = clipSegments(engine, clip);
  const hostTime = () => now() * 1000;

  // The current connection: `send` gives its client a message, `client`
  // resolves to the client, and `times` holds the presentation time of
  // each frame it received, by sequence. A new connection starts once the
  // one before it has closed, so that one client draws at a time; its
  // messages wait until then.
  let connection = null;
  let failure = null;
  let closed = false;
  const fail = (error) => {
    if (failure !== null) return;
    failure = error;
    onFailure(error);
  };
  function connect() {
    const previous = connection;
    const waiting = [];
    const times = new Map();
    const entry = { send: (data) => waiting.push(data), times, client: null };
    const start = previous === null ? Promise.resolve() : previous.client.then((earlier) => earlier.close());
    entry.client = start.then(() => {
      const listeners = [];
      const socket = {
        binaryType: "arraybuffer",
        addEventListener(type, listener) {
          if (type === "message") listeners.push(listener);
        },
        // The client's Hello and Acknowledges need no answer: the clip
        // holds the server's side.
        send() {},
        close() {},
      };
      const client = connectRemoteRaster(socket, {
        runtime,
        readback,
        codecs: codec,
        onFrame: (result, frame) => onFrame(result, { time: times.get(frame.sequence), sequence: frame.sequence }),
        onFailure: fail,
      });
      entry.send = (data) => {
        for (const listener of listeners) listener({ data });
      };
      for (const data of waiting.splice(0)) entry.send(data);
      return client;
    });
    entry.client.catch(fail);
    connection = entry;
  }

  // Gives the client every message that is due at the current
  // presentation time.
  function pump() {
    if (failure !== null) throw failure;
    for (let kind = check(exports.remote_raster_clip_due(clip), "due"); kind !== 0; kind = check(exports.remote_raster_clip_due(clip), "due")) {
      if (kind === HELLO) connect();
      const pointer = exports.remote_raster_clip_message_pointer(clip);
      const message = new Uint8Array(engine.memory.buffer).slice(pointer, pointer + exports.remote_raster_clip_message_length(clip));
      if (FRAME_KINDS.has(kind)) {
        connection.times.set(new DataView(message.buffer).getUint32(1 + varintLength(message, 1), true),
          exports.remote_raster_clip_message_time(clip));
      }
      connection.send(message.buffer);
    }
  }

  let frameRequest = null;
  const onDisplayFrame = () => {
    frameRequest = null;
    if (closed) return;
    try {
      exports.remote_raster_clip_advance(clip, hostTime());
      pump();
    } catch (error) {
      fail(error);
      return;
    }
    if (exports.remote_raster_clip_playing(clip) === 1) frameRequest = requestFrame(onDisplayFrame);
  };
  const stopRequests = () => {
    if (frameRequest !== null) cancelFrame(frameRequest);
    frameRequest = null;
  };
  const usable = () => {
    if (closed) throw new Error("This Glint clip player is closed");
    if (failure !== null) throw failure;
  };

  pump();
  return Object.freeze({
    runtime,
    duration,
    // The presentation time of each keyframe point, in microseconds.
    pointTimes,
    // The segments of the clip, { name, time } with the start time of
    // each in microseconds; none for a clip without Segment records.
    segments,
    // The CSS size of the clip's viewport, the space of press().
    viewport: Object.freeze({ width: exports.remote_raster_clip_viewport(clip, 0), height: exports.remote_raster_clip_viewport(clip, 1) }),
    // The current presentation time in microseconds.
    get currentTime() {
      return exports.remote_raster_clip_advance(clip, hostTime());
    },
    get paused() {
      return exports.remote_raster_clip_playing(clip) === 0;
    },
    // Plays from the current time; at the end of a segment that stopped
    // the player, from the segment's start; at the end of the clip, from
    // the start of the clip.
    play() {
      usable();
      check(exports.remote_raster_clip_play(clip, hostTime()), "play");
      if (frameRequest === null) frameRequest = requestFrame(onDisplayFrame);
    },
    // Stops at the frame of the current time.
    pause() {
      usable();
      exports.remote_raster_clip_pause(clip, hostTime());
      stopRequests();
      pump();
    },
    // A press at (`x`, `y`), CSS px of the clip's viewport, at the current
    // time. When it hits a hotspot of the frame then shown, the player
    // draws the target segment at the hotspot's time and plays from there;
    // returns { segment, time } with the segment name and the time in it
    // in microseconds. Returns null when no hotspot is hit.
    press(x, y) {
      usable();
      const taken = check(exports.remote_raster_clip_press(clip, x, y, hostTime()), `press at ${x}, ${y}`);
      if (taken === 0) return null;
      const segment = segments[taken - 1];
      pump();
      if (frameRequest === null) frameRequest = requestFrame(onDisplayFrame);
      return Object.freeze({ segment: segment.name, time: exports.remote_raster_clip_current_time(clip) - segment.time });
    },
    // Draws the frame at `timeMicroseconds` (0 to the duration), from the
    // keyframe point at or before it; a playing clip plays on from there.
    seek(timeMicroseconds) {
      usable();
      check(exports.remote_raster_clip_seek_to(clip, timeMicroseconds, hostTime()), `seek to ${timeMicroseconds} µs`);
      pump();
    },
    // Seeks to a keyframe point: for `direction` -1 the last one before the
    // current time (the first point when none is), for 1 the first one
    // after it. Returns the point's time in microseconds, or null when no
    // point follows the current time.
    seekPoint(direction) {
      usable();
      if (direction !== -1 && direction !== 1) throw new TypeError(`seekPoint takes a direction of -1 or 1, not ${direction}`);
      const point = check(exports.remote_raster_clip_seek_point(clip, direction, hostTime()), `seek to the keyframe point ${direction}`);
      if (point === 0) return null;
      pump();
      return pointTimes[point - 1];
    },
    // Settles once the client drew every message given so far.
    async settled() {
      const client = await connection.client;
      await client.settled();
      if (failure !== null) throw failure;
    },
    // Releases the reader, the client, and a runtime that the player made.
    async close() {
      if (closed) return;
      closed = true;
      stopRequests();
      await (await connection.client).close();
      exports.remote_raster_clip_destroy(clip);
      await release();
    },
  });
}

// The byte count of the varint at `offset` of `bytes`.
function varintLength(bytes, offset) {
  let length = 1;
  while (bytes[offset + length - 1] & 0x80) length++;
  return length;
}
