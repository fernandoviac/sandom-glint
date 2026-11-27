// Compares the frames of a Glint client with the expected frames of the
// conformance clips (docs/conformance.md). The client writes each frame of
// the manifest as a PNG file at the path that the manifest gives
// (<clip>/<time>.png) in a directory of its own. The tool reads each
// expected frame and the client's frame, compares them with the
// tolerance of the frame, and writes one block for each frame that does
// not match: the clip, the time, the count of pixels outside the channel
// limit and the largest difference, then the pixels with their expected
// and client values. It exits with status 1 when a frame does not match.
//
//   deno run --allow-read tools/compare.js <client directory> [expected directory]
//
// The expected directory is test/fixtures/expected/ of this repository by
// default.

const PNG_SIGNATURE = [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A];
// The count of failing pixels that the report of one frame lists.
export const LISTED_PIXELS = 10;

function fail(message) {
  throw new Error(`PNG: ${message}`);
}

// The pixels of the PNG file `bytes` as 8-bit RGBA with straight alpha, row
// by row from the top: { width, height, pixels }. The file has bit depth 8
// and colour type 6 (RGBA) or 2 (RGB, alpha 255), and no interlace.
export async function decodePng(bytes) {
  if (bytes.length < 8 || PNG_SIGNATURE.some((byte, index) => bytes[index] !== byte)) fail("the file does not start with the PNG signature");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let header = null;
  const data = [];
  let offset = 8;
  for (;;) {
    if (offset + 12 > bytes.length) fail(`the chunk at byte ${offset} is cut`);
    const length = view.getUint32(offset);
    const type = String.fromCharCode(...bytes.subarray(offset + 4, offset + 8));
    if (offset + 12 + length > bytes.length) fail(`the ${type} chunk at byte ${offset} is cut`);
    const body = bytes.subarray(offset + 8, offset + 8 + length);
    offset += 12 + length;
    if (type === "IHDR") {
      header = {
        width: view.getUint32(body.byteOffset - bytes.byteOffset),
        height: view.getUint32(body.byteOffset - bytes.byteOffset + 4),
        depth: body[8],
        colorType: body[9],
        interlace: body[12],
      };
    } else if (type === "IDAT") data.push(body);
    else if (type === "IEND") break;
  }
  if (header === null) fail("the file has no IHDR chunk");
  const { width, height, depth, colorType, interlace } = header;
  if (depth !== 8 || (colorType !== 2 && colorType !== 6) || interlace !== 0) {
    fail(`bit depth ${depth}, colour type ${colorType}, interlace ${interlace}; the tool reads bit depth 8, colour type 6 or 2, no interlace`);
  }
  const channels = colorType === 6 ? 4 : 3;
  const stream = new Blob(data).stream().pipeThrough(new DecompressionStream("deflate"));
  const filtered = new Uint8Array(await new Response(stream).arrayBuffer());
  const rowLength = width * channels;
  if (filtered.length !== height * (rowLength + 1)) {
    fail(`the image data holds ${filtered.length} bytes; ${width} × ${height} with ${channels} channels needs ${height * (rowLength + 1)}`);
  }
  const raw = new Uint8Array(height * rowLength);
  for (let y = 0; y < height; y++) {
    const filter = filtered[y * (rowLength + 1)];
    const source = filtered.subarray(y * (rowLength + 1) + 1, (y + 1) * (rowLength + 1));
    const row = raw.subarray(y * rowLength, (y + 1) * rowLength);
    const above = y > 0 ? raw.subarray((y - 1) * rowLength, y * rowLength) : new Uint8Array(rowLength);
    for (let x = 0; x < rowLength; x++) {
      const left = x >= channels ? row[x - channels] : 0;
      const up = above[x];
      const upLeft = x >= channels ? above[x - channels] : 0;
      let predictor;
      if (filter === 0) predictor = 0;
      else if (filter === 1) predictor = left;
      else if (filter === 2) predictor = up;
      else if (filter === 3) predictor = (left + up) >> 1;
      else if (filter === 4) {
        const estimate = left + up - upLeft;
        const toLeft = Math.abs(estimate - left);
        const toUp = Math.abs(estimate - up);
        const toUpLeft = Math.abs(estimate - upLeft);
        predictor = toLeft <= toUp && toLeft <= toUpLeft ? left : toUp <= toUpLeft ? up : upLeft;
      } else fail(`row ${y} has filter type ${filter}`);
      row[x] = (source[x] + predictor) & 0xFF;
    }
  }
  if (channels === 4) return { width, height, pixels: raw };
  const pixels = new Uint8Array(width * height * 4);
  for (let index = 0; index < width * height; index++) {
    pixels.set(raw.subarray(index * 3, index * 3 + 3), index * 4);
    pixels[index * 4 + 3] = 255;
  }
  return { width, height, pixels };
}

// The difference of pixel `index` of the 8-bit RGBA images `expected` and
// `actual`: the largest difference of its four channels, in units of
// 1/255, with each colour channel premultiplied by its alpha.
export function pixelDifference(expected, actual, index) {
  const at = index * 4;
  const expectedAlpha = expected[at + 3];
  const actualAlpha = actual[at + 3];
  let largest = Math.abs(expectedAlpha - actualAlpha);
  for (let channel = 0; channel < 3; channel++) {
    largest = Math.max(largest, Math.abs(expected[at + channel] * expectedAlpha - actual[at + channel] * actualAlpha) / 255);
  }
  return largest;
}

