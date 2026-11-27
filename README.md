# Sandom Glint

Glint is a binary format that streams the paint of a web document from a
server without a GPU to a client with a GPU. The server runs the document:
DOM, style, layout, text shaping and paint. It sends each frame as the
inputs of a raster plan, together with the resources that the plan reads.
The client draws the frames with its own GPU renderer and sends input
records back. A Glint clip keeps the frames of a document in a file that a
player draws without a network.

This repository is a snapshot of the published files of Sandom Glint. It
holds the specification, the conformance files and the npm package of the
Glint implementation. The development of these files occurs in a different
repository. Each publication replaces the files of this repository with a
new reviewed snapshot.

GitHub stores the snapshot only. This repository has no issues, pull
requests, workflows or releases.

## Contents

| Directory | Content |
| --- | --- |
| [`docs/`](docs/specification.md) | The specification: [the stream format](docs/specification.md), [the frame streams](docs/streams.md), [the resources](docs/resources.md), [Glint clips](docs/clips.md) and [conformance](docs/conformance.md). `docs/legal/` holds the license texts. |
| `tools/` | The conformance tools: `inspect.js` decodes a clip, and `compare.js` compares the frames of a client with the expected frames. The other modules are their imports. |
| `test/fixtures/` | The conformance clips (`*.glint`) and their expected frames with the manifest (`expected/`). The directory holds no tests. |
| [`implementation/`](implementation/README.md) | The npm package `@sandom/glint`: the Glint server, client, clip recorder and clip player on Sandom's renderer, and the Glint core. It also holds the source of the Glint core: `core/*.watpart`, `core/glint-core.manifest.json`, `core/build/glint-core.digests.json` and `tools/build-core.js`. |

## Use the conformance tools

The tools run in Deno and read files only.

Decode a clip. The tool writes one JSON line for the Header and one JSON
line for each record. `--records` also writes each decoded record of each
frame.

```sh
deno run --allow-read tools/inspect.js [--records] test/fixtures/wave.glint
```

Compare the frames of a client with the expected frames. The client writes
each frame of `test/fixtures/expected/manifest.json` as `<clip>/<time>.png`
in a directory of its own. The tool exits with status 1 when a frame does
not match ([conformance](docs/conformance.md)).

```sh
deno run --allow-read tools/compare.js <client directory> [expected directory]
```

## Install the implementation

Install `@sandom/glint` from npm beside the npm package `sandom`. The peer
dependency of `@sandom/glint` names the exact version of `sandom`.
[`implementation/README.md`](implementation/README.md) gives the use of the
package.

```sh
npm install @sandom/glint sandom@<the version of the peer dependency>
```

## Rebuild the Glint core

`implementation/core/build/glint-core.wasm` is Sandom's renderer core with
the Glint parts. Its source has two parts:

- the Glint parts in `implementation/`, which the extension manifest
  `implementation/core/glint-core.manifest.json` lists;
- Sandom's core, in `core/` of the public Sandom snapshot
  `https://github.com/fernandoviac/sandom`.

Use the Sandom snapshot of the Sandom version that the Glint core pins.
`implementation/package.json` gives this version in `peerDependencies`, as
`sandom`. The `main` commit of the Sandom snapshot with the message
`Publish <version>` holds it. The Sandom snapshot's `core/README.md`, "Build
from the public snapshot", names the two libraries that the build also
reads, `sandom-color` and `sandom-font-metrics`.

1. Clone the three repositories beside this repository, at the versions
   above.
2. In the root of this repository, write an import map that maps each
   repository name to its clone:

   ```json
   {
     "imports": {
       "sandom/": "../sandom/",
       "sandom-color/": "../sandom-color/",
       "sandom-font-metrics/": "../sandom-font-metrics/"
     }
   }
   ```

3. Run this command in the root of this repository:

   ```sh
   deno run --allow-read --allow-write --import-map=<import map> implementation/tools/build-core.js --check
   ```

`--check` fails when `glint-core.wasm` or its digests are not equal to a new
build. Without `--check`, the command writes the two files. The build writes
no file of the Sandom clone.

## Licenses

Each file of this repository is in one row of this table.

| Files | License | License files |
| --- | --- | --- |
| The specification (`docs/*.md`) and this file | CC BY 4.0 | [`docs/legal/CC-BY-4.0.txt`](docs/legal/CC-BY-4.0.txt) |
| The conformance tools (`tools/`), the conformance clips and expected frames (`test/fixtures/`), and `.gitignore` | Apache-2.0 | [`LICENSE`](LICENSE), [`NOTICE`](NOTICE) |
| The Glint implementation and the source of the Glint core (`implementation/`) | AGPL-3.0-or-later; DevBlanket AB also offers commercial terms | [`implementation/LICENSE`](implementation/LICENSE), [`implementation/NOTICE`](implementation/NOTICE) |
| The license texts and notices (`LICENSE`, `NOTICE`, `docs/legal/`) | Each text has its own terms | — |

Some conformance clips hold the glyph data of fonts. The fonts keep their
own licenses. [`NOTICE`](NOTICE) names them. A contribution to the Glint
implementation follows its contribution terms
([`implementation/CONTRIBUTING.md`](implementation/CONTRIBUTING.md)).
