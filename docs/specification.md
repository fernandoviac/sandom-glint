# Glint stream format

**Status:** NORMATIVE for format version 17. Two documents are part of this specification:
[the frame streams](streams.md) define the bytes of the six streams, and
[the resources](resources.md) define the resource identities and the
resource messages. The format is not declared stable: a reader reads only
format version 17 (see "Versions"). [Glint clips](clips.md) keep the
messages of a connection with the presentation time of each frame, in a
file that a player draws without a network. A program that writes Glint
messages, for a connection or for a clip, starts at "Writing messages".

A Glint server runs a document in a machine without a GPU. A Glint client on
a machine with a GPU draws the document. The server sends the inputs of the
raster plan and the resources that the plan reads. The client prepares the
raster plan and executes it with its own renderer. The client sends input
records to the server.

## Versions

The format is not declared stable. Until it is, a reader reads only the
current version, and no reader reads an older version:

| Data | Version that a reader reads | Another version |
| --- | --- | --- |
| A stream | Format version 17 among the formats of the Hello | Error 10: the value is the newest format of the Hello (0 when it names none), the offset is the version supported (17) |
| A clip | Clip format version 2, which holds Glint format version 17 | Error 24 of [the clips](clips.md): the error names the version read and the version supported |

A reader does not convert a message of an older version, and it does not
skip a field that it does not know. A writer writes the current version
only. When a version changes, the conformance files are recorded again
with the new version.

From format 14 on, the Hello has one layout in every format: its kind 1,
its body length, the count of formats (u8), each format (u32), then the
codec bits (u8). A client names each format that it reads, and the server
answers with one of them. Each later message of the connection is in that
format. A client that reads more than one format therefore connects to a
server of any of them.

One field of a message is open to later values without a new format: the
grants of a Session state message ("Grants"). Each other change of a
message, of a record or of a stream is a new format.

## Roles

| Work | Server | Client |
| --- | --- | --- |
| DOM, style, layout, text shaping, paint, hit testing | yes | no |
| Raster planning, GPU execution, glyph generation, presentation | no | yes |
| Endpoint state, encoding, decoding, codec choice | yes | yes |
| Resource selection | yes | no |
| Compression | compresses with the chosen codec | decompresses |

## Implementations

