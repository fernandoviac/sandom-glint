// The coverage of the conformance clips (docs/conformance.md,
// "Coverage"): for each record, field value, error code and behaviour of
// the specification that a clip can hold, the conformance clips of
// test/fixtures/ that hold it. The tool reads each clip with
// tools/glint-clips.js and tools/inspect.js (codec none), collects the
// facts of its messages and of the decoded records of its frames, and
// writes the coverage tables of docs/conformance.md. A clip that the reader
// rejects covers only its error code.
//
//   deno run --allow-read tools/glint-coverage.js [fixtures directory]
//
// The test test/coverage_test.js checks that docs/conformance.md holds the
// tables that this tool writes.

import { readClip } from "./glint-clips.js";
import { pathBounds, pathSegments } from "./glint-path-bounds.js";

const names = (list) => list.map((name, value) => [value, name]);
const BORDER_STYLES = names(["solid", "double", "dashed", "dotted", "inset", "outset", "groove", "ridge", "none", "hidden"]);
const GRADIENT_KINDS = [[1, "linear"], [2, "radial"], [3, "conic"], [4, "COLR linear"], [5, "COLR radial"], [6, "COLR concentric radial"], [7, "COLR sweep"]];
const SPACES = names(["srgb", "srgb-linear", "lab", "oklab", "xyz-d65", "hsl", "hwb", "lch", "oklch", "display-p3", "display-p3-linear", "a98-rgb", "prophoto-rgb", "rec2020", "xyz-d50"]);
const HUE_METHODS = names(["shorter", "longer", "increasing", "decreasing"]);
const BLEND_MODES = names(["normal", "multiply", "screen", "overlay", "darken", "lighten", "color-dodge", "color-burn", "hard-light", "soft-light", "difference", "exclusion", "hue", "saturation", "color", "luminosity"]);
const COMPOSITES = names(["source-over", "clear", "source", "destination", "destination-over", "source-in", "destination-in", "source-out", "destination-out", "source-atop", "destination-atop", "xor", "plus", "plus-darker"]);
const MASK_MODES = names(["match-source", "alpha", "luminance"]);
const MASK_COMPOSITES = names(["add", "subtract", "intersect", "exclude"]);
const FILTER_KINDS = [[1, "matrix"], [2, "blur"], [3, "drop shadow"], [4, "flood"], [5, "slot matrix"], [6, "slot blur"], [7, "offset"],
  [8, "composite"], [9, "blend"], [10, "morphology"], [11, "color space"], [12, "clip"], [13, "source"]];
