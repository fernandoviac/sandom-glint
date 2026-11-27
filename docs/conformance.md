# Glint conformance

**Status:** NORMATIVE for format version 8 and clip format version 1
([the specification](specification.md), [Glint clips](clips.md)).

A client conforms when it draws the expected frames of the conformance
clips within their tolerances. The decoder of a clip shows that a client
reads the messages. The expected frames show that the client draws them.

The repository of this specification holds the conformance clips, the
expected frames, their manifest and a tool that compares the frames of a
client with them. The site publishes the clips and the expected frames on
its conformance pages.

## Expected frames

An expected frame is the raster target of one frame of one conformance
clip, as an image. The manifest (see "Manifest") lists each expected frame
with its clip, its presentation time, its size and its tolerance.

The manifest gives expected frames for each conformance clip that a reader
accepts. A clip that a reader rejects, such as a clip of another format
version, has no expected frames: a client shows its conformance for that
clip with the error that it reports.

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

Every conformance clip of this version has render mode 0 (standard dynamic
range). A clip of render mode 1 has no expected frames in this version.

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
client drew the 34 expected frames of the four conformance clips, and drew
them again on other GPU implementations of one computer (an Apple M4).

| Renderer, against the expected frames | Largest difference | Pixels above 0 | Pixels above 1 | Pixels above 2 | Pixels above 8 | Pixels above 32 |
| --- | --- | --- | --- | --- | --- | --- |
| WebGPU in Deno 2.7.14 | 0 | 0 | 0 | 0 | 0 | 0 |
| WebGPU in Chrome 156 | 0 | 0 | 0 | 0 | 0 | 0 |
| WebGPU in Firefox 161 | 0 | 0 | 0 | 0 | 0 | 0 |
| WebGL 2 in Chrome 156, on the GPU | 1 | 24 282 | 0 | 0 | 0 | 0 |
| WebGL 2 in Chrome 156, on a CPU rasterizer (SwiftShader) | 38 | 24 751 | 221 | 97 | 12 | 2 |

Each count is the largest count of one frame. The three WebGPU
implementations give the same samples for every frame. The CPU rasterizer
gives the largest differences: at most 97 pixels of one frame (about
0.01 %) are above 2, and the largest difference, 38, is on the edge of an
antialiased arc. The tolerances are about five times the measured counts
and about 1.7 times the largest measured difference.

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