[Sandom](https://sandom.dev/) implements a Glint server and a Glint client.
This specification does not depend on it.

## Streams

A frame has six streams. The stream index is the order of this table.
[The frame streams](streams.md) define each record of each stream, the
order of the commands and the rules that make a frame valid.

| Index | Stream | Content |
| --- | --- | --- |
| 0 | Commands | The paint commands, in paint order |
| 1 | Glyphs | The glyph entries that the text commands address |
| 2 | Scroll table | The scroll offsets that the commands and clip entries select |
| 3 | Gradient stops | The stops that the gradient extensions address |
| 4 | Scrollbar rows | The scrollbar parts that the scrollbar commands paint |
| 5 | Resource requests | The glyphs and paths that the frame draws |

A client draws the visible rectangle of the Configuration message. A
server can leave out of a frame each draw that shows nothing in that
rectangle, with its glyph entries, its resource requests and its images.
The frame then shows the same pixels, and its length depends on the
content near the viewport and not on the length of the document. A client
gets the other draws in the frames that show them: it must not scroll a
frame by itself.

## Resources

A resource message precedes the first frame that reads the resource.
[The resources](resources.md) define the identity of each resource, the
bytes of each resource message and the work of the client.

| Resource | Message | Identity |
| --- | --- | --- |
| Font instance and the skeleton of its file | Font (3) | The font number: the n-th Font message of the connection has number n |
| Glyph data of a font file | Glyphs (13) | A font number on the file |
| Color glyph cache slot and its path slots | Color glyph (14) | The cache slot: the n-th Color glyph message of the connection installs slot n; the n-th path row of the connection installs path slot n |
| SVG path definition | Path (6) | The path kind and the path index in the space of that kind |
| Decoded image or color glyph bitmap | Image (4) | The entry kind and the image index in the space of that kind |
| Font file, image or command list of a 2D canvas, or document drawing of an SVG image | Canvas data (18) | The SHA-256 of its payload |
| 2D canvas or SVG image | Canvas (19) | An image index of kind 0; the image is the bitmap that a command list or a document drawing draws |

A client draws the glyphs of the text commands and does not shape text.
The server therefore sends each font file as byte ranges at their offsets
in the file: the skeleton of the file in the Font message, and the data of
each glyph that a frame draws in a Glyphs message.

A raster image from a JPEG, PNG or WebP file goes as that file, and the
client decodes it ("Image files" in [the resources](resources.md)). Each
other raster image and a bitmap color glyph (`sbix` or `CBDT`) goes as
decoded pixels. The server sends an image again when its image entry
changes.

An SVG image (an `<img>`, a CSS background, mask or border image, a 2D
canvas source or an SVG `<image>`) is a document of its own. The server
sends it as a document drawing: the messages of one frame of the image's
document, at the size and the density at which the frame draws the
image. The client draws the drawing into a bitmap with its own GPU, and
the image index draws that bitmap.

A 2D canvas is a list of drawing commands. The server sends the command
list of each 2D canvas that a frame draws, with the images, the font
files and the lists of other canvases that the list names, and the
client draws the list with its own GPU. A WebGPU canvas and a video
frame have their pixels only in a GPU texture. A server that has no GPU
cannot send them: a frame that draws one is error 16, and the server
closes the connection with the image index in the reason.

## Pacing

The server sends each new frame without waiting for the client, within
three limits: at most 16 frames in flight, fewer than 131,072 payload
bytes in flight before compression, and, while a frame is in flight, fewer
than 2,097,152 bytes of the server's records of the frames in flight. A
frame is in flight from its send until an Acknowledge of it or of a later
frame arrives. When a limit stops the server, it keeps only the newest
prepared frame, and an Acknowledge that brings the frames in flight under
the limits sends that frame.

An Acknowledge of sequence S states that the client holds frame S and
every earlier frame. Frame S becomes the server's base, and the server
writes each later Delta against it. A Delta therefore names a base that
can be older than the frame before it, and each frame that the client
receives replaces the frames before it: the client draws the newest frame
it has, and acknowledges the frame it draws. The client keeps every frame
from the base of the newest Delta on (at most the frames in flight and
that base), because the next Delta can name any of them.

After a Keyframe, the server sends no frame until the Acknowledge of that
Keyframe or a later frame, so that every later Delta has a base that the
client holds. The first frame of each connection has sequence 1.

## Shared sessions

A server can serve one document to more than one client. Each client has
its own connection state: its codec, the resources it holds, its frames in
flight and its base. Every client receives the frames of the document.

One client is the controller. Its Input messages reach the document. The
other clients are viewers: the server gives their Input messages to no
document.

The server lays the document out at each client's viewport. Each viewport
is a render target: its layout, its paint, and the frames of the clients
that it holds. The document, its script and its state exist one time; only
the layout, the paint and the frames are separate for each render target.

- The Size of a client puts it in the render target of its viewport (its
  width and height in CSS pixels, and its device scale). A client without a
  Size is in the render target of the controller.
- A document has at most 4 render targets. A client whose viewport would
  make a fifth one joins the render target of the nearest width, and it
  draws the frames at that target's viewport. A server without the memory
  for one more render target does the same with fewer targets.
- The render target of the controller is the primary target. The
  document's own viewport is the primary target's viewport: its script
  reads that viewport and that layout (its width, its media queries, the
  geometry of its elements), and the controller's input hits that layout.
  A script that measures the layout and changes the document from the
  measure therefore lays out right only in the primary target.
- A change of the document renders a frame in each render target. A render
  target without a client ends.
- The scroll positions of the document and of its elements are state of
  the document, which every render target shares. A render target clamps
  them to its own content.

- The first client with the grant Take control of a session without a
  controller is the controller. Each other client is a viewer.
- A Take control message from a viewer with the grant Take control makes
  it the controller at once. The document then lays out at the new
  controller's newest Size.
- A Request control message from a viewer with the grant Request control
  asks for control. When the session has no controller, the viewer becomes
  the controller at once. Otherwise the server sends the controller a
  Control request with a number for the request. A Control answer that
  accepts the request makes the viewer the controller; one that declines
  it, a later request of the same viewer, and the departure of either
  client end the request. A viewer has at most one open request.
- When the controller leaves, the client that attached first among the
  others with the grant Take control becomes the controller.
- A client without Take control and Request control stays a viewer. A
  session without a client that can take control has no controller; its
  frames show the document at the document's own viewport.
- After its Hello, and after each change of its grants, of the controller,
  of the number of clients or of the viewport of its render target, the
  server sends each client a Session state message.

### Grants

The server gives each client a set of grants, for example by the client's
authorization. A grant allows one channel: a family of messages and
records. The Session state message carries the set as 64 bits, and it
changes during a connection when the server changes the grants.

The server enforces each grant. It gives no message of a channel that the
client is not granted to the document. The first time that a client sends
such a message, the server sends it a Refused message that names the
grant. The client uses the grants only to offer its user the controls of
the channels that it may use, and to ask its user for a device permission
only for a channel that it may use.

| Bit | Grant | The messages that it allows |
| --- | --- | --- |
| 0 | Take control | Take control (15) |
| 1 | Request control | Request control (21) |
| 2 | Input | Input records 1 to 13 and 15 of the controller: pointer, wheel, keys, text, composition, focus and preferences |
| 3 | Paste | Input record 14 (paste) of the controller |
| 4 | Copy out | Input records 16 and 17 (copy, cut) of the controller, and the Document state records 2 (clipboard) that answer them |
| 5 | Upload | Assigned to a channel of a later format: files that the client's user chooses |
| 6 | Download | Assigned to a channel of a later format: files that the document saves |
| 7 | Folder read | Folder shared (24) and Folder closed (25), and the Folder requests (26) that list and read ("Shared folders") |
| 8 | Folder write | The Folder requests (26) that write, create, rename, delete and set a length, with Folder read ("Shared folders") |
| 9 | See participants | The client count of the Session state message; without it, the count is 0 |

Bits 10 to 63 are free. A later format that adds a channel assigns its
grant the next free bit. A client ignores each bit whose grant it does not
know: a bit can only allow a channel, and the server enforces it. The
meaning of a bit changes only in a new format.

A server can give a client grants that are not in this table, for a
channel that it does not have; they allow nothing. A controller without
the grant Input still lays out the document at its viewport.

### Shared folders

The user of a client can share one folder of the client's device with
the server, for example a folder that a browser page picked with
`showDirectoryPicker`. The server reads and writes inside that folder
only: it never learns a path outside it.

- A client with the grant Folder read can send Folder shared. Its user
  chose the folder, and whether the server may write it (writable 1). A
  later Folder shared replaces the shared folder.
- Folder closed ends the share. The client answers each later Folder
  request with status 5.
- The server sends Folder requests to a client that shares a folder and
  holds Folder read. An operation that changes the folder (2 to 6) also
  needs Folder write and a writable share. The client answers each
  request with one Folder answer, in any order.
- A server keeps at most 16 Folder requests of a client in flight. When
  the share ends, the grants change or the client leaves, the server
  fails each request in flight with status 5.
- A server ignores a Folder answer to a request that is not in flight.

A path names an entry inside the shared folder: names separated by `/`.
The empty path is the folder itself. A path with an empty name, the name
`.` or `..`, a backslash, a NUL byte or a leading `/` is invalid: the
client answers it with status 4 and touches nothing.

| Operation | Request | Data of the request | Data of the answer with status 0 |
| --- | --- | --- | --- |
| 0 | List the directory at the path | none | an entry for each child: kind (u8: 0 file, 1 directory), size in bytes (u32: bits 0 to 31; u32: bits 32 to 63; 0 for a directory), modification time (f64: milliseconds since 1970, 0 when unknown), name length (u32), the name (UTF-8) |
| 1 | Read at most length bytes of the file at the path from offset | none | the bytes; fewer than length at the end of the file |
| 2 | Write the data to the file at the path at offset; a missing file is created | the bytes, at most 1,048,576 | none |
| 3 | Create the directory at the path | none | none |
| 4 | Rename the entry at the path | the new path (UTF-8) | none |
| 5 | Delete the file or the empty directory at the path | none | none |
| 6 | Set the length of the file at the path to offset | none | none |

| Status | Meaning |
| --- | --- |
| 0 | Done |
| 1 | No entry at the path, or a parent that is not a directory |
| 2 | An entry is at the new path or at a directory to create |
| 3 | Not allowed: the share is not writable, or the client's device refused |
| 4 | An invalid path |
| 5 | No folder is shared |
| 6 | Another failure |

A read has a length of at most 1,048,576. A Folder request with an
operation above 6, a read length or write data above 1,048,576, or a path
length past the body is error 19; so is a Folder shared with writable
above 1 or a name of 0 or more than 255 bytes, and a Folder answer with a
status above 6. A Folder request is a message between the endpoints: a
clip holds none.

## Codecs

| Bit | Codec |
| --- | --- |
| 1 | zstd |
| 2 | deflate-raw (RFC 1951) |
| 4 | none: the compressed part is the payload |

The client sends the first message: a Hello with the formats that it reads
and the bits of every codec that it decompresses. The server answers with
a Hello that names one format of the client's list (the newest format that
the server reads) and one codec:
of the codecs that the client offers and the server compresses, zstd, else
deflate-raw, else none. A server that compresses none of the client's
codecs fails the connection with error 15. The client checks that it
offered the chosen codec. Every compressed part of the connection uses
that codec. A browser without a `"zstd"` `DecompressionStream` offers
deflate-raw and none. A browser has no synchronous compressor, so a server
in a browser compresses with none only.

