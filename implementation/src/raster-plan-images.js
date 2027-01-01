// The plan images of one client endpoint on its paint renderer
// (src/raster-stream-client.js), by engine image index.
//
// A renderer has one image for each index, and every connection numbers its
// images from 0. The renderer can have more than one client, such as two
// players of one page. So each client keeps its images here, and the
// renderer has those of one client at a time: the client whose frame draws.
// show() puts them there. The renderer calls a frame's decode() when the
// frame's turn comes and draws one frame at a time, so a client that calls
// show() in decode() draws with its own images.
//
// The images of the client that drew last stay in the renderer: a renderer
// with one client gets each image once.

// The images that each renderer has: the Map of one client.
const shownImages = new WeakMap();

export function createPlanImages(renderer) {
  const images = new Map();
  const shown = () => shownImages.get(renderer) === images;
  return Object.freeze({
    // Sets the image at `imageIndex`; null removes it.
    set(imageIndex, image) {
      if (image === null) images.delete(imageIndex);
      else images.set(imageIndex, image);
      if (shown()) renderer.setImage(imageIndex, image);
    },
    show() {
      if (shown()) return;
      for (const imageIndex of shownImages.get(renderer)?.keys() ?? []) {
        if (!images.has(imageIndex)) renderer.setImage(imageIndex, null);
      }
      for (const [imageIndex, image] of images) renderer.setImage(imageIndex, image);
      shownImages.set(renderer, images);
    },
    close() {
      if (shown()) {
        for (const imageIndex of images.keys()) renderer.setImage(imageIndex, null);
        shownImages.delete(renderer);
      }
      images.clear();
    },
  });
}
