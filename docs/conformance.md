# Glint conformance

**Status:** NORMATIVE for format version 17 and clip format version 2
([the specification](specification.md), [Glint clips](clips.md)).

A client conforms when it draws the expected frames of the conformance
clips within their tolerances. The decoder of a clip shows that a client
reads the messages. The expected frames show that the client draws them.

The repository of this specification holds the conformance clips, the
expected frames, their manifest, the error fixtures, a tool that compares
the frames of a client with the expected frames, and a tool that gives the
coverage of the clips (see "Coverage"). The site publishes the clips and
the expected frames on its conformance pages.

## Expected frames

An expected frame is the raster target of one frame of one conformance
clip, as an image. The manifest (see "Manifest") lists each expected frame
with its clip, its presentation time, its size and its tolerance.

The manifest gives expected frames for each conformance clip that a reader
accepts. A clip that a reader rejects, such as a clip of another format
version, has no expected frames: a client shows its conformance for that
clip with the error that it reports (see "Error fixtures").

The expected frames of a clip are these frames:

1. The frame of each keyframe point ([Glint clips](clips.md), "Keyframe
   points").
2. For each keyframe point, the frames after it and before the next point
   (or to the end of the clip) are a chain of Deltas. Of each chain, the
   first frame, the middle frame and the last frame. The middle frame of a
   chain from frame i (the point) to frame j (the next point, or the frame
   count) is frame i + ⌊(j − i) / 2⌋, with frames numbered from 0 in clip
   order.

A still has one expected frame, its Keyframe at time 0.

## The frame that a client draws

For each expected frame, the client draws the frame of the clip whose
presentation time is the time of the manifest entry.

- The client applies the messages of the clip in record order, from the
  start of the clip or from a keyframe point at or before the time, up to
  and with the Frame record of that time. The two give the same frame.
- The client draws at the target width and target height of the
  Configuration that applies to the frame ("Configuration (2)" in
  [the resources](resources.md)), at its device scale. A player can draw a
  clip at another size, but a conformance frame has the size of the clip.
- The client fills the raster target with the background of the
  Configuration and then executes the commands of the frame, as
  [the frame streams](streams.md) define them.

A client can draw the clips one after the other with one renderer. The
resources of a clip live until the clip ends, and the renderer then holds
what it held before the clip ("Lifetimes" in [the resources](resources.md)).
The frames of a clip therefore do not depend on the clips that the client
drew before it, or on their order.

Every conformance clip of this version has render mode 0 (standard dynamic
range). A clip of render mode 1 has no expected frames in this version:
this document defines the output of a raster target in render mode 0
only.

## Error fixtures

An error fixture is a conformance clip that a reader rejects with one
error code. Each error fixture is a copy of another conformance clip with a
few bytes changed. The changed bytes keep their length, so the records and
the Index stay at their offsets. A client shows its conformance for an
error fixture with the error of this table, and draws no frame of the
fixture.

| Fixture | Copy of | Change | Error |
| --- | --- | --- | --- |
| `format-version-7` | `glint-hotspots` | The Glint format version of the Header (clip byte 14) is 7. | 24 |
| `canvas-identity-differs` | `canvas-2d` | The last pixel byte of the first Canvas data image changes, so the SHA-256 of its payload differs from its identity. | 37, value 0xFFFFFFFF |
| `canvas-list-missing` | `canvas-2d` | The first byte of the list identity of the first Canvas message changes, so the message names a command list that the client does not hold. | 37, value 2 |
| `canvas-data-kind-4` | `canvas-2d` | The first Canvas data message has data kind 4. | 36 |
| `canvas-index-outside` | `canvas-2d` | The Canvas message of image index 1 names image index 32768. | 23 |
| `glyphs-inconsistent` | `wave` | The first file range of the first Glyphs message has file offset 0, where the font file holds other nonzero bytes. | 17 |
| `image-transfer-7` | `image-kinds` | The first Image message has transfer function 7. | 22 |
| `path-bounds-differ` | `svg-paths` | The maximum x of the bounds of the first Path message is 1024 f32 steps above the bound of its path. | 13 |

## Output of the client

The client writes each frame as one PNG file.

- The file has bit depth 8 and colour type 6 (red, green, blue, alpha) or
  colour type 2 (red, green, blue: alpha is 255). It has no interlace.
- The samples are encoded sRGB, the color encoding of the raster target in
  render mode 0 ("Color encoding" in [the frame streams](streams.md)).
- Alpha is straight, as PNG requires. A client that keeps premultiplied
  color divides red, green and blue by alpha before it writes them.
- The client converts each component c, 0 to 1, to the sample
  `round(255 × c)`, limited to 0 to 255.
- The file has the size of the raster target, one pixel for each device
  pixel, the first row at the top.

The comparison reads only the samples. It ignores the colour chunks of the
file, such as `sRGB`, `gAMA`, `iCCP` and `cICP`.

The client writes the frame of clip `<clip>` (the file name of the clip
without `.glint`) at time `<time>` (decimal microseconds) to
`<clip>/<time>.png` in a directory of its own. This is the `file` of the
manifest entry.

## Comparison

The comparison takes the expected frame and the frame of the client, both
with straight alpha, and compares each pixel.

1. The two frames have the same width and the same height. Another size
   fails the frame.
2. The difference of a pixel is the largest of four values, in units of
   1/255:
   - for red, green and blue, `|e × ea − a × aa| / 255`, where `e` and `a`
     are the expected and the client's samples, and `ea` and `aa` are the
     expected and the client's alpha samples;
   - for alpha, `|ea − aa|`.
3. A frame matches its expected frame when both conditions are true:
   - at most `pixels` pixels have a difference above `channel`;
   - no pixel has a difference above `maximum`.

The comparison premultiplies the colour of each pixel, so the colour of a
pixel with alpha 0 has no effect.

A frame that does not match fails. A report of a failure gives the clip,
the time, the count of pixels above `channel`, the largest difference, and
the failed pixels with their positions and their expected and client
samples. When more than `pixels` pixels are above `channel`, each of them
fails. Otherwise only the pixels above `maximum` fail.

## Tolerances

Each manifest entry has its tolerance. In this version every entry has
the same values:

| Field | Value | Meaning |
| --- | --- | --- |
| `channel` | 2 | The largest difference of a pixel that always matches. |
| `pixels` | 500 | The largest count of pixels with a difference above `channel`. |
| `maximum` | 64 | The largest difference of any pixel. |

`channel` covers the rounding of the conversion to 8 bits and small
differences of arithmetic. `pixels` and `maximum` cover the antialiased
edges of curves, glyphs and shadows. There a renderer that samples the
coverage differently gives a different value for a few pixels.

### Basis of the tolerances

The values come from measured differences between real renderers. One
client drew the expected frames, and drew them again on other GPU
implementations of one computer (an Apple M4). The WebGPU rows are of the
61 expected frames of the 13 conformance clips that a reader accepts. The
WebGL 2 rows are of the first measurement, of the 34 expected frames of the
four conformance clips of that time.

| Renderer, against the expected frames | Frames | Largest difference | Pixels above 0 | Pixels above 1 | Pixels above 2 | Pixels above 8 | Pixels above 32 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| WebGPU in Deno 2.7.14 | 61 | 0 | 0 | 0 | 0 | 0 | 0 |
| WebGPU in Chrome 158 | 61 | 1 | 1 | 0 | 0 | 0 | 0 |
| WebGPU in Firefox 161 | 61 | 0 | 0 | 0 | 0 | 0 | 0 |
| WebGL 2 in Chrome 156, on the GPU | 34 | 1 | 24 282 | 0 | 0 | 0 | 0 |
| WebGL 2 in Chrome 156, on a CPU rasterizer (SwiftShader) | 34 | 38 | 24 751 | 221 | 97 | 12 | 2 |

Each count is the largest count of one frame. The three WebGPU
implementations give the same samples for every frame but one pixel of a
color glyph frame. The CPU rasterizer gives the largest differences: at
most 97 pixels of one frame (about 0.01 %) are above 2, and the largest
difference, 38, is on the edge of an antialiased arc. The tolerances are
about five times the measured counts and about 1.7 times the largest
measured difference.

All the measurements come from one computer and one client. A measurement
on other GPUs, and of a client that has another renderer, is open.

New measurements, for example of another client or of other GPUs, can
change the values. A change of a value is a change of this document and of
the manifest.

## Manifest

The manifest is the JSON file `test/fixtures/expected/manifest.json` of
the repository of this specification. The site publishes it at
`/conformance/expected/manifest.json`, and each expected frame at
`/conformance/expected/<clip>/<time>.png`.

The manifest is an object with one member, `frames`: an array with one
entry for each expected frame, in the order of the clip name and then the
time. An entry has these members:

| Member | Type | Value |
| --- | --- | --- |
| `clip` | string | The file name of the clip without `.glint` |
| `time` | number | The presentation time of the frame, in microseconds |
| `file` | string | `<clip>/<time>.png`: the path of the expected frame, beside the manifest, and of the client's frame in its own directory |
| `width` | number | The width of the frame in device pixels: the target width of the Configuration |
| `height` | number | The height of the frame in device pixels: the target height of the Configuration |
| `tolerance` | object | `channel`, `pixels` and `maximum` of "Tolerances" |

An expected frame is a PNG file of the form that "Output of the client"
gives. When a conformance clip changes, its expected frames are drawn
again.

## Coverage

The coverage tables give each record, field value, error code and
behaviour of the specification that a clip can hold, with the conformance
clips that hold it. A clip holds an item when one of its messages, or one
record of one of its frames, has it. An error fixture holds only its error
code. "none" marks a gap: no conformance clip holds the item.

A tool of the repository of this specification reads each conformance
clip and writes these tables, and a test checks that this document holds
them. A change of a clip is therefore also a change of these tables.

<!-- coverage -->
### Clips

Defined in [Glint clips](clips.md).

| Item | Clips |
| --- | --- |
| A still: one Keyframe at time 0 | `colr-glyphs`, `demo-first-frame`, `glyph-kinds`, `image-files`, `paint-kinds` |
| Delta frames | `canvas-2d`, `configuration`, `content-kinds`, `dashboard-motion`, `glint-hotspots`, `image-kinds`, `scrolling`, `svg-paths`, `wave` |
| More than one keyframe point | `canvas-2d`, `configuration`, `content-kinds`, `dashboard-motion`, `glint-hotspots`, `wave` |
| A keyframe point whose list leaves out a replaced Resource record | `canvas-2d`, `configuration`, `content-kinds` |
| A Configuration at a later keyframe point | `configuration` |
| Segment records | `glint-hotspots` |
| Hotspots records | `glint-hotspots` |
| A Hotspots record without a hotspot | `glint-hotspots` |
| Codec none | `canvas-2d`, `colr-glyphs`, `configuration`, `content-kinds`, `dashboard-motion`, `demo-first-frame`, `glint-hotspots`, `glyph-kinds`, `image-files`, `image-kinds`, `paint-kinds`, `scrolling`, `svg-paths`, `wave` |
| Codec zstd | none |
| Codec deflate-raw | none |

### Configuration

Defined in "Configuration (2)" in [the resources](resources.md).

| Item | Clips |
| --- | --- |
| Render mode 0 (standard dynamic range) | `canvas-2d`, `colr-glyphs`, `configuration`, `content-kinds`, `dashboard-motion`, `demo-first-frame`, `glint-hotspots`, `glyph-kinds`, `image-files`, `image-kinds`, `paint-kinds`, `scrolling`, `svg-paths`, `wave` |
| Render mode 1 (high dynamic range) | none |
| A device scale other than 1 | `configuration`, `content-kinds`, `dashboard-motion`, `glint-hotspots`, `image-kinds`, `scrolling`, `svg-paths`, `wave` |
| A visible rectangle that does not start at (0, 0) | `configuration` |
| A background that is not opaque | `configuration`, `dashboard-motion` |
| Text thickening above 0 | `configuration` |

### Fonts and glyphs

Defined in "Font (3)", "Glyphs (13)" and "Variation (17)" in [the resources](resources.md).

| Item | Clips |
| --- | --- |
| A Font message of a new file (file source 0xFFFFFFFF) | `colr-glyphs`, `configuration`, `content-kinds`, `dashboard-motion`, `demo-first-frame`, `glyph-kinds`, `paint-kinds`, `scrolling`, `wave` |
| A Font message on the file of an earlier font | `demo-first-frame` |
| A Font message of a face index above 0 | none |
| A Font message with axis records | `glyph-kinds` |
| A Font message that carries the whole file | none |
| A Glyphs message | `colr-glyphs`, `configuration`, `content-kinds`, `dashboard-motion`, `demo-first-frame`, `glyph-kinds`, `paint-kinds`, `scrolling`, `wave` |
| A font file identity that a Canvas data font file of the clip also has | `content-kinds` |
| A font file identity that another conformance clip also has | `colr-glyphs`, `configuration`, `content-kinds`, `dashboard-motion`, `glyph-kinds`, `paint-kinds`, `scrolling`, `wave` |
| A Variation message with pairs | `content-kinds` |
| A Variation message with optical sizing off | `content-kinds` |

### Color glyphs

Defined in "Color glyph (14)" in [the resources](resources.md).

| Item | Clips |
| --- | --- |
| A Color glyph message | `content-kinds`, `glyph-kinds` |
| A FILL with a color | `content-kinds`, `glyph-kinds` |
| A FILL of the text color | none |
| A FILL with a gradient of kind COLR linear | `content-kinds`, `glyph-kinds` |
| A FILL with a gradient of kind COLR radial | none |
| A FILL with a gradient of kind COLR concentric radial | `content-kinds`, `glyph-kinds` |
| A FILL with a gradient of kind COLR sweep | none |
| A FILL gradient with extend mode repeat | none |
| A FILL gradient with extend mode reflect | none |
| PUSH_GROUP and POP_GROUP | `glyph-kinds` |
| PUSH_CLIP and POP_CLIP | none |
| PUSH_MASK and POP_MASK | none |
| NOP | `content-kinds`, `glyph-kinds` |

### Images

Defined in "Image (4)" and "Image release (5)" in [the resources](resources.md).

| Item | Clips |
| --- | --- |
| An Image message of entry kind 0 (decoded image) | `canvas-2d`, `content-kinds`, `image-files`, `image-kinds` |
| An Image message of entry kind 1 with whole pixel 0 (`CBDT`) | `content-kinds`, `glyph-kinds` |
| An Image message of entry kind 1 with whole pixel 1 (`sbix`) | `glyph-kinds` |
| An Image message with contents opaque 1 | none |
| Channel layout gray | `image-kinds` |
| Channel layout gray-alpha | `image-kinds` |
| Channel layout rgb | `content-kinds`, `image-kinds` |
| Channel layout rgba | `canvas-2d`, `content-kinds`, `glyph-kinds`, `image-kinds` |
| Sample type uint8 | `canvas-2d`, `content-kinds`, `glyph-kinds`, `image-kinds` |
| Sample type uint16 | `image-kinds` |
| Sample type float16 | none |
| Sample type float32 | none |
| An image file (sample type 4): jpeg | `image-files` |
| An image file (sample type 4): png | `image-files` |
| An image file (sample type 4): webp | `image-files` |
| Alpha mode opaque | `content-kinds`, `image-kinds` |
| Alpha mode straight | `canvas-2d`, `content-kinds`, `glyph-kinds`, `image-kinds` |
| Alpha mode premultiplied | none |
| Transfer function srgb | `canvas-2d`, `content-kinds`, `glyph-kinds`, `image-kinds` |
| Transfer function linear | `image-kinds` |
| Transfer function gamma | `image-kinds` |
| Transfer function pq | `image-kinds` |
| Transfer function hlg | `image-kinds` |
| Transfer function rec2020 | none |
| Transfer function prophoto-rgb | none |
| Primaries srgb | `canvas-2d`, `content-kinds`, `glyph-kinds`, `image-kinds` |
| Primaries display-p3 | `image-kinds` |
| Primaries rec2020 | `image-kinds` |
| Primaries a98-rgb | none |
| Primaries prophoto-rgb | none |
| Primaries xyz-d50 | none |
| Primaries xyz-d65 | none |
| Canvas tone mapping 1 | none |
| An Image message at an index that holds an image | none |
| An Image release message | `content-kinds`, `image-kinds` |
| An image index that a frame draws again after its Image release | `image-kinds` |
| A color picker plane (decoded image `0x7F00 + n`) | none |

### Paths

Defined in "Path (6)" in [the resources](resources.md).

| Item | Clips |
| --- | --- |
| A Path message of path kind 0 (SVG path) | `content-kinds`, `svg-paths` |
| A Path message of path kind 1 (color glyph layer) | `colr-glyphs`, `glyph-kinds` |
| A Path message of path kind 2 (text stroke) | `content-kinds`, `glyph-kinds` |
| A fill with fill rule evenodd | `svg-paths` |
| A stroke | `content-kinds`, `glyph-kinds`, `svg-paths` |
| A stroke with cap butt | `content-kinds`, `glyph-kinds`, `svg-paths` |
| A stroke with cap round | `svg-paths` |
| A stroke with cap square | `svg-paths` |
| A stroke with join miter | `content-kinds`, `glyph-kinds`, `svg-paths` |
| A stroke with join round | `svg-paths` |
| A stroke with join bevel | `svg-paths` |
| A stroke with dashes | `svg-paths` |
| Path text with curves | `colr-glyphs`, `content-kinds`, `glyph-kinds`, `svg-paths` |
| Path text with arcs | `svg-paths` |
| A stroke whose bounds hold the tip of a miter join | `content-kinds`, `glyph-kinds`, `svg-paths` |
| A stroke with miter joins and a segment shorter than a quarter of its width | `content-kinds`, `glyph-kinds`, `svg-paths` |
| A Path message that replaces the definition of its index | none |

### 2D canvases

Defined in "Canvas data (18)" and "Canvas (19)" in [the resources](resources.md).

| Item | Clips |
| --- | --- |
| Canvas data of data kind 0 (font file) | `content-kinds` |
| Canvas data of data kind 1 (image) with pixels | `canvas-2d`, `content-kinds` |
| Canvas data of data kind 1 (image) with an image file | `image-files` |
| Canvas data of data kind 2 (command list) | `canvas-2d`, `content-kinds`, `image-files` |
| Canvas data of data kind 3 (document drawing) | `content-kinds` |
| A document drawing whose Font names a font file of Canvas data | `content-kinds` |
| A Canvas message of a document drawing | `content-kinds` |
| A command list with an image source | `canvas-2d`, `content-kinds`, `image-files` |
| A command list with a command list source | `canvas-2d`, `content-kinds` |
| A command list with a font row | `content-kinds` |
| A command list with a pixel block of 8-bit samples | `canvas-2d`, `content-kinds` |
| A command list with a pixel block of float16 samples | `canvas-2d` |
| A command list of bitmap format 1 (float16) | `canvas-2d` |
| A command list of color space display-p3 | `canvas-2d` |
| A command list of an opaque canvas | `canvas-2d` |
| A Canvas message | `canvas-2d`, `content-kinds`, `image-files` |
| A Canvas message that replaces the canvas at its index | `canvas-2d`, `content-kinds` |
| An Image message and a Canvas message at one image index | none |

### Commands

Defined in "Stream 0: commands" in [the frame streams](streams.md).

| Item | Clips |
| --- | --- |
| Rect (1) | `canvas-2d`, `colr-glyphs`, `configuration`, `content-kinds`, `dashboard-motion`, `demo-first-frame`, `glint-hotspots`, `glyph-kinds`, `image-files`, `image-kinds`, `paint-kinds`, `scrolling`, `svg-paths`, `wave` |
| Text (2) | `colr-glyphs`, `configuration`, `content-kinds`, `dashboard-motion`, `demo-first-frame`, `glyph-kinds`, `paint-kinds`, `scrolling`, `wave` |
| Image (3) | `canvas-2d`, `content-kinds`, `glyph-kinds`, `image-files`, `image-kinds` |
| Box shadow (4) | `content-kinds`, `dashboard-motion`, `demo-first-frame`, `paint-kinds` |
| Push clip (5) | `canvas-2d`, `colr-glyphs`, `configuration`, `content-kinds`, `dashboard-motion`, `demo-first-frame`, `glint-hotspots`, `glyph-kinds`, `image-files`, `image-kinds`, `paint-kinds`, `scrolling`, `svg-paths` |
| Pop clip (6) | `canvas-2d`, `colr-glyphs`, `configuration`, `content-kinds`, `dashboard-motion`, `demo-first-frame`, `glint-hotspots`, `glyph-kinds`, `image-files`, `image-kinds`, `paint-kinds`, `scrolling`, `svg-paths` |
| Push group (7) | `colr-glyphs`, `content-kinds`, `dashboard-motion`, `demo-first-frame`, `glyph-kinds`, `paint-kinds`, `svg-paths` |
| Pop group (8) | `colr-glyphs`, `content-kinds`, `dashboard-motion`, `demo-first-frame`, `glyph-kinds`, `paint-kinds`, `svg-paths` |
| SVG path (9) | `colr-glyphs`, `content-kinds`, `glyph-kinds`, `svg-paths` |
| Push backdrop filter (10) | `paint-kinds` |
| Pop backdrop filter (11) | `paint-kinds` |
| Push mask (12) | `content-kinds`, `paint-kinds` |
| Push mask layer (13) | `content-kinds`, `paint-kinds` |
| Pop mask layer (14) | `content-kinds`, `paint-kinds` |
| Push background (15) | `paint-kinds` |
| Push blend layer (16) | `paint-kinds` |
| Pop blend layer (17) | `paint-kinds` |
| Pop background (18) | `paint-kinds` |
| Set scroll (20) | `scrolling` |
| Scrollbar (22) | `canvas-2d`, `colr-glyphs`, `configuration`, `content-kinds`, `dashboard-motion`, `demo-first-frame`, `glint-hotspots`, `glyph-kinds`, `image-files`, `image-kinds`, `paint-kinds`, `scrolling`, `svg-paths` |
| Color glyph (23) | `content-kinds`, `glyph-kinds` |

### Rect and box shadow

Defined in "Rect (1)" and "Box shadow (4)" in [the frame streams](streams.md).

| Item | Clips |
| --- | --- |
| A rect that paints its fill (`flags & 3` = 1) | `canvas-2d`, `colr-glyphs`, `configuration`, `content-kinds`, `dashboard-motion`, `demo-first-frame`, `glint-hotspots`, `glyph-kinds`, `image-files`, `image-kinds`, `paint-kinds`, `scrolling`, `svg-paths`, `wave` |
| A rect that paints its border (`flags & 3` = 2) | `content-kinds`, `dashboard-motion`, `demo-first-frame`, `paint-kinds`, `scrolling` |
| A rect that paints its fill and its border (`flags & 3` = 3) | `dashboard-motion`, `glint-hotspots`, `paint-kinds`, `svg-paths` |
| A rect with TRANSFORM | `content-kinds`, `dashboard-motion`, `demo-first-frame`, `glint-hotspots`, `paint-kinds`, `svg-paths` |
| A rect with GRADIENT | `content-kinds`, `demo-first-frame`, `paint-kinds`, `scrolling`, `svg-paths` |
| A rect with NO_PIXEL_SNAP | `content-kinds`, `dashboard-motion`, `svg-paths` |
| A rect with AREA_COVERAGE | `content-kinds`, `svg-paths` |
| A rect with SVG_STROKE | `svg-paths` |
| A rect with elliptical radii | `paint-kinds` |
| A border side of style solid | `content-kinds`, `dashboard-motion`, `demo-first-frame`, `glint-hotspots`, `paint-kinds`, `scrolling`, `svg-paths` |
| A border side of style double | `paint-kinds` |
| A border side of style dashed | `content-kinds`, `paint-kinds` |
| A border side of style dotted | `paint-kinds` |
| A border side of style inset | `paint-kinds` |
| A border side of style outset | `paint-kinds` |
| A border side of style groove | `paint-kinds` |
| A border side of style ridge | `paint-kinds` |
| A border side of style none | `content-kinds`, `dashboard-motion`, `paint-kinds`, `scrolling` |
| A border side of style hidden | `paint-kinds` |
| An outset box shadow | `content-kinds`, `dashboard-motion`, `demo-first-frame`, `paint-kinds` |
| An INSET box shadow | `content-kinds`, `paint-kinds` |
| A box shadow with TRANSFORM | `paint-kinds` |
| A box shadow with a blur | `content-kinds`, `dashboard-motion`, `demo-first-frame`, `paint-kinds` |

### Gradients

Defined in "Gradient extension" and "Stream 3: gradient stops" in [the frame streams](streams.md).

| Item | Clips |
| --- | --- |
| Gradient kind 1 (linear) | `content-kinds`, `demo-first-frame`, `paint-kinds`, `scrolling`, `svg-paths` |
| Gradient kind 2 (radial) | `content-kinds`, `paint-kinds`, `svg-paths` |
| Gradient kind 3 (conic) | `content-kinds`, `paint-kinds` |
| Gradient kind 4 (COLR linear) | `colr-glyphs`, `glyph-kinds` |
| Gradient kind 5 (COLR radial) | `colr-glyphs` |
| Gradient kind 6 (COLR concentric radial) | `colr-glyphs` |
| Gradient kind 7 (COLR sweep) | `colr-glyphs` |
| Extend mode repeat | `colr-glyphs`, `paint-kinds`, `scrolling` |
| Extend mode reflect | `colr-glyphs` |
| TILED | `paint-kinds`, `scrolling` |
| Interpolation space 0 (srgb) | `colr-glyphs`, `content-kinds`, `demo-first-frame`, `glyph-kinds`, `paint-kinds`, `scrolling`, `svg-paths` |
| Interpolation space 1 (srgb-linear) | `paint-kinds` |
| Interpolation space 2 (lab) | `paint-kinds` |
| Interpolation space 3 (oklab) | `paint-kinds` |
| Interpolation space 4 (xyz-d65) | `paint-kinds` |
| Interpolation space 5 (hsl) | `paint-kinds` |
| Interpolation space 6 (hwb) | `paint-kinds` |
| Interpolation space 7 (lch) | `paint-kinds` |
| Interpolation space 8 (oklch) | `paint-kinds` |
| Interpolation space 9 (display-p3) | `paint-kinds` |
| Interpolation space 10 (display-p3-linear) | `paint-kinds` |
| Interpolation space 11 (a98-rgb) | `paint-kinds` |
| Interpolation space 12 (prophoto-rgb) | `paint-kinds` |
| Interpolation space 13 (rec2020) | `paint-kinds` |
| Interpolation space 14 (xyz-d50) | `paint-kinds` |
| Hue method shorter | `paint-kinds` |
| Hue method longer | `paint-kinds` |
| Hue method increasing | `paint-kinds` |
| Hue method decreasing | `paint-kinds` |
| A stop without a position | `content-kinds`, `demo-first-frame`, `paint-kinds`, `scrolling`, `svg-paths` |
| A stop with a missing component | `paint-kinds` |
| A color hint | `paint-kinds` |
| A stop with a length | `paint-kinds`, `scrolling` |

### Text, images and paths in frames

Defined in "Text (2)", "Image (3)", "Color glyph (23)" and "SVG path (9)" in [the frame streams](streams.md).

| Item | Clips |
| --- | --- |
| A text command with TRANSFORM | `colr-glyphs`, `glyph-kinds`, `paint-kinds` |
| A text command with SHADOW | `paint-kinds` |
| A text command with SYNTHETIC_OBLIQUE | `content-kinds`, `glyph-kinds` |
| A text command of style italic | `content-kinds`, `glyph-kinds` |
| A text command with a weight that is not a multiple of 100 | `content-kinds`, `glyph-kinds` |
| A text command with a variation key | `content-kinds` |
| A glyph entry of glyph 65535 | `colr-glyphs`, `content-kinds`, `dashboard-motion`, `glyph-kinds` |
| An image command of kind 0 | `canvas-2d`, `content-kinds`, `image-files`, `image-kinds` |
| An image command of kind 1 | `content-kinds`, `glyph-kinds` |
| An image command with TRANSFORM | `image-kinds` |
| An image command with PIXELATED | `content-kinds`, `image-kinds` |
| An image command with NO_PIXEL_SNAP | none |
| An image command with an ABUT flag | none |
| An image command whose source is a part of the image | `content-kinds`, `image-kinds` |
| An SVG path command of path kind 0 (SVG path) | `content-kinds`, `svg-paths` |
| An SVG path command of path kind 1 (color glyph layer) | `colr-glyphs`, `glyph-kinds` |
| An SVG path command of path kind 2 (text stroke) | `content-kinds`, `glyph-kinds` |
| An SVG path command with TRANSFORM | `colr-glyphs`, `content-kinds`, `glyph-kinds`, `svg-paths` |
| An SVG path command with GRADIENT | `colr-glyphs`, `glyph-kinds`, `svg-paths` |
| An SVG path command with GLYPH_ORIGIN | `glyph-kinds` |
| An SVG path command with ENTRY_BOUNDS | `content-kinds`, `glyph-kinds`, `svg-paths` |

### Clips, groups, masks and backgrounds

Defined in "Clip entry" to "Background commands" in [the frame streams](streams.md).

| Item | Clips |
| --- | --- |
| A push clip without entries | `canvas-2d`, `colr-glyphs`, `configuration`, `content-kinds`, `dashboard-motion`, `demo-first-frame`, `glint-hotspots`, `glyph-kinds`, `image-files`, `image-kinds`, `paint-kinds`, `scrolling`, `svg-paths` |
| A push clip with more than one entry | `colr-glyphs`, `content-kinds`, `demo-first-frame`, `scrolling`, `svg-paths` |
| A clip entry with radii | `content-kinds`, `dashboard-motion`, `demo-first-frame`, `paint-kinds`, `scrolling` |
| A clip entry with AFFINE that folds into a rectangle | none |
| A clip entry with AFFINE that does not fold into a rectangle | `colr-glyphs` |
| A clip entry with PATH_MASK | `colr-glyphs`, `content-kinds`, `svg-paths` |
| A clip entry with AREA | `colr-glyphs` |
| A clip entry with GLYPH_ORIGIN | none |
| A clip entry with a scroll reference | `scrolling` |
| Filter segment kind 1 (matrix) | `paint-kinds` |
| Filter segment kind 2 (blur) | `content-kinds`, `paint-kinds` |
| Filter segment kind 3 (drop shadow) | `content-kinds`, `paint-kinds` |
| Filter segment kind 4 (flood) | none |
| Filter segment kind 5 (slot matrix) | none |
| Filter segment kind 6 (slot blur) | none |
| Filter segment kind 7 (offset) | none |
| Filter segment kind 8 (composite) | none |
| Filter segment kind 9 (blend) | none |
| Filter segment kind 10 (morphology) | none |
| Filter segment kind 11 (color space) | none |
| Filter segment kind 12 (clip) | none |
| Filter segment kind 13 (source) | none |
| A push group with an alpha below 1 | `content-kinds`, `dashboard-motion`, `demo-first-frame` |
| A push group with MASK | `content-kinds`, `paint-kinds` |
| Push group blend mode 0 (normal) | `colr-glyphs`, `content-kinds`, `dashboard-motion`, `demo-first-frame`, `glyph-kinds`, `paint-kinds`, `svg-paths` |
| Push group blend mode 1 (multiply) | `colr-glyphs`, `content-kinds`, `paint-kinds` |
| Push group blend mode 2 (screen) | `colr-glyphs`, `paint-kinds` |
| Push group blend mode 3 (overlay) | `colr-glyphs`, `paint-kinds` |
| Push group blend mode 4 (darken) | `colr-glyphs`, `paint-kinds` |
| Push group blend mode 5 (lighten) | `colr-glyphs`, `paint-kinds` |
| Push group blend mode 6 (color-dodge) | `colr-glyphs`, `paint-kinds` |
| Push group blend mode 7 (color-burn) | `colr-glyphs`, `paint-kinds` |
| Push group blend mode 8 (hard-light) | `colr-glyphs`, `paint-kinds` |
| Push group blend mode 9 (soft-light) | `colr-glyphs`, `paint-kinds` |
| Push group blend mode 10 (difference) | `colr-glyphs`, `paint-kinds` |
| Push group blend mode 11 (exclusion) | `colr-glyphs`, `paint-kinds` |
| Push group blend mode 12 (hue) | `colr-glyphs`, `paint-kinds` |
| Push group blend mode 13 (saturation) | `colr-glyphs`, `paint-kinds` |
| Push group blend mode 14 (color) | `colr-glyphs`, `paint-kinds` |
| Push group blend mode 15 (luminosity) | `colr-glyphs`, `paint-kinds` |
| Push group composite 0 (source-over) | `colr-glyphs`, `content-kinds`, `dashboard-motion`, `demo-first-frame`, `glyph-kinds`, `paint-kinds`, `svg-paths` |
| Push group composite 1 (clear) | `colr-glyphs` |
| Push group composite 2 (source) | `colr-glyphs` |
| Push group composite 3 (destination) | `colr-glyphs` |
| Push group composite 4 (destination-over) | `colr-glyphs` |
| Push group composite 5 (source-in) | `colr-glyphs` |
| Push group composite 6 (destination-in) | `colr-glyphs` |
| Push group composite 7 (source-out) | `colr-glyphs` |
| Push group composite 8 (destination-out) | `colr-glyphs` |
| Push group composite 9 (source-atop) | `colr-glyphs` |
| Push group composite 10 (destination-atop) | `colr-glyphs` |
| Push group composite 11 (xor) | `colr-glyphs` |
| Push group composite 12 (plus) | `colr-glyphs`, `paint-kinds` |
| Push group composite 13 (plus-darker) | `paint-kinds` |
| Mask layer mode 0 (match-source) | `content-kinds`, `paint-kinds` |
| Mask layer mode 1 (alpha) | `paint-kinds` |
| Mask layer mode 2 (luminance) | `paint-kinds` |
| Mask layer composite 0 (add) | `content-kinds`, `paint-kinds` |
| Mask layer composite 1 (subtract) | `paint-kinds` |
| Mask layer composite 2 (intersect) | `paint-kinds` |
| Mask layer composite 3 (exclude) | `paint-kinds` |
| Blend layer mode 1 (multiply) | `paint-kinds` |
| Blend layer mode 2 (screen) | `paint-kinds` |
| Blend layer mode 3 (overlay) | `paint-kinds` |
| Blend layer mode 4 (darken) | `paint-kinds` |
| Blend layer mode 5 (lighten) | `paint-kinds` |
| Blend layer mode 6 (color-dodge) | `paint-kinds` |
| Blend layer mode 7 (color-burn) | `paint-kinds` |
| Blend layer mode 8 (hard-light) | `paint-kinds` |
| Blend layer mode 9 (soft-light) | `paint-kinds` |
| Blend layer mode 10 (difference) | `paint-kinds` |
| Blend layer mode 11 (exclusion) | `paint-kinds` |
| Blend layer mode 12 (hue) | `paint-kinds` |
| Blend layer mode 13 (saturation) | `paint-kinds` |
| Blend layer mode 14 (color) | `paint-kinds` |
| Blend layer mode 15 (luminosity) | `paint-kinds` |

### Scrolling and resource requests

Defined in "Set scroll (20)", "Scrollbar (22)" and streams 2, 4 and 5 in [the frame streams](streams.md).

| Item | Clips |
| --- | --- |
| A scroll entry other than entry 0 | `scrolling` |
| A scrollbar command of the viewport group | `canvas-2d`, `colr-glyphs`, `configuration`, `content-kinds`, `dashboard-motion`, `demo-first-frame`, `glint-hotspots`, `glyph-kinds`, `image-files`, `image-kinds`, `paint-kinds`, `scrolling`, `svg-paths` |
| A scrollbar command of a scroller group | `canvas-2d`, `colr-glyphs`, `configuration`, `content-kinds`, `dashboard-motion`, `demo-first-frame`, `glint-hotspots`, `glyph-kinds`, `image-files`, `image-kinds`, `paint-kinds`, `scrolling`, `svg-paths` |
| Scrollbar rows | `scrolling` |
| A glyph row of stream 5 | `colr-glyphs`, `configuration`, `content-kinds`, `dashboard-motion`, `demo-first-frame`, `glyph-kinds`, `paint-kinds`, `scrolling`, `wave` |
| A path row of stream 5 | `colr-glyphs`, `content-kinds`, `glyph-kinds`, `svg-paths` |
| A path row with coverage 1 | none |

### Errors

Defined in "Errors" in [the specification](specification.md) and in [the clips](clips.md).

| Item | Clips |
| --- | --- |
| Error 3: a body shorter than its fixed fields | none |
| Error 4: an unknown delta operation | none |
| Error 5: a `COPY` outside the base stream | none |
| Error 6: a stream out of order in a Delta | none |
| Error 7: a Delta base that the client does not keep | none |
| Error 8: a font number without a Font message, or a Font message that the client cannot register | none |
| Error 13: a path without a definition, or Path bounds more than one f32 step from the client's own | `path-bounds-differ` |
| Error 14: a glyph stream of more than 161,319 entries | none |
| Error 17: a font file range outside the file, or a range whose bytes differ from the bytes that the file holds | `glyphs-inconsistent` |
| Error 18: a command stream that breaks a rule of the frame streams | none |
| Error 19: a Variation message whose key or optical sizing byte breaks its rule | none |
| Error 20: a color glyph slot outside the capacity, or a program that breaks a rule | none |
| Error 21: a stream that breaks its record rules before the plan | none |
| Error 22: an Image enumeration value outside its table | `image-transfer-7` |
| Error 23: an Image, Image release, Path or Canvas kind or index outside its space | `canvas-index-outside` |
| Error 36: a Canvas data kind or payload layout that format 17 does not have | `canvas-data-kind-4` |
| Error 37: a Canvas data payload whose SHA-256 differs from its identity, or a name of data that the client does not hold | `canvas-identity-differs`, `canvas-list-missing` |
| Error 24: not a clip of version 2 with messages of format 17 | `format-version-7` |
| Error 25: an unknown record kind | none |
| Error 26: a record out of the order of a clip | none |
| Error 27: a presentation time out of order | none |
| Error 28: a sequence, base or command revision out of order | none |
| Error 29: a record that ends after the clip | none |
| Error 30: a resource count that differs from the Resource records | none |
| Error 31: an Index that differs from the records | none |
| Error 32: a seek in a clip without an Index | none |
| Error 33: a segment name that breaks its rule | none |
| Error 34: a Hotspots record that breaks its rule | none |
| Error 35: a hotspot whose target is not a segment | none |

### Raster plan failures

Defined in "Raster plan failures" in [the frame streams](streams.md).

| Item | Clips |
| --- | --- |
| Failure 1 (COMMAND) | none |
| Failure 2 (CLIP_ENTRIES) | none |
| Failure 3 (ORDER) | none |
| Failure 4 (GLYPH_SPAN) | none |
| Failure 5 (SCROLL_REFERENCE) | none |
| Failure 6 (STOP_SPAN) | none |
| Failure 7 (STOP_HINT) | none |
| Failure 8 (FONT) | none |
| Failure 9 (VARIATION_KEY) | none |
| Failure 10 (UNITS_PER_EM) | none |
| Failure 11 (GLYPH_ROW) | none |
| Failure 12 (PATH_ROW) | none |
| Failure 13 (CLIP_AFFINE) | none |
| Failure 14 (IMAGE_INDEX) | none |
| Failure 15 (FILTER_KIND) | none |
| Failure 16 (MASK_LAYER) | none |
| Failure 17 (INTERPOLATION) | none |
| Failure 20 (COMPOSITE) | none |
| Failure 22 (FILTER_SLOT) | none |
<!-- /coverage -->

### Parts outside the conformance clips

A clip holds the resource messages and the frames of one connection
([Glint clips](clips.md), "Resources"). These parts of the specification
are not in a clip, so the conformance clips do not hold them:

| Part | Why a clip does not hold it |
| --- | --- |
| The Hello, Acknowledge, Input, Size, Document state, Take control, Session state, Refused, Request control, Control request and Control answer messages | A clip holds no client message, no Session state, no Refused, no Control request and no Document state. The Header takes the place of the Hello. |
| "Codecs", "Pacing", "Shared sessions", "Transports" and "Encoder" in [the specification](specification.md) | They are rules of a connection. |
| Errors 1 and 2 | In a clip, a record holds each message, and the record gives error 26 or 29 first. |
| Errors 9, 10, 11, 12, 15 and 16 | Error 9 is a limit of a client. Errors 10, 11, 12 and 15 are errors of a connection; a clip gives error 24 for another version. Error 16 is an error of a server. |
| Raster plan failures 18, 19 and 21 | They come from the limits of a client, not from a rule of a frame. |
| "Playing", "Segment ends", "A press" and "Hotspots of a recorded document" in [the clips](clips.md) | They are rules of a player and of a writer. The comparison reads frames. |
| The output of render mode 1 | This document defines no output for it (see "The frame that a client draws"). |

### Gaps

The gaps of the coverage tables have these causes:

- The writer of the conformance clips records documents, and it does not
  write some values from a document: codecs zstd and deflate-raw, a Font
  message of a face index above 0 or with the whole file, a Path message
  that replaces a definition, an Image message that replaces an image, an
  Image and a Canvas at one image index, a color picker plane, the image
  encodings without a table row, image commands with NO_PIXEL_SNAP or an
  ABUT flag, the clip entries with GLYPH_ORIGIN or a folded AFFINE, and a
  path row with coverage 1. A clip of these values needs a writer that
  writes them directly.
- The program operations of the gaps come from color glyphs that the color
  glyph cache draws. The clips draw the glyphs of the COLRv1 test font only
  as layer commands, so they hold their gradients, groups, clips and masks
  in stream 0 but not in a program.
- Render mode 1 has no expected frames, so no clip uses it.
- The error fixtures cover the error cases that format versions 9 and 10
  added, and errors 13, 22 and 24. The other error codes have no fixture
  yet. A raster plan failure needs a client that plans the frame, and the
  reader of the conformance material does not plan frames.