## Resource selection

The server keeps a ledger for each connection: the fonts that it sent, the
glyphs of each font file that it sent, each SVG path definition that it
sent, each image and each canvas that it sent, and the identity of each
Canvas data message that it sent. Before each frame, the server sends the
resource messages that the frame reads and the ledger does not hold, in the
order of "Order of the resource messages" in [the resources](resources.md):

- a Configuration when the configuration differs from the one that the
  client has;
- a Font for each font instance that the frame uses for the first time;
- a Glyphs message for each font file that has glyphs that the frame draws
  and that the client does not have;
- a Color glyph message for each color glyph program that the frame draws
  for the first time;
- a Path message for each SVG path definition that the frame draws and that
  the client does not have;
- an Image message for each image that the frame draws and that changed
  since the server sent it, or that the server did not send;
- for each 2D canvas that the frame draws and whose command list changed
  since the server sent it, or that the server did not send: a Canvas data
  message for each font file, image, command list and document drawing
  that the list needs and the client does not hold, then a Canvas message;
- for each SVG image that the frame draws and whose document drawing
  differs from the one that the client holds at its index: a Canvas data
  message of the drawing when the client does not hold it, then a Canvas
  message;
- an Image release message for each image or canvas that the client keeps
  and that the server no longer sends. A server that leaves out the draws
  outside the viewport can keep the image of such a draw at the client: it
  sends the release when the document no longer draws the image.