const CHANNEL_LAYOUTS = names(["gray", "gray-alpha", "rgb", "rgba"]);
const SAMPLE_TYPES = names(["uint8", "uint16", "float16", "float32"]);
// The formats of an image file, by the names that tools/inspect.js gives.
const FILE_FORMATS = ["jpeg", "png", "webp"];
const ALPHA_MODES = names(["opaque", "straight", "premultiplied"]);
const TRANSFERS = names(["srgb", "linear", "gamma", "pq", "hlg", "rec2020", "prophoto-rgb"]);
const PRIMARIES = names(["srgb", "display-p3", "rec2020", "a98-rgb", "prophoto-rgb", "xyz-d50", "xyz-d65"]);
const CAPS = names(["butt", "round", "square"]);
const JOINS = names(["miter", "round", "bevel"]);
const PATH_KINDS = names(["SVG path", "color glyph layer", "text stroke"]);
const OPCODES = [
  [1, "Rect"], [2, "Text"], [3, "Image"], [4, "Box shadow"], [5, "Push clip"], [6, "Pop clip"], [7, "Push group"], [8, "Pop group"],
  [9, "SVG path"], [10, "Push backdrop filter"], [11, "Pop backdrop filter"], [12, "Push mask"], [13, "Push mask layer"],
  [14, "Pop mask layer"], [15, "Push background"], [16, "Push blend layer"], [17, "Pop blend layer"], [18, "Pop background"],
  [20, "Set scroll"], [22, "Scrollbar"], [23, "Color glyph"],
];
const ERRORS = [
  [3, "a body shorter than its fixed fields"], [4, "an unknown delta operation"], [5, "a `COPY` outside the base stream"],
  [6, "a stream out of order in a Delta"], [7, "a Delta base that the client does not keep"],
  [8, "a font number without a Font message, or a Font message that the client cannot register"],
  [13, "a path without a definition, or Path bounds more than one f32 step from the client's own"],
  [14, "a glyph stream of more than 161,319 entries"],
  [17, "a font file range outside the file, or a range whose bytes differ from the bytes that the file holds"],
  [18, "a command stream that breaks a rule of the frame streams"],
  [19, "a Variation message whose key or optical sizing byte breaks its rule"],
  [20, "a color glyph slot outside the capacity, or a program that breaks a rule"],
  [21, "a stream that breaks its record rules before the plan"], [22, "an Image enumeration value outside its table"],
  [23, "an Image, Image release, Path or Canvas kind or index outside its space"],
  [36, "a Canvas data kind or payload layout that format 17 does not have"],
  [37, "a Canvas data payload whose SHA-256 differs from its identity, or a name of data that the client does not hold"],
  [24, "not a clip of version 2 with messages of format 17"], [25, "an unknown record kind"], [26, "a record out of the order of a clip"],
  [27, "a presentation time out of order"], [28, "a sequence, base or command revision out of order"],
  [29, "a record that ends after the clip"], [30, "a resource count that differs from the Resource records"],
  [31, "an Index that differs from the records"], [32, "a seek in a clip without an Index"], [33, "a segment name that breaks its rule"],
  [34, "a Hotspots record that breaks its rule"], [35, "a hotspot whose target is not a segment"],
];
const FAILURES = [
  [1, "COMMAND"], [2, "CLIP_ENTRIES"], [3, "ORDER"], [4, "GLYPH_SPAN"], [5, "SCROLL_REFERENCE"], [6, "STOP_SPAN"], [7, "STOP_HINT"],
  [8, "FONT"], [9, "VARIATION_KEY"], [10, "UNITS_PER_EM"], [11, "GLYPH_ROW"], [12, "PATH_ROW"], [13, "CLIP_AFFINE"],
  [14, "IMAGE_INDEX"], [15, "FILTER_KIND"], [16, "MASK_LAYER"], [17, "INTERPOLATION"], [20, "COMPOSITE"], [22, "FILTER_SLOT"],
];

const each = (list, item, key) => list.map(([value, name]) => [item(name, value), key(value)]);

