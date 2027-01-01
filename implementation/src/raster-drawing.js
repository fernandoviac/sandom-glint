// The document drawings of a Glint client (sandom-glint docs/resources.md,
// "Document drawing (data kind 3)"): the frame of an image document, such
// as an SVG image, that a Canvas data message carries as the messages of
// one frame. The renderer draws each drawing into a bitmap of the size of
// its Configuration, with a client endpoint and a paint renderer of its
// own (src/raster-stream-client.js), and gives the image entry of that
// bitmap, which an Image command and a command list draw.
//
//   const drawings = createDrawingRenderer();
//   const entry = await drawings.draw(payload, identity, fontFile);  // { width, height, descriptor }
//   ...
//   await drawings.close();
//
// The renderers are in SVG image mode (Sandom's `svgImageRasterMode`), as
// Sandom's SVG image renderer that rasters an SVG image locally is: the
// bitmap of a drawing has the pixels of a local raster of the image. A
// drawing that holds drawings draws them first, each depth with a renderer
// of its own, so that the image and path indices of the depths stay apart.
//
// A paint renderer has a renderer core and a glyph generator of its own,
// two WebAssembly memories that go only with the garbage collector, and a
// browser's process has room for some 124 of them. A caller that makes one
// drawing renderer after another gives each the same `depths`, a list that
// it keeps: the paint renderers stay in it, with their render contexts,
// whose device and pipelines the next drawing would otherwise make again.
import { createPaintRenderer } from "sandom/paint";
import { connectRemoteRaster } from "./raster-stream-client.js";

// The socket of a drawing's client: the drawing holds the server's side,
// and the client's Acknowledge needs no answer.
const drawingSocket = () => ({
  binaryType: "arraybuffer",
  addEventListener() {},
  send() {},
  close() {},
});

// `graphicsDevice` is the GPU device of the drawing renderers (null for
// Sandom's default). `depths` holds for each depth its paint renderer (a
// Promise) and the chain of its draws, which take turns, as one client draws
// at a time on a renderer: also the draws of two drawing renderers that
// share the list. Without `depths`, the drawing renderer has a list of its
// own, and releases it at close.
export function createDrawingRenderer({ graphicsDevice = null, depths = null } = {}) {
  const ownsDepths = depths === null;
  depths ??= [];
  // The depths that this drawing renderer drew at.
  const used = new Set();
  // The image entry of each drawing that this renderer drew, by its
  // identity (hex): the bitmap depends on the payload alone.
  const drawn = new Map();
  let closed = false;

  function depthAt(depth) {
    used.add(depth);
    if (depths[depth] === undefined) {
      const made = { renderer: createPaintRenderer({ graphicsDevice, svgImageMode: true }), turn: Promise.resolve() };
      depths[depth] = made;
      // A renderer that failed to make leaves the list: the next drawing
      // makes another. The drawing that waits for it reports the error.
      made.renderer.catch(() => {
        if (depths[depth] === made) delete depths[depth];
      });
    }
    return depths[depth];
  }

  async function drawNow(payload, fontFile, renderer, depth) {
    let frame = null;
    let failure = null;
    const client = await connectRemoteRaster(drawingSocket(), {
      renderer,
      drawing: payload,
      fontFile,
      readback: "float32",
      drawDrawing: (inner, identity) => draw(inner, identity, fontFile, depth + 1),
      onFrame: (result) => {
        frame = result;
      },
      onFailure: (error) => {
        failure ??= error;
      },
    });
    try {
      await client.settled();
    } finally {
      await client.close();
    }
    if (failure !== null) throw failure;
    if (frame === null) throw new Error("A document drawing drew no frame");
    // The readback's pixels belong to the render context's ring: the entry
    // keeps a copy.
    const descriptor = Object.freeze({
      width: frame.width,
      height: frame.height,
      rowStride: frame.rowStride,
      pixels: frame.pixels.slice(),
      channelLayout: frame.channelLayout,
      sampleType: frame.sampleType,
      bitsPerSample: frame.bitsPerSample,
      colorEncoding: frame.colorEncoding,
      alphaMode: frame.alphaMode,
      metadata: frame.metadata,
    });
    return Object.freeze({
      width: descriptor.width,
      height: descriptor.height,
      naturalWidth: descriptor.width,
      naturalHeight: descriptor.height,
      descriptor,
    });
  }

  // The image entry of the drawing `payload` of `identity` (32 bytes) at
  // `depth` (0 for a drawing of a connection). `fontFile(identity)` gives
  // the bytes of each font file that the connection holds as Canvas data,
  // which the drawing and the drawings it holds name.
  function draw(payload, identity, fontFile, depth = 0) {
    if (closed) throw new Error("This document drawing renderer is closed");
    const name = identity.toHex();
    let entry = drawn.get(name);
    if (entry === undefined) {
      const at = depthAt(depth);
      entry = at.turn.then(async () => drawNow(payload, fontFile, await at.renderer, depth));
      at.turn = entry.then(() => {}, () => {});
      drawn.set(name, entry);
      entry.catch(() => {
        if (drawn.get(name) === entry) drawn.delete(name);
      });
    }
    return entry;
  }

  return Object.freeze({
    draw,
    // Settles after the draws at the depths that this drawing renderer drew
    // at, and releases the render contexts of the paint renderers of its own
    // list.
    async close() {
      if (closed) return;
      closed = true;
      drawn.clear();
      for (const depth of used) {
        const at = depths[depth];
        if (at === undefined) continue;
        await at.turn;
        if (ownsDepths) await (await at.renderer).release();
      }
    },
  });
}