A WebGPU canvas or a video frame has its pixels only in a GPU texture. A
server without a GPU does not send it: a frame that draws one is error 16.

## Transports

A connection carries the messages of "Messages" over one of four
transports. The messages are the same on all. Every message other than
Keyframe and Delta is a control message. The resource messages are the
control messages that a frame can read: Configuration, Font, Glyphs,
Color glyph, Image, Image release, Path, Variation, Canvas data and
Canvas.

### WebSocket

Each message is one binary WebSocket message, in order, in both
directions. A frame always follows the control messages it reads, and a
later frame always follows an earlier one.

### QUIC

The connection uses QUIC (RFC 9000) with TLS 1.3 and the application
protocol (ALPN) `glint`. The Hello names the format.

- The client opens one bidirectional stream. The client writes its
  messages on it (Hello, Size, Input, Acknowledge, Take control, Request
  control, Control answer). The
  server writes its control messages on it, in order.
- The server sends each Keyframe and Delta on a unidirectional stream of
  its own, which holds that one message, and finishes the stream. When the
  server sends a frame, it resets the streams of the earlier frames that
  are still open. A frame needs no frame before it: a Delta names the
  newest acknowledged frame as its base (see "Pacing").
- Each frame names the number of resource messages that the server wrote
  before it (the last field of its header). The client applies a frame
  only when it has received that many resource messages, and keeps a
  frame that arrives earlier until it has. A frame never waits for another
  control message, such as Document state or Session state. Of the frames that
  wait, the client keeps the newest. A frame whose sequence is not above
  the newest frame that the client applied is stale; the client drops it.

The server presents a TLS certificate. The client checks it in one of two
ways, which the client's user chooses:

- By the trust anchors of the client's platform and the server's host
  name, as a web browser checks a site.
- By its SHA-256 hash: the client accepts only the certificate whose DER
  encoding has that hash. This is for servers without a public
  certificate, such as a development host or a private network. Web
  browsers check a WebTransport server this way through
  `serverCertificateHashes`, which accepts an ECDSA P-256 certificate
  valid for 14 days or less; a server for browsers keeps to those limits.

### WebTransport

A browser connects over WebTransport (HTTP/3, RFC 9220 extended CONNECT)
to an `https://` URL; the server accepts a session on any path. The
streams of the session are laid out as on QUIC: the client opens one
bidirectional stream for its messages and the server's control messages,
and each frame comes on a unidirectional stream of its own. The rules of
frame order are those of QUIC. A frame stream that the server resets
gives no message.

The browser checks the certificate by its trust anchors, or by
`serverCertificateHashes`: the SHA-256 of an ECDSA P-256 certificate whose
validity period is 14 days or less.

### MessagePort

A server and a client in one browser page, or in a page and its workers,
connect through the two ports of one `MessageChannel`. Each message is one
`ArrayBuffer` posted on the port, in order, in both directions, as on
WebSocket. An end that closes the connection posts `{ close: [code,
reason] }` with a WebSocket close code and a reason, and closes its port.
A port that receives a value that is neither an `ArrayBuffer` nor a close
closes the connection with code 1002.

## Messages

All integers are little-endian. A varint is an unsigned LEB128 integer of
at most five bytes. Each message is:

| Field | Size |
| --- | --- |
| kind | u8 |
| body length | varint |
| body | body length bytes |

A reader reads the kind and the body length to find the size of the
complete message. The given bytes can hold less than one message; the
reader then waits for more bytes. An unknown kind or a varint longer than five bytes is an
error that names the kind or the byte offset.

A body that has a compressed part holds a header, then the compressed
bytes to the end of the body. Font, Image, Path, Keyframe, Delta, Glyphs,
Color glyph and Canvas data have a compressed part; the other kinds have
none. A body longer than its fields is error 19 for Input, Document state
and Variation, and error 3 for Image release and Canvas; a client ignores
the bytes after the fields of another kind without a compressed part, and
a writer writes none.