// The coverage tables: a title, the section of the specification that
// defines the items, and the items, each [text, fact].
export const SECTIONS = [
  {
    title: "Clips",
    defined: "[Glint clips](clips.md)",
    items: [
      ["A still: one Keyframe at time 0", "clip still"],
      ["Delta frames", "message 8"],
      ["More than one keyframe point", "clip points"],
      ["A keyframe point whose list leaves out a replaced Resource record", "clip replaced"],
      ["A Configuration at a later keyframe point", "configuration change"],
      ["Segment records", "record Segment"],
      ["Hotspots records", "record Hotspots"],
      ["A Hotspots record without a hotspot", "hotspots empty"],
      ["Codec none", "codec 4"],
      ["Codec zstd", "codec 1"],
      ["Codec deflate-raw", "codec 2"],
    ],
  },
  {
    title: "Configuration",
    defined: "\"Configuration (2)\" in [the resources](resources.md)",
    items: [
      ["Render mode 0 (standard dynamic range)", "configuration render mode 0"],
      ["Render mode 1 (high dynamic range)", "configuration render mode 1"],
      ["A device scale other than 1", "configuration scale"],
      ["A visible rectangle that does not start at (0, 0)", "configuration visible origin"],
      ["A background that is not opaque", "configuration transparent"],
      ["Text thickening above 0", "configuration thickening"],
    ],
  },
  {
    title: "Fonts and glyphs",
    defined: "\"Font (3)\", \"Glyphs (13)\" and \"Variation (17)\" in [the resources](resources.md)",
    items: [
      ["A Font message of a new file (file source 0xFFFFFFFF)", "font new file"],
      ["A Font message on the file of an earlier font", "font earlier file"],
      ["A Font message of a face index above 0", "font face index"],
      ["A Font message with axis records", "font axes"],
      ["A Font message that carries the whole file", "font whole file"],
      ["A Glyphs message", "message 13"],
      ["A font file identity that a Canvas data font file of the clip also has", "font identity canvas"],
      ["A font file identity that another conformance clip also has", "font identity shared"],
      ["A Variation message with pairs", "variation pairs"],
      ["A Variation message with optical sizing off", "variation optical sizing off"],
    ],
  },
  {
    title: "Color glyphs",
    defined: "\"Color glyph (14)\" in [the resources](resources.md)",
    items: [
      ["A Color glyph message", "message 14"],
      ["A FILL with a color", "program FILL"],
      ["A FILL of the text color", "program FILL text color"],
      ...each(GRADIENT_KINDS.slice(3), (name) => `A FILL with a gradient of kind ${name}`, (value) => `program gradient ${value}`),
      ["A FILL gradient with extend mode repeat", "program gradient repeat"],
      ["A FILL gradient with extend mode reflect", "program gradient reflect"],
      ["PUSH_GROUP and POP_GROUP", "program PUSH_GROUP"],
      ["PUSH_CLIP and POP_CLIP", "program PUSH_CLIP"],
      ["PUSH_MASK and POP_MASK", "program PUSH_MASK"],
      ["NOP", "program NOP"],
    ],
  },
  {
    title: "Images",
    defined: "\"Image (4)\" and \"Image release (5)\" in [the resources](resources.md)",
    items: [
      ["An Image message of entry kind 0 (decoded image)", "image kind 0"],
      ["An Image message of entry kind 1 with whole pixel 0 (`CBDT`)", "image kind 1 quarter"],
      ["An Image message of entry kind 1 with whole pixel 1 (`sbix`)", "image kind 1 whole"],
      ["An Image message with contents opaque 1", "image opaque"],
      ...each(CHANNEL_LAYOUTS, (name) => `Channel layout ${name}`, (value) => `image layout ${value}`),
      ...each(SAMPLE_TYPES, (name) => `Sample type ${name}`, (value) => `image sample ${value}`),
      ...FILE_FORMATS.map((name) => [`An image file (sample type 4): ${name}`, `image file ${name}`]),
      ...each(ALPHA_MODES, (name) => `Alpha mode ${name}`, (value) => `image alpha ${value}`),
      ...each(TRANSFERS, (name) => `Transfer function ${name}`, (value) => `image transfer ${value}`),
      ...each(PRIMARIES, (name) => `Primaries ${name}`, (value) => `image primaries ${value}`),
      ["Canvas tone mapping 1", "image tone mapping"],
      ["An Image message at an index that holds an image", "image replaced"],
      ["An Image release message", "message 5"],
      ["An image index that a frame draws again after its Image release", "image after release"],
      ["A color picker plane (decoded image `0x7F00 + n`)", "image plane"],
    ],
  },
  {
    title: "Paths",
    defined: "\"Path (6)\" in [the resources](resources.md)",
    items: [
      ...each(PATH_KINDS, (name, value) => `A Path message of path kind ${value} (${name})`, (value) => `path kind ${value}`),
      ["A fill with fill rule evenodd", "path evenodd"],
      ["A stroke", "path stroke"],
      ...each(CAPS, (name) => `A stroke with cap ${name}`, (value) => `path cap ${value}`),
      ...each(JOINS, (name) => `A stroke with join ${name}`, (value) => `path join ${value}`),
      ["A stroke with dashes", "path dashes"],
      ["Path text with curves", "path curves"],
      ["Path text with arcs", "path arcs"],
      ["A stroke whose bounds hold the tip of a miter join", "path miter tip"],
      ["A stroke with miter joins and a segment shorter than a quarter of its width", "path degenerate stroke"],
      ["A Path message that replaces the definition of its index", "path replaced"],
    ],
  },
  {
    title: "2D canvases",
    defined: "\"Canvas data (18)\" and \"Canvas (19)\" in [the resources](resources.md)",
    items: [
      ["Canvas data of data kind 0 (font file)", "canvas data 0"],
      ["Canvas data of data kind 1 (image) with pixels", "canvas data 1 pixels"],
      ["Canvas data of data kind 1 (image) with an image file", "canvas data 1 file"],
      ["Canvas data of data kind 2 (command list)", "canvas data 2"],
      ["Canvas data of data kind 3 (document drawing)", "canvas data 3"],
      ["A document drawing whose Font names a font file of Canvas data", "drawing font canvas data"],
      ["A Canvas message of a document drawing", "canvas drawing"],
      ["A command list with an image source", "canvas source 1"],
      ["A command list with a command list source", "canvas source 2"],
      ["A command list with a font row", "canvas font row"],
      ["A command list with a pixel block of 8-bit samples", "canvas pixel block 0"],
      ["A command list with a pixel block of float16 samples", "canvas pixel block 1"],
      ["A command list of bitmap format 1 (float16)", "canvas float16"],
      ["A command list of color space display-p3", "canvas display-p3"],
      ["A command list of an opaque canvas", "canvas opaque"],
      ["A Canvas message", "message 19"],
      ["A Canvas message that replaces the canvas at its index", "canvas replaced"],
      ["An Image message and a Canvas message at one image index", "canvas image index"],
    ],
  },
  {
    title: "Commands",
    defined: "\"Stream 0: commands\" in [the frame streams](streams.md)",
    items: each(OPCODES, (name, value) => `${name} (${value})`, (value) => `opcode ${value}`),
  },
  {
    title: "Rect and box shadow",
    defined: "\"Rect (1)\" and \"Box shadow (4)\" in [the frame streams](streams.md)",
    items: [
      ["A rect that paints its fill (`flags & 3` = 1)", "rect paint 1"],
      ["A rect that paints its border (`flags & 3` = 2)", "rect paint 2"],
      ["A rect that paints its fill and its border (`flags & 3` = 3)", "rect paint 3"],
      ["A rect with TRANSFORM", "rect transform"],
      ["A rect with GRADIENT", "rect gradient"],
      ["A rect with NO_PIXEL_SNAP", "rect no snap"],
      ["A rect with AREA_COVERAGE", "rect area"],
      ["A rect with SVG_STROKE", "rect svg stroke"],
      ["A rect with elliptical radii", "rect elliptical"],
      ...each(BORDER_STYLES, (name) => `A border side of style ${name}`, (value) => `border ${value}`),
      ["An outset box shadow", "box shadow outset"],
      ["An INSET box shadow", "box shadow inset"],
      ["A box shadow with TRANSFORM", "box shadow transform"],
      ["A box shadow with a blur", "box shadow blur"],
    ],
  },
  {
    title: "Gradients",
    defined: "\"Gradient extension\" and \"Stream 3: gradient stops\" in [the frame streams](streams.md)",
    items: [
      ...each(GRADIENT_KINDS, (name, value) => `Gradient kind ${value} (${name})`, (value) => `gradient kind ${value}`),
      ["Extend mode repeat", "gradient repeat"],
      ["Extend mode reflect", "gradient reflect"],
      ["TILED", "gradient tiled"],
      ...each(SPACES, (name, value) => `Interpolation space ${value} (${name})`, (value) => `gradient space ${value}`),
      ...each(HUE_METHODS, (name) => `Hue method ${name}`, (value) => `gradient hue ${value}`),
      ["A stop without a position", "stop no position"],
      ["A stop with a missing component", "stop missing"],
      ["A color hint", "stop hint"],
      ["A stop with a length", "stop length"],
    ],
  },
  {
    title: "Text, images and paths in frames",
    defined: "\"Text (2)\", \"Image (3)\", \"Color glyph (23)\" and \"SVG path (9)\" in [the frame streams](streams.md)",
    items: [
      ["A text command with TRANSFORM", "text transform"],
      ["A text command with SHADOW", "text shadow"],
      ["A text command with SYNTHETIC_OBLIQUE", "text oblique"],
      ["A text command of style italic", "text italic"],
      ["A text command with a weight that is not a multiple of 100", "text weight"],
      ["A text command with a variation key", "text variation key"],
      ["A glyph entry of glyph 65535", "glyph invisible"],
      ["An image command of kind 0", "image command 0"],
      ["An image command of kind 1", "image command 1"],
      ["An image command with TRANSFORM", "image transform"],
      ["An image command with PIXELATED", "image pixelated"],
      ["An image command with NO_PIXEL_SNAP", "image no snap"],
      ["An image command with an ABUT flag", "image abut"],
      ["An image command whose source is a part of the image", "image source part"],
      ...each(PATH_KINDS, (name, value) => `An SVG path command of path kind ${value} (${name})`, (value) => `svg path kind ${value}`),
      ["An SVG path command with TRANSFORM", "svg path transform"],
      ["An SVG path command with GRADIENT", "svg path gradient"],
      ["An SVG path command with GLYPH_ORIGIN", "svg path glyph origin"],
      ["An SVG path command with ENTRY_BOUNDS", "svg path entry bounds"],
    ],
  },
  {
    title: "Clips, groups, masks and backgrounds",
    defined: "\"Clip entry\" to \"Background commands\" in [the frame streams](streams.md)",
    items: [
      ["A push clip without entries", "clip entries 0"],
      ["A push clip with more than one entry", "clip entries many"],
      ["A clip entry with radii", "clip radii"],
      ["A clip entry with AFFINE that folds into a rectangle", "clip affine axis"],
      ["A clip entry with AFFINE that does not fold into a rectangle", "clip affine rotated"],
      ["A clip entry with PATH_MASK", "clip path mask"],
      ["A clip entry with AREA", "clip area"],
      ["A clip entry with GLYPH_ORIGIN", "clip glyph origin"],
      ["A clip entry with a scroll reference", "clip scroll"],
      ...each(FILTER_KINDS, (name, value) => `Filter segment kind ${value} (${name})`, (value) => `filter ${value}`),
      ["A push group with an alpha below 1", "group alpha"],
      ["A push group with MASK", "group mask"],
      ...each(BLEND_MODES, (name, value) => `Push group blend mode ${value} (${name})`, (value) => `group blend ${value}`),
      ...each(COMPOSITES, (name, value) => `Push group composite ${value} (${name})`, (value) => `group composite ${value}`),
      ...each(MASK_MODES, (name, value) => `Mask layer mode ${value} (${name})`, (value) => `mask mode ${value}`),
      ...each(MASK_COMPOSITES, (name, value) => `Mask layer composite ${value} (${name})`, (value) => `mask composite ${value}`),
      ...each(BLEND_MODES.slice(1), (name, value) => `Blend layer mode ${value} (${name})`, (value) => `blend layer ${value}`),
    ],
  },
  {
    title: "Scrolling and resource requests",
    defined: "\"Set scroll (20)\", \"Scrollbar (22)\" and streams 2, 4 and 5 in [the frame streams](streams.md)",
    items: [
      ["A scroll entry other than entry 0", "scroll entry"],
      ["A scrollbar command of the viewport group", "scrollbar viewport"],
      ["A scrollbar command of a scroller group", "scrollbar scroller"],
      ["Scrollbar rows", "scrollbar rows"],
      ["A glyph row of stream 5", "request glyph"],
      ["A path row of stream 5", "request path"],
      ["A path row with coverage 1", "request coverage"],
    ],
  },
  {
    title: "Errors",
    defined: "\"Errors\" in [the specification](specification.md) and in [the clips](clips.md)",
    items: each(ERRORS, (text, value) => `Error ${value}: ${text}`, (value) => `error ${value}`),
  },
  {
    title: "Raster plan failures",
    defined: "\"Raster plan failures\" in [the frame streams](streams.md)",
    items: each(FAILURES, (name, value) => `Failure ${value} (${name})`, (value) => `failure ${value}`),
  },
];

