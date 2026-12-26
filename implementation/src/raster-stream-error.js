// The error of a failed remote raster export: the core's error code,
// byte offset and value (docs/specifications/remote-raster-stream.md,
// "Errors"; the clip errors, codes 24 to 35, are those of sandom-glint
// docs/clips.md, "Errors"). A caller reads them as fields, for example
// code 10 and the format version of a clip that this Sandom cannot read.
import { layoutConstant } from "sandom/src/wasm/layout-table.js";

const FIRST_CLIP_ERROR = layoutConstant("REMOTE_RASTER_ERROR_CLIP_HEADER");
// The stream errors after the clip errors (the 2D canvas messages).
const FIRST_CANVAS_ERROR = layoutConstant("REMOTE_RASTER_ERROR_CANVAS_LAYOUT");
// The error of a clip edit (core/remote-raster-edit.watpart).
const EDIT_ERROR = layoutConstant("REMOTE_RASTER_ERROR_EDIT_RESOURCES");

export class RemoteRasterError extends Error {
  name = "RemoteRasterError";

  // `supported`: for error 24 at a version field of a clip's Header, the
  // one version that this reader reads; 0 otherwise.
  constructor(operation, code, offset, value, supported = 0) {
    const table = (code >= FIRST_CLIP_ERROR && code < FIRST_CANVAS_ERROR) || code === EDIT_ERROR ? "sandom-glint docs/clips.md"
      : "docs/specifications/remote-raster-stream.md";
    const version = supported === 0 ? "" : `: the clip has version ${value}; this player reads only version ${supported}`;
    super(`${operation}: remote raster error ${code} (${table}, "Errors") at byte ${offset}, value ${value}${version}`);
    this.code = code;
    this.offset = offset;
    this.value = value;
    this.supported = supported;
  }
}

export function remoteRasterError(exports, state, operation) {
  const code = exports.remote_raster_error_code(state);
  const offset = exports.remote_raster_error_offset(state);
  return new RemoteRasterError(operation, code, offset, exports.remote_raster_error_value(state),
    code === FIRST_CLIP_ERROR ? exports.remote_raster_clip_supported(offset) : 0);
}