| Kind | Name | Direction | Body |
| --- | --- | --- | --- |
| 1 | Hello | both | format count (u8, 1 to 255), each format (u32), codec bits (u8): a client lists each format that it reads and the codecs it decompresses; the server answers with the one format and the one codec it chose. A format count of 0 is error 10; a body longer than its formats and codec bits is error 19 |
| 2 | Configuration | server | target width and height in device pixels (u32, u32), device scale (f32), render mode (u8: 0 standard, 1 high dynamic range), visible rectangle x, y, width, height (4 × f32), background red, green, blue, alpha (4 × f32), light-ink and dark-ink text thickening (2 × f32), page index and page count (u32, u32): 61 bytes ("Configuration (2)" in [the resources](resources.md)) |
| 3 | Font | server | face index, file source, file length (3 × u32, the file length 0 when the file source is an earlier font), file identity (32 bytes: the SHA-256 of the whole file, zero when the file source is an earlier font), axis count (u16), then for each axis other than `wght` and `opsz` its tag (u32) and normalized coordinate (i16, F2Dot14); compressed: the skeleton ranges of the font file, or nothing when the file source is an earlier font |
| 4 | Image | server | image index (u32, in the space of the entry kind), entry kind (u8: 0 decoded, 1 glyph bitmap), contents opaque (u8), glyph box (5 × f32, kind 1 only), width, height, row stride (3 × u32), channel layout, sample type, bits per sample, alpha mode, transfer function, primaries (6 × u8), gamma, reference white luminance (2 × f64), canvas tone mapping standard (u8); compressed: pixel bytes |
| 5 | Image release | server | image index (u32, in the space of the entry kind), entry kind (u8): 5 bytes |
| 6 | Path | server | path index (u32, in the space of the path kind), path kind (u8: 0 SVG path, 1 color glyph layer, 2 text stroke); compressed: the 40-byte path record with the path's bounds, the path text and the dash floats |
| 7 | Keyframe | server | sequence (u32), command revision (u32: the sequence), resource messages (u32: the number of resource messages the server wrote before the frame); compressed: for each of the six streams, in stream order, its byte length (varint) and its bytes; an empty stream has length 0 |
| 8 | Delta | server | sequence (u32), base sequence (u32), command revision (u32: the sequence), resource messages (u32); compressed: operations |
| 9 | Acknowledge | client | sequence (u32): the client holds this frame and every earlier frame |
| 10 | Input | client | one input record (see "Input and document state records") |
| 11 | Size | client | viewport width and height in CSS pixels (2 × f32), device scale (f32); the server gives it to the worker input protocol as a `size` message |
| 12 | Document state | server | one document state record |
| 13 | Glyphs | server | font number (u32) of a font on the file; compressed: glyph data ranges of the font file |
| 14 | Color glyph | server | font (u32), font size (f32), units per em (u32), text color (4 × f32, zero for a program that does not paint it), box (4 × f32: left, top, right, bottom in CSS px from the glyph origin, y down), cached (u8), path row count (u32); compressed: the path rows (font, glyph (2 × u32), box (4 × f32) in font units, y down), then the program (its operation length (u32), its text color flag (u32), its operations). The n-th Color glyph message of the connection installs cache slot n; the n-th path row installs path slot n |
| 15 | Take control | client | empty: the client becomes the controller (see "Shared sessions") |
| 16 | Session state | server | controller (u8: 0 a viewer, 1 the controller), clients (u32: the number of clients of the document, 0 without the grant See participants), grants (u32: bits 0 to 31; u32: bits 32 to 63) ("Grants"), the viewport of the client's render target (2 × f32: width and height in CSS pixels; 0 and 0 before the target has a viewport) ("Shared sessions") |
| 17 | Variation | server | key (u16, 1 to 255), optical sizing off (u8, 0 or 1), pair count (u16), then for each pair its tag (u32) and value (f32): the `font-variation-settings` and `font-optical-sizing` control of one variation key; 5 + 8 × pair count bytes |
| 18 | Canvas data | server | identity (32 bytes: the SHA-256 of the payload), data kind (u8: 0 font file, 1 image, 2 command list, 3 document drawing); compressed: the font file, the image, the command list or the document drawing ("Canvas data (18)" in [the resources](resources.md)) |
| 19 | Canvas | server | image index (u32, in the space of image kind 0), identity (32 bytes) of a command list or a document drawing: the image at that index is the bitmap that the list or the drawing draws; 36 bytes |
| 20 | Refused | server | grant (u8, the bit of the grant): the server gave a message of the client to no document, because the client lacks that grant ("Grants") |
| 21 | Request control | client | empty: the client asks the controller for control (see "Shared sessions") |
| 22 | Control request | server | request (u32): a viewer asks this client, the controller, for control; the number names the request |
| 23 | Control answer | client | request (u32), accept (u8, 0 or 1): the controller's answer to a Control request |
| 24 | Folder shared | client | writable (u8, 0 or 1), then the name of the folder to the end of the body (UTF-8, 1 to 255 bytes): the client's user shares a folder ("Shared folders") |
| 25 | Folder closed | client | empty: the client's user stops sharing the folder |
| 26 | Folder request | server | request (u32), operation (u8, 0 to 6), offset (u32: bits 0 to 31; u32: bits 32 to 63), length (u32), path length (u32), then the path (path length bytes) and the data of the operation to the end of the body ("Shared folders") |
| 27 | Folder answer | client | request (u32), status (u8, 0 to 6), then the data of the answer to the end of the body ("Shared folders") |

Every server writes the sequence of the frame as the command revision of
its Keyframe or Delta. The two fields are equal.

A range of a Font or Glyphs payload is its file offset (u32), its length
(u32) and its bytes. The payload is ranges to its end. A range outside the
file is error 17.