// Compares the decoded images `expected` and `actual` with `tolerance`
// ({ channel, pixels, maximum }, docs/conformance.md, "Tolerances").
// Returns { matches, outside, largest, failing }: whether the frames
// match, the count of pixels whose difference is above `channel`, the
// largest difference, and the first LISTED_PIXELS failing pixels as
// { x, y, expected, actual, difference }. When the count is above
// `pixels`, every pixel outside `channel` fails; else only the pixels
// above `maximum` fail.
export function compareImages(expected, actual, tolerance) {
  if (expected.width !== actual.width || expected.height !== actual.height) {
    return { matches: false, size: { expected: [expected.width, expected.height], actual: [actual.width, actual.height] }, outside: 0, largest: 0, failing: [] };
  }
  const count = expected.width * expected.height;
  let outside = 0;
  let above = 0;
  let largest = 0;
  for (let index = 0; index < count; index++) {
    const difference = pixelDifference(expected.pixels, actual.pixels, index);
    if (difference > tolerance.channel) outside++;
    if (difference > tolerance.maximum) above++;
    if (difference > largest) largest = difference;
  }
  const matches = outside <= tolerance.pixels && above === 0;
  const limit = outside > tolerance.pixels ? tolerance.channel : tolerance.maximum;
  const failing = [];
  for (let index = 0; !matches && index < count && failing.length < LISTED_PIXELS; index++) {
    const difference = pixelDifference(expected.pixels, actual.pixels, index);
    if (difference <= limit) continue;
    failing.push({
      x: index % expected.width,
      y: Math.floor(index / expected.width),
      expected: Array.from(expected.pixels.subarray(index * 4, index * 4 + 4)),
      actual: Array.from(actual.pixels.subarray(index * 4, index * 4 + 4)),
      difference,
    });
  }
  return { matches, outside, largest, failing };
}

// The result of each frame of the manifest of `expectedDirectory` (a
// file URL that ends in "/") against the frames of `clientDirectory`:
// { clip, time, tolerance, matches, missing, outside, largest, failing }.
export async function compareDirectories(clientDirectory, expectedDirectory) {
  const manifest = JSON.parse(await Deno.readTextFile(new URL("manifest.json", expectedDirectory)));
  const results = [];
  for (const { clip, time, file, tolerance } of manifest.frames) {
    const entry = { clip, time, file, tolerance };
    let clientBytes;
    try {
      clientBytes = await Deno.readFile(new URL(file, clientDirectory));
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
      results.push({ ...entry, matches: false, missing: true });
      continue;
    }
    const expected = await decodePng(await Deno.readFile(new URL(file, expectedDirectory)));
    let actual;
    try {
      actual = await decodePng(clientBytes);
    } catch (error) {
      results.push({ ...entry, matches: false, unreadable: error.message });
      continue;
    }
    results.push({ ...entry, ...compareImages(expected, actual, tolerance) });
  }
  return results;
}

const channels = (values) => `(${values.join(", ")})`;

// The report lines of one result that does not match.
export function reportLines(result) {
  const name = `${result.clip} at ${result.time} µs (${result.file})`;
  if (result.missing) return [`${name}: the client wrote no frame`];
  if (result.unreadable) return [`${name}: the client's frame is not a PNG file that the tool reads: ${result.unreadable}`];
  if (result.size) {
    return [`${name}: the client's frame is ${result.size.actual.join(" × ")} pixels; the expected frame is ${result.size.expected.join(" × ")}`];
  }
  const { channel, pixels, maximum } = result.tolerance;
  const lines = [
    `${name}: ${result.outside} pixels differ by more than ${channel} (limit ${pixels} pixels); the largest difference is ${round(result.largest)} (limit ${maximum})`,
  ];
  for (const { x, y, expected, actual, difference } of result.failing) {
    lines.push(`  pixel (${x}, ${y}): expected RGBA ${channels(expected)}, client RGBA ${channels(actual)}, difference ${round(difference)}`);
  }
  if (result.outside > result.failing.length && result.outside > pixels) lines.push(`  and ${result.outside - result.failing.length} more pixels`);
  return lines;
}

const round = (value) => Math.round(value * 100) / 100;

function directory(path) {
  return new URL(path.endsWith("/") ? path : `${path}/`, `file://${Deno.cwd()}/`);
}

if (import.meta.main) {
  const [client, expected] = Deno.args;
  if (client === undefined) throw new Error("compare needs the client's directory: deno run --allow-read tools/compare.js <client directory> [expected directory]");
  const results = await compareDirectories(directory(client),
    expected === undefined ? new URL("../test/fixtures/expected/", import.meta.url) : directory(expected));
  const failed = results.filter((result) => !result.matches);
  for (const result of failed) console.log(reportLines(result).join("\n"));
  console.log(`${results.length} frames: ${results.length - failed.length} match, ${failed.length} do not`);
  if (failed.length > 0) Deno.exit(1);
}
