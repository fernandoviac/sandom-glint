// A Glint connection over WebTransport (docs/specifications/remote-raster-stream.md,
// "Transports"), with the interface of a WebSocket that
// connectRemoteRaster reads: `send`, `close`, and the events "message"
// (`data`: an ArrayBuffer of one whole message) and "close" (`code`,
// `reason`). The client opens one bidirectional stream: its messages go on
// it, and the server's control messages come back on it in order. Each
// Keyframe and Delta arrives on a unidirectional stream of its own; a
// stream that the server resets carries a frame that a newer frame
// replaced, and gives no message.
//
// `certificateHash` (64 hexadecimal digits) pins a self-signed server
// certificate through `serverCertificateHashes`; without it the browser
// checks the certificate by its trust anchors.
export async function openWebTransportSocket(url, { certificateHash = null } = {}) {
  if (typeof globalThis.WebTransport !== "function") {
    throw new Error("This runtime has no WebTransport; connect over WebSocket (ws://) instead");
  }
  const options = {};
  if (certificateHash !== null) {
    if (!/^[0-9a-fA-F]{64}$/.test(certificateHash)) {
      throw new RangeError(`The certificate hash ${JSON.stringify(certificateHash)} is not 64 hexadecimal digits (a SHA-256)`);
    }
    const value = new Uint8Array(32).map((_, index) => parseInt(certificateHash.slice(2 * index, 2 * index + 2), 16));
    options.serverCertificateHashes = [{ algorithm: "sha-256", value }];
  }
  const transport = new WebTransport(url, options);
  await transport.ready;
  const control = await transport.createBidirectionalStream();
  const writer = control.writable.getWriter();
  const events = new EventTarget();
  let closed = false;
  const close = (code, reason) => {
    if (closed) return;
    closed = true;
    events.dispatchEvent(Object.assign(new Event("close"), { code, reason }));
  };
  const deliver = (bytes) => {
    if (!closed) events.dispatchEvent(new MessageEvent("message", { data: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) }));
  };

  // The control messages: whole messages split on their kind byte and the
  // varint of their body length.
  (async () => {
    let buffer = new Uint8Array(0);
    for await (const chunk of control.readable) {
      const joined = new Uint8Array(buffer.length + chunk.length);
      joined.set(buffer);
      joined.set(chunk, buffer.length);
      buffer = joined;
      for (let length; (length = messageLength(buffer)) !== null;) {
        deliver(buffer.subarray(0, length));
        buffer = buffer.subarray(length);
      }
    }
    if (buffer.length !== 0) throw new Error(`The control stream ended inside a message (${buffer.length} bytes)`);
  })().catch((error) => close(1006, `the control stream failed: ${error.message}`));

  // One frame on each unidirectional stream.
  (async () => {
    for await (const stream of transport.incomingUnidirectionalStreams) {
      new Response(stream).arrayBuffer().then((data) => deliver(new Uint8Array(data)), () => {});
    }
  })().catch(() => {});

  transport.closed.then(
    (info) => close(info.closeCode ?? 0, info.reason ?? ""),
    (error) => close(1006, error.message),
  );

  return {
    binaryType: "arraybuffer",
    addEventListener: events.addEventListener.bind(events),
    send(bytes) {
      writer.write(bytes).catch((error) => close(1006, `sending failed: ${error.message}`));
    },
    close(code = 0, reason = "") {
      transport.close({ closeCode: code, reason });
    },
  };
}

// The length of the whole message at the start of `bytes`, or null when
// `bytes` hold less than one message.
function messageLength(bytes) {
  let body = 0;
  for (let index = 0; index < 5; index++) {
    if (bytes.length <= 1 + index) return null;
    const byte = bytes[1 + index];
    body += (byte & 0x7f) * 2 ** (7 * index);
    if ((byte & 0x80) === 0) {
      const length = 2 + index + body;
      return bytes.length >= length ? length : null;
    }
  }
  throw new RangeError("A message length varint is longer than five bytes");
}