// The error code that a reader's error names, or null.
function errorCode(error) {
  const match = /\(error (\d+)/.exec(error.message);
  return match === null ? null : Number(match[1]);
}

// The facts of the clip `bytes`: { facts, error, fontIdentities }. A clip
// that the reader rejects has only the fact of its error code.
export function clipFacts(bytes) {
  const facts = new Set();
  let clip;
  try {
    clip = readClip(bytes);
  } catch (error) {
    const code = errorCode(error);
    if (code !== null) facts.add(`error ${code}`);
    return { facts, error, fontIdentities: new Set() };
  }
  const add = (fact) => facts.add(fact);
  // The encoding of an Image message that carries pixels.
  const addPixels = (image) => {
    add(`image layout ${image.channelLayout}`);
    add(`image sample ${image.sampleType}`);
    add(`image alpha ${image.alphaMode}`);
    add(`image transfer ${image.transferFunction}`);
    add(`image primaries ${image.primaries}`);
    if (image.canvasToneMapping === 1) add("image tone mapping");
  };
  add(`codec ${clip.header.codec}`);
  const frames = clip.records.filter((record) => record.name === "Frame");
  if (frames.length === 1) add("clip still");
  if (clip.points.length > 1) add("clip points");
  let resourcesBefore = 0;
  for (const record of clip.records) {
    if (record.name === "Resource") resourcesBefore++;
    if (record.name !== "Frame") continue;
    const point = clip.points.find((candidate) => candidate.offset === record.offset);
    if (point !== undefined && point.list.length < resourcesBefore) add("clip replaced");
  }
  const fontIdentities = new Set();
  const canvasFonts = new Set();
  // The identities of the document drawings of the clip.
  const drawings = new Set();
  // The resource that holds each image and path index: an Image or Canvas
  // message, or a release.
  const images = new Map();
  const released = new Set();
  const paths = new Map();
  const canvases = new Map();
  let configurations = 0;
  for (const record of clip.records) {
    add(`record ${record.name}`);
    if (record.name === "Hotspots" && record.hotspots.length === 0) add("hotspots empty");
    const message = record.message;
    if (message === undefined) continue;
    add(`message ${message.kind}`);
    if (message.kind === 2) {
      if (++configurations > 1) add("configuration change");
      add(`configuration render mode ${message.renderMode}`);
      if (message.deviceScale !== 1) add("configuration scale");
      if (message.visible[0] !== 0 || message.visible[1] !== 0) add("configuration visible origin");
      if (message.background[3] < 1) add("configuration transparent");
      if (message.thickening.some((value) => value > 0)) add("configuration thickening");
    } else if (message.kind === 3) {
      if (message.fileSource === 0xFFFFFFFF) {
        add("font new file");
        fontIdentities.add(message.fileIdentity);
      } else {
        add("font earlier file");
      }
      if (message.faceIndex > 0) add("font face index");
      if (message.axes.length > 0) add("font axes");
      if (message.wholeFile) add("font whole file");
    } else if (message.kind === 17) {
      if (message.pairs.length > 0) add("variation pairs");
      if (message.opticalSizingOff) add("variation optical sizing off");
    } else if (message.kind === 14) {
      for (const operation of message.operations) {
        const [name] = operation.split(" ");
        add(`program ${name}`);
        if (operation.includes("text color")) add("program FILL text color");
        else if (name === "FILL" && !operation.includes("gradient")) add("program FILL");
        const gradient = /gradient (\d+)/.exec(operation);
        if (gradient !== null) add(`program gradient ${gradient[1]}`);
        if (operation.endsWith("reflect")) add("program gradient reflect");
        if (operation.endsWith("repeat")) add("program gradient repeat");
      }
    } else if (message.kind === 4) {
      const key = `${message.entryKind}:${message.image}`;
      if (message.entryKind === 0) add("image kind 0");
      else add(message.glyphBox[4] === 1 ? "image kind 1 whole" : "image kind 1 quarter");
      if (message.contentsOpaque === 1) add("image opaque");
      if (message.file !== undefined) add(`image file ${message.file.format}`);
      else addPixels(message);
      if (images.get(key) === "image") add("image replaced");
      if (images.get(key) === "canvas" || canvases.has(message.image) && message.entryKind === 0) add("canvas image index");
      if (message.entryKind === 0 && message.image >= 0x7F00) add("image plane");
      images.set(key, "image");
    } else if (message.kind === 5) {
      images.set(`${message.entryKind}:${message.image}`, "released");
      released.add(`${message.entryKind}:${message.image}`);
    } else if (message.kind === 6) {
      const key = `${message.pathKind}:${message.path}`;
      if (paths.has(key) && paths.get(key) !== message.text) add("path replaced");
      paths.set(key, message.text);
      add(`path kind ${message.pathKind}`);
      if (message.strokeKind === 0 && message.fillRule === 1) add("path evenodd");
      const segments = pathSegments(message.text);
      if (segments.curves > 0) add("path curves");
      if (segments.arcs > 0) add("path arcs");
      if (message.strokeKind === 1) {
        add("path stroke");
        add(`path cap ${message.cap}`);
        add(`path join ${message.join}`);
        if (message.dashCount > 0) add("path dashes");
        if (message.join === 0) {
          const stroke = { text: message.text, strokeKind: 1, strokeWidth: message.strokeWidth, cap: message.cap, miterLimit: message.miterLimit };
          if (pathBounds({ ...stroke, join: 0 }).join() !== pathBounds({ ...stroke, join: 2 }).join()) add("path miter tip");
          if (segments.shortest < message.strokeWidth / 4) add("path degenerate stroke");
        }
      }
    } else if (message.kind === 18) {
      add(message.dataKind !== 1 ? `canvas data ${message.dataKind}` : `canvas data 1 ${message.file === undefined ? "pixels" : "file"}`);
      if (message.dataKind === 0) canvasFonts.add(message.identity);
      if (message.dataKind === 3) {
        drawings.add(message.identity);
        if (message.messages.some((inner) => inner.kind === 3 && inner.fileSource === 0xFFFFFFFE)) add("drawing font canvas data");
      }
      if (message.dataKind === 2) {
        for (const source of message.sources) if (source !== 0) add(`canvas source ${source}`);
        if (message.fonts > 0) add("canvas font row");
        for (const format of message.pixelBlocks) add(`canvas pixel block ${format}`);
        if (message.bitmapFormat === 1) add("canvas float16");
        if (message.colorSpace === 1) add("canvas display-p3");
        if (message.opaque === 1) add("canvas opaque");
      }
    } else if (message.kind === 19) {
      if (drawings.has(message.list)) add("canvas drawing");
      if (canvases.has(message.image)) add("canvas replaced");
      if (images.get(`0:${message.image}`) === "image") add("canvas image index");
      canvases.set(message.image, message.list);
      images.set(`0:${message.image}`, "canvas");
    } else if (message.frame !== undefined) {
      frameFacts(message.frame, add, released);
    }
  }
  for (const identity of fontIdentities) if (canvasFonts.has(identity)) add("font identity canvas");
  return { facts, error: null, fontIdentities };
}

// The facts of the decoded records of one frame. `released` holds the
// images ("<kind>:<index>") that an Image release removed before.
function frameFacts(frame, add, released) {
  for (const command of frame.commands) {
    add(`opcode ${command.opcode}`);
    const transform = command.transform !== undefined;
    const gradient = command.gradient;
    if (gradient !== undefined) {
      add(`gradient kind ${gradient.kind & 0x3F}`);
      if (gradient.kind >> 6 === 1) add("gradient repeat");
      if (gradient.kind >> 6 === 2) add("gradient reflect");
      if ((gradient.flags & 1) !== 0) add("gradient tiled");
      const space = gradient.interpolation & 0x0F;
      add(`gradient space ${space}`);
      if (space >= 5 && space <= 8) add(`gradient hue ${(gradient.interpolation >> 4) & 3}`);
    }
    if (command.opcode === 1) {
      add(`rect paint ${command.flags & 3}`);
      if (transform) add("rect transform");
      if (gradient !== undefined) add("rect gradient");
      if ((command.flags & 0x10) !== 0) add("rect no snap");
      if ((command.flags & 0x20) !== 0) add("rect area");
      if ((command.flags & 0x40) !== 0) add("rect svg stroke");
      for (let corner = 0; corner < 4; corner++) if (command.radii[2 * corner] !== command.radii[2 * corner + 1]) add("rect elliptical");
      if ((command.flags & 2) !== 0) {
        const widths = [command.borderTop, command.borderRight, command.borderBottom, command.borderLeft];
        for (let side = 0; side < 4; side++) {
          const style = (command.borderStyles >> (4 * side)) & 0x0F;
          if (widths[side] > 0 || style >= 8) add(`border ${style}`);
        }
      }
    } else if (command.opcode === 2) {
      if (transform) add("text transform");
      if (command.shadow !== undefined) add("text shadow");
      if ((command.flags & 0x04) !== 0) add("text oblique");
      if (command.style === 1) add("text italic");
      if (command.weight % 100 !== 0) add("text weight");
      if (command.variationKey !== 0) add("text variation key");
    } else if (command.opcode === 3) {
      add(`image command ${command.kind}`);
      if (transform) add("image transform");
      if ((command.flags & 0x02) !== 0) add("image pixelated");
      if ((command.flags & 0x04) !== 0) add("image no snap");
      if ((command.flags & 0x78) !== 0) add("image abut");
      const [x, y, width, height] = command.source;
      if (x !== 0 || y !== 0 || width !== 1 || height !== 1) add("image source part");
      if (released.has(`${command.kind}:${command.image}`)) add("image after release");
    } else if (command.opcode === 9) {
      add(`svg path kind ${command.kind}`);
      if (transform) add("svg path transform");
      if (gradient !== undefined) add("svg path gradient");
      if ((command.flags & 0x04) !== 0) add("svg path glyph origin");
      if ((command.flags & 0x08) !== 0) add("svg path entry bounds");
    } else if (command.opcode === 4) {
      add((command.flags & 0x01) !== 0 ? "box shadow inset" : "box shadow outset");
      if (transform) add("box shadow transform");
      if (command.blurSigma > 0) add("box shadow blur");
    } else if (command.opcode === 5 || command.opcode === 10) {
      if (command.opcode === 5 && command.entries.length === 0) add("clip entries 0");
      if (command.entries.length > 1) add("clip entries many");
      for (const entry of command.entries) {
        if ((entry.flags & 0x08) !== 0) add("clip path mask");
        else if (entry.radii.some((radius) => radius !== 0)) add("clip radii");
        if ((entry.flags & 0x04) !== 0) {
          const [a, b, c, d] = entry.affine;
          add(b === 0 && c === 0 && a > 0 && d > 0 ? "clip affine axis" : "clip affine rotated");
        }
        if ((entry.flags & 0x10) !== 0) add("clip area");
        if ((entry.flags & 0x20) !== 0) add("clip glyph origin");
        if (entry.scrollReference !== 0) add("clip scroll");
      }
    }
    if (command.opcode === 7 || command.opcode === 10) for (const segment of command.segments) add(`filter ${segment.kind}`);
    if (command.opcode === 7) {
      if (command.alpha < 1) add("group alpha");
      if ((command.flags & 0x20) !== 0) add("group mask");
      add(`group blend ${(command.flags >> 1) & 0x0F}`);
      add(`group composite ${command.composite}`);
    }
    if (command.opcode === 13) {
      add(`mask mode ${command.mode}`);
      add(`mask composite ${command.composite}`);
    }
    if (command.opcode === 16) add(`blend layer ${command.mode}`);
    if (command.opcode === 22) add(command.group === 0xFFFFFFFF ? "scrollbar viewport" : "scrollbar scroller");
  }
  if (frame.glyphs.some((entry) => entry.glyph === 65535)) add("glyph invisible");
  if (frame.scrollEntries.length > 1) add("scroll entry");
  if (frame.scrollbarRows.length > 0) add("scrollbar rows");
  for (const stop of frame.gradientStops) {
    if (Number.isNaN(stop.position)) add("stop no position");
    if ((stop.missing & 0x0F) !== 0) add("stop missing");
    if ((stop.missing & 0x10) !== 0) add("stop hint");
    if (stop.length !== 0) add("stop length");
  }
  for (const row of frame.requests.rows) {
    add(row.kind === 0 ? "request glyph" : "request path");
    if (row.kind === 1 && row.coverage === 1) add("request coverage");
  }
}

// The facts of each clip of `clips` (a Map from the clip name to its
// bytes), with the facts that come from more than one clip.
export function coverage(clips) {
  const facts = new Map();
  const owners = new Map();
  for (const [name, bytes] of clips) {
    const result = clipFacts(bytes);
    facts.set(name, result.facts);
    for (const identity of result.fontIdentities) owners.set(identity, [...(owners.get(identity) ?? []), name]);
  }
  for (const names of owners.values()) {
    if (names.length > 1) for (const name of names) facts.get(name).add("font identity shared");
  }
  return facts;
}

// The coverage tables of docs/conformance.md, "Coverage", as Markdown: one
// table for each section, with the clips that hold each item, or "none".
export function coverageTables(facts) {
  const clips = [...facts.keys()].sort();
  const blocks = SECTIONS.map(({ title, defined, items }) => {
    const rows = items.map(([text, fact]) => {
      const holders = clips.filter((clip) => facts.get(clip).has(fact));
      return `| ${text} | ${holders.length === 0 ? "none" : holders.map((clip) => `\`${clip}\``).join(", ")} |`;
    });
    return [`### ${title}`, "", `Defined in ${defined}.`, "", "| Item | Clips |", "| --- | --- |", ...rows].join("\n");
  });
  return `${blocks.join("\n\n")}\n`;
}

// The clips of a fixtures directory: a Map from the name (the file name
// without `.glint`) to the bytes, in name order.
export async function readFixtureClips(directory) {
  const clips = [];
  for await (const entry of Deno.readDir(directory)) {
    if (entry.isFile && entry.name.endsWith(".glint")) clips.push(entry.name.slice(0, -".glint".length));
  }
  clips.sort();
  const result = new Map();
  for (const name of clips) result.set(name, await Deno.readFile(new URL(`${name}.glint`, directory)));
  return result;
}

if (import.meta.main) {
  const argument = Deno.args[0] ?? new URL("../test/fixtures/", import.meta.url).pathname;
  const directory = new URL(argument.endsWith("/") ? argument : `${argument}/`, `file://${Deno.cwd()}/`);
  console.log(coverageTables(coverage(await readFixtureClips(directory))).trimEnd());
}