The file source of a Font message is the number of the first earlier font
of the connection whose file holds the same bytes, or 0xFFFFFFFF.
Instances of one font file, such as the weights of a variable font, carry
the file once. A file source that is not an earlier font is error 8. A
Font message whose file source is an earlier font carries payload ranges
only for another face of a collection file.

[The resources](resources.md) give the field tables of the resource
messages and the values of the Image enumerations.

### Compressed parts

The writer compresses the payload of each message with the codec of the
connection ("Codecs"), and the compressed part is the result:

| Codec | Compressed part |
| --- | --- |
| 1 zstd | One zstd frame (RFC 8878) of the payload |
| 2 deflate-raw | One raw deflate stream (RFC 1951) of the payload, without a zlib or gzip header |
| 4 none | The payload bytes |

The writer compresses every payload, also an empty payload, such as the
payload of a Font message that shares the file of an earlier font. The
compressed part carries no length of the payload: the client
decompresses the whole compressed part, and the payload is the result.
The content of each payload is in [the resources](resources.md) for the
resource messages and below for the frames.

### Input and document state records

An Input or Document state body is one record: its type (u8), then the
fields of that type in order.
A field is a u8, a u32, an f32 or an f64, or a string: a varint byte
length, then UTF-8 bytes. A body with fewer bytes than its fields is
error 3. A body with more bytes, or a record type that the message kind
does not have, is error 19. A field of the wrong kind, a field too many or
a missing field is error 19.

An input record carries one page message: an input event of the page,
such as a pointer move or a key press. A number that the message does not give is
NaN; the server leaves it out of the message it delivers.

| Type | Page message | Fields |
| --- | --- | --- |
| 1, 2, 3 | input `pointerDown`, `pointerMove`, `pointerUp` | x, y (f64), flags (u32), button, buttons (f32), pointer ID (f64), pointer type (u8: 0 mouse, 1 pen, 2 touch, 255 not given), pressure, tiltX, tiltY, twist, tangential pressure (f32), time in milliseconds (f64), width, height (f32) |
| 4, 5 | input `pointerLeave`, `pointerCancel` | pointer ID (f64) |
| 6 | input `wheel` | x, y, delta x, delta y (f64), delta mode (u8), flags (u32) |
| 7, 8 | input `keydown`, `keyup` | key, code (strings), location (u8), flags (u32) |
| 9 | input `insertText` | text, input type (strings; an empty input type is not given) |
| 10, 11, 12 | input `compositionStart`, `compositionUpdate`, `compositionEnd` | text (string), flags (u32) |
| 13 | input `systemFocus` | focused (u8) |
| 14 | input `paste` | text (string) |
| 15 | preferences | colour scheme, reduced motion, forced colours (strings) |
| 16, 17 | clipboard `copy`, `cut` | — |

The flags are the DOM core's `INPUT_FLAG_*` bits: 1 primary pointer, 2
Shift, 4 Alt, 8 Control, 16 Meta, 32 a repeated key, 64 a cancelled
composition.

A document state record carries one worker message of the worker input
protocol. After a frame, a server sends a state record to a client when
the document's state differs from the last state record that the client
received. A clipboard or failed record goes each time it occurs.

| Type | Worker message | Fields |
| --- | --- | --- |
| 1 | state | cursor given (u8), cursor keyword (string), text control focused (u8), caret given (u8), caret control (f64), caret point given (u8), caret x, y in CSS pixels (f64) |
| 2 | clipboard | text given (u8), text (string) |
| 3 | failed | message, stack (strings) |

### Delta operations

| Byte | Operation | Fields |
| --- | --- | --- |
| `stream` | `COPY` | source offset (varint), length (varint) |
| `8 + stream` | `INSERT` | length (varint), bytes |
| 255 | end of stream list | — |

`stream` is 0 to 5. The operations of a stream write the new bytes of that
stream in order. The operations of the streams are in stream order, and
one stream can have any number of operations. A stream without
operations is empty. `COPY` reads the base frame's stream of the same
index. A `COPY` outside the base stream, an operation of a stream before
the previous operation's stream, and an unknown operation byte are errors
that name the byte offset and the value. The byte 255 ends the
operations: a payload that ends before it is error 3. A writer writes no
byte after it.

### Encoder

The encoder indexes each base stream by 32-byte windows at each
4-byte-aligned offset, and keeps the first offset of each window hash. For
each offset of a current stream, the encoder tries the source that continues
the previous `COPY`, then the indexed source, and takes the longer match. A
match of at least 32 bytes becomes a `COPY`. Other bytes go into an
`INSERT`. The encoder writes a Keyframe instead of a Delta when the
operations are not smaller than the complete streams, when no base exists,
after a new connection, and after the
server writes a Configuration that differs from the last one it sent.

### Writing frames

A writer gives each frame of a connection these header fields:

- The sequence: 1 for the first frame of the connection, then the
  sequence of the frame before it plus 1.
