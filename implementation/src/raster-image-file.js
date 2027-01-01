// The images that go as their image file (sandom-glint docs/resources.md,
// "Image files"): an Image message and an image of Canvas data carry the
// file, and the client decodes it. A photo is then as large as its file;
// the codec of a connection cannot make its pixels small.
import { decodeImageFile, imageFileFormat } from "sandom/paint";
import { glintConstant } from "./glint-constants.js";

// The sample type that says that the payload is an image file.
export const SAMPLE_IMAGE_FILE = glintConstant("REMOTE_RASTER_SAMPLE_IMAGE_FILE");
// The file formats that every client decodes. An image of another file
// format goes as its pixels.
const CARRIED = new Set(["jpeg", "png", "webp"]);

// The image file that carries the renderer image entry `entry`, or null
// when its pixels go.
export function carriedImageFile(entry) {
  const file = entry.file ?? null;
  return file !== null && CARRIED.has(imageFileFormat(file)) ? file : null;
}

// The image descriptor of the received image file `bytes`, of `width` x
// `height` pixels by its message. `refuse(byte, value, cause)` gives the
// error of a file that does not decode (the byte 13 of the encoding: the
// sample type) or that has another size (the byte 0 or 4).
export async function decodeCarriedImageFile(bytes, width, height, refuse) {
  if (!CARRIED.has(imageFileFormat(bytes))) throw refuse(13, SAMPLE_IMAGE_FILE, undefined);
  let descriptor;
  try {
    descriptor = await decodeImageFile(bytes);
  } catch (cause) {
    throw refuse(13, SAMPLE_IMAGE_FILE, cause);
  }
  if (descriptor.width !== width) throw refuse(0, descriptor.width, undefined);
  if (descriptor.height !== height) throw refuse(4, descriptor.height, undefined);
  return descriptor;
}
