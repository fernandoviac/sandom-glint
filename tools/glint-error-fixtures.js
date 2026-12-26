// Writes the error fixtures of the conformance clips (docs/conformance.md,
// "Error fixtures"): each is a copy of a conformance clip of
// test/fixtures/ with a few bytes changed, so that a reader rejects it with
// one error code. The bytes keep their length, so the records and the
// Index of the copy stay where they were. The tool checks that
// tools/inspect.js gives each fixture its error, and writes
// test/fixtures/<name>.glint.
//
//   deno run --allow-read --allow-write tools/glint-error-fixtures.js
//
// The test test/inspect_test.js checks that each fixture holds the bytes
// that this tool writes and that the reader gives its error.

import { readClip } from "./glint-clips.js";
import { readVarint } from "./inspect.js";

// The offset of the body of the message `message` (a message of readClip)
// in the clip `bytes`.
function bodyOffset(bytes, message) {
  return message.offset + 1 + readVarint(bytes, message.offset + 1).length;
}

// The first message of the clip `bytes` that `test` accepts.
function firstMessage(bytes, test) {
  const record = readClip(bytes).records.find((candidate) => candidate.message !== undefined && test(candidate.message));
  if (record === undefined) throw new Error("the source clip has no message that the error fixture changes");
  return record.message;
}

// The error fixtures: the name, the source clip, the error code that a
// reader gives, and `change(bytes)`, which changes a copy of the source.
export const ERROR_FIXTURES = [
  {
    name: "format-version-7",
    source: "glint-hotspots",
    error: 24,
    // The Glint format version of the Header (clip byte 14) is 7.
    change(bytes) {
      new DataView(bytes.buffer).setUint32(14, 7, true);
    },
  },
  {
    name: "canvas-identity-differs",
    source: "canvas-2d",
    error: 37,
    // The last pixel byte of the first Canvas data image changes, so the
    // SHA-256 of the payload differs from the identity.
    change(bytes) {
      const message = firstMessage(bytes, (candidate) => candidate.name === "Canvas data" && candidate.dataKind === 1);
      bytes[bodyOffset(bytes, message) + message.bodyLength - 1] ^= 0xFF;
    },
  },
  {
    name: "canvas-list-missing",
    source: "canvas-2d",
    error: 37,
    // The first Canvas message names a command list that no Canvas data
    // message installed: the first byte of its list identity changes.
    change(bytes) {
      const message = firstMessage(bytes, (candidate) => candidate.name === "Canvas");
      bytes[bodyOffset(bytes, message) + 4] ^= 0xFF;
    },
  },
  {
    name: "canvas-data-kind-4",
    source: "canvas-2d",
    error: 36,
    // The first Canvas data message has data kind 4.
    change(bytes) {
      const message = firstMessage(bytes, (candidate) => candidate.name === "Canvas data");
      bytes[bodyOffset(bytes, message) + 32] = 4;
    },
  },
  {
    name: "canvas-index-outside",
    source: "canvas-2d",
    error: 23,
    // The Canvas message of image index 1, the one canvas at that index,
    // installs its canvas at image index 32768, outside the index space of
    // image kind 0.
    change(bytes) {
      const message = firstMessage(bytes, (candidate) => candidate.name === "Canvas" && candidate.image === 1);
      new DataView(bytes.buffer).setUint32(bodyOffset(bytes, message), 32768, true);
    },
  },
  {
    name: "glyphs-inconsistent",
    source: "wave",
    error: 17,
    // The first file range of the first Glyphs message moves to file
    // offset 0, where the Font message wrote the header of the font file:
    // its glyph bytes differ from nonzero bytes that the file holds.
    change(bytes) {
      const message = firstMessage(bytes, (candidate) => candidate.name === "Glyphs");
      new DataView(bytes.buffer).setUint32(bodyOffset(bytes, message) + 4, 0, true);
    },
  },
  {
    name: "image-transfer-7",
    source: "image-kinds",
    error: 22,
    // The first Image message has transfer function 7, outside its table.
    change(bytes) {
      const message = firstMessage(bytes, (candidate) => candidate.name === "Image" && candidate.entryKind === 0);
      bytes[bodyOffset(bytes, message) + 22] = 7;
    },
  },
  {
    name: "path-bounds-differ",
    source: "svg-paths",
    error: 13,
    // The maximum x of the first Path message's bounds moves 1024 f32
    // steps up, away from the bounds of its path text.
    change(bytes) {
      const message = firstMessage(bytes, (candidate) => candidate.name === "Path");
      const view = new DataView(bytes.buffer);
      const at = bodyOffset(bytes, message) + 5 + 32;
      view.setUint32(at, view.getUint32(at, true) + 1024, true);
    },
  },
];

// The bytes of the error fixture `fixture`, from the bytes of its source
// clip.
export function errorFixture(fixture, source) {
  const bytes = source.slice();
  fixture.change(bytes);
  return bytes;
}

if (import.meta.main) {
  const { inspect } = await import("./inspect.js");
  const fixtures = new URL("../test/fixtures/", import.meta.url);
  for (const fixture of ERROR_FIXTURES) {
    const bytes = errorFixture(fixture, await Deno.readFile(new URL(`${fixture.source}.glint`, fixtures)));
    try {
      inspect(bytes);
      throw new Error(`the error fixture ${fixture.name} gives no error; it gives error ${fixture.error}`);
    } catch (error) {
      if (!error.message.includes(`(error ${fixture.error}`)) {
        throw new Error(`the error fixture ${fixture.name} gives "${error.message}"; it gives error ${fixture.error}`);
      }
    }
    await Deno.writeFile(new URL(`${fixture.name}.glint`, fixtures), bytes);
    console.log(`test/fixtures/${fixture.name}.glint: error ${fixture.error}`);
  }
}