- The command revision: the sequence.
- The resource messages: the number of resource messages (Configuration,
  Font, Glyphs, Color glyph, Image, Image release, Path, Variation, Canvas
  data and Canvas) that the writer wrote on the connection before the
  frame.

A Keyframe is always valid. A Delta is valid only against a base frame
that the client keeps: on a connection, the newest frame that the client
acknowledged ("Pacing"); in a clip, the frame before it
([the clips](clips.md), "Frames"). The writer can choose any operations
that produce the streams of the new frame from the base: the encoder of
"Encoder" is one choice. Two examples:

- An `INSERT` of each whole stream is a valid Delta of every frame.
- A stream that equals the base stream is one `COPY` of the whole stream;
  a stream without operations is empty, not equal to the base.

The streams of a frame follow [the frame streams](streams.md). The
smallest valid frame draws only the background of the Configuration: its
stream 2 is the 8 zero bytes of scroll entry 0, and its other streams
are empty. The payload of its Keyframe is the 14 bytes
`00 00 08 00 00 00 00 00 00 00 00 00 00 00`.

## Writing messages

A writer of Glint messages, for a connection or for a clip, does these
steps. Each step names the section that gives its rules.

1. Write the start of the connection. On a connection, the client sends
   its Hello and the server answers with its Hello ("Codecs",
   "Messages"). In a clip, the Header takes the place of the Hello
   ([the clips](clips.md), "Header").
2. Write a Configuration before the first frame ("Configuration (2)" in
   [the resources](resources.md)).
3. For each frame, make the six streams ([the frame streams](streams.md)):
   the commands in the order of "Order of the commands", the glyph
   entries, the scroll table with entry 0, the gradient stops, the
   scrollbar rows, and the rows of stream 5 in their total order.
4. Give the fonts, the variation keys, the color glyph slots and the
   image and path indices their numbers, each kind in the order of its
   first use and never from the renderer's own slots ("Numbering for a
   writer" in [the resources](resources.md)).
5. Before the frame, write the resource messages that the client does
   not hold: Font with its file ranges, Variation, Glyphs, Color glyph,
   Path, Image, Canvas data, Canvas and Image release ("Order of the
   resource messages" and the section of each message in
   [the resources](resources.md)).
   Compress each payload with the codec ("Compressed parts").
6. Write the frame as a Keyframe or a Delta ("Writing frames").
7. In a clip, put each message in its record, with the presentation time
   of each frame, and end the clip with its Index ([the clips](clips.md),
   "Records", "Frames", "Index" and "Writing a clip").
8. Keep each value inside "Limits".

The decoder of the conformance material
([glint.sandom.dev/decode](https://glint.sandom.dev/decode/)) checks a
clip with codec none against the tables of these documents.

## Errors

An error has a code, an offset and a value, as this table gives them. A
client that reports an error closes the connection.

| Code | Name | Value |
| --- | --- | --- |
| 1 | Unknown message kind | the kind |
| 2 | Varint too long | — |
| 3 | Body shorter than its fixed fields | the body length |
| 4 | Unknown delta operation | the operation byte |
| 5 | `COPY` outside the base stream | the end of the copy |
| 6 | Stream out of order | the stream index |
| 7 | Delta base is not a frame that the client keeps | the client's current sequence |
| 8 | Font number without a Font message, or a Font message that the client cannot register | the font number; the offset is the number of Font messages of the connection. A file source that is not an earlier font also gives error 8 |
| 9 | Allocation failed | the byte count |
| 10 | No format in common: the Hello names no format that the receiving endpoint reads | the newest format of the Hello (0 when it names none); the offset is the format version of the receiving endpoint (17), so the error names both versions |
| 11 | Acknowledge of a frame that is not in flight | the received sequence |
| 12 | Operation in the wrong endpoint state | the endpoint flags, or the entry kind |
| 13 | The core has no definition of the path, or a Path message whose bounds differ from the client's own by more than one f32 step ([the resources](resources.md), "Path") | the path index; for the bounds, the number of f32 steps (0x7FFFFFFF for more, or for NaN), and the offset is the bound (0 minimum x, 1 minimum y, 2 maximum x, 3 maximum y) |
| 14 | A glyph stream of more than 161,319 entries ("Limits"), at the server that writes the frame or at the client that reads it, or a frame while the client keeps all its frame slots | the stream length, or the frame's sequence |
| 15 | No codec in common, or a codec the client did not offer | the codec bits |
| 16 | A frame draws a WebGPU canvas or a video frame, or a 2D canvas whose command list draws one | the image index |
| 17 | A font file range or table outside the file, a glyph ID past the file's glyph count, a malformed table record, or a range of a Font or Glyphs payload whose bytes differ from nonzero bytes that the client's file holds at its offset (inconsistent data: [the resources](resources.md), "Lifetimes") | the length, glyph count or table tag; for a differing range, the range length; the offset is the file offset or the glyph ID |
| 18 | A frame's command stream breaks a rule of [the frame streams](streams.md): a command that format 17 does not have or that the end of the stream cuts, a rect with `flags & 3` = 0, a text glyph span outside stream 1 or a `glyphOffset` that is not a multiple of 14, a gradient stop span outside stream 3, an extend mode of 3 or reflect on a CSS kind, a text weight of 0 or above 1000, a variation key that no Variation message defined, an image kind above 1 or an image with flag bit 7, a path kind above 2 in an SVG path command or a path-mask clip entry, an image index or a path index outside the index space of its kind, a Color glyph command whose slot no Color glyph message installed | the opcode or the field (the index for an index outside its space); the offset is the byte offset of the command in stream 0 |
| 19 | A record type the message kind does not have, a record field of the wrong kind, too many or too few fields, or a body longer than its record; a Variation message whose key is 0, above 255, already defined or not the next key, or whose optical sizing byte is above 1 | the record type, the field code or the field count; the offset is the message kind or the field index; for a Variation message, the key or the optical sizing byte |
| 20 | A Color glyph slot or path slot outside the capacity (the 16129th Color glyph message of the connection, the 16385th path row of the connection, or a program path slot that no path row installed), or a program that breaks a rule of "Color glyph" in [the resources](resources.md): an operation length below 4 or past the program, an unknown operation code, a length that differs from the length of the code, a FILL stop count of 0 or above 255, a pop that does not close the innermost open group, clip or mask, a depth above 32, or an operation that stays open at the end | the slot or the path slot, and the offset is the capacity (16128 or 16384); for a program rule, the length, code, stop count, path slot or depth, and the offset is the byte offset of the operation in the program |
| 21 | A stream of a frame that breaks its record rules before the client plans the frame: a stream 1 length that is not a multiple of 14; a stream 2 length that is not a multiple of 8 or is less than 8; a stream 3 length that is not a multiple of 28; a stream 4 length that is not a multiple of 40; a stream 5 that is not empty and not `4 + 20 × count` bytes; a row kind above 1; a glyph row whose font number has no Font message, whose variation key no Variation message defined, or whose font size or optical size is negative or not finite; a path row whose path kind is above 2, whose path index is outside the index space of its path kind, or whose screen size is negative or not finite | for a stream length, the offset is the length and the value is the stream index; for a row field, the offset is the byte offset of the field in stream 5 and the value is the field |
| 22 | An image whose encoding format 17 does not carry: an ICC transfer function at the server, or an enumeration value outside its table at the client ("Image" in [the resources](resources.md)); an image file that the client cannot decode, or whose decoded size differs from the message | the field, or the decoded side; the offset is the byte offset of the field in the Image body |
| 23 | An Image, Image release, Path or Canvas message names a kind that format 17 does not have, or an index outside the index space of its kind ("Identities" in [the resources](resources.md)) | the index; the offset is the kind |
| 36 | A Canvas data message whose data kind format 17 does not have, or whose payload breaks the layout of its data kind ("Canvas data (18)" in [the resources](resources.md)) | the field or the payload length; the offset is the byte offset of the field in the payload, or 0xFFFFFFFF for the data kind |
| 37 | A Canvas data message whose payload does not have the SHA-256 of its identity, or a command list or a Canvas message that names data that the client does not hold or holds as another data kind | the data kind that the name needs, or 0xFFFFFFFF for an identity that differs; the offset is the byte offset of the name in the payload, or of the identity in the Canvas body |

Codes 24 to 35 are the errors of [the clips](clips.md).

A frame that breaks a rule of [the frame streams](streams.md) gives error
21, error 18, error 8 or a raster plan failure ("Validation" in the frame
streams). The client
reports a raster plan failure with the code, the command offset, the
value and the limit, and closes the connection.

## Limits

| Limit | Value | Error |
| --- | --- | --- |
| Fonts of a connection | 512 | 8 |
| Variation keys of a connection | 255 (keys 1 to 255) | 18 |
| Glyphs of one text command | 65535 | none: the count is a u16 |
| Glyph entries of stream 1 | 161,319 | 14 |
| Clip entries of one push clip | 8 | raster plan failure 2 |
| Stops of one gradient | 255 | none: the count is a u8 |
| Prepared stops of one gradient | 64 | none |
| Scroll entries | 65536 (u16 references) | raster plan failure 5 |
| Decoded image indices (image kind 0) | 32768 (0 to 32767) | 18, 23 |
| Color glyph bitmap indices (image kind 1) | 16384 (0 to 16383) | 18, 23 |
| SVG path indices (path kind 0) | 32768 (0 to 32767) | 18, 21, 23 |
| Color glyph layer path indices (path kind 1) | 16384 (0 to 16383) | 18, 21, 23 |
| Text stroke path indices (path kind 2) | 16381 (0 to 16380) | 18, 21, 23 |
| Color glyph cache slots | 16128 | 20 |
| Color glyph path slots | 16384 | 20 |
| Color glyph program depth | 32 | 20 |
| Frames that a client keeps | 19 | 14 |

A producer keeps each value at or below its limit. A client that
receives a value above a limit reports the error of the table.
