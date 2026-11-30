# Flow-Like Editors

The file editors Flow-Like opens documents with. Each editor is built from a pinned
upstream revision plus Flow-Like's host integration, then published to
`https://cdn.flow-like.com/editors/` under a name derived from its build inputs.

Flow-Like and its forks only reference published editors. They do not build them.

| Editor | Label | Upstream | Version |
| --- | --- | --- | --- |
| `wordcraft` | Flows Word | storytold/wordcraft | 0.18.1 |
| `cadcraft` | Flows CAD | storytold/cadcraft | 0.21.0 |
| `deckcraft` | Flows Slides | storytold/deckcraft | 0.19.0 |
| `designcraft` | Flows Design | storytold/designcraft | 0.21.1 |
| `filmcraft` | Flows Video | storytold/filmcraft | 0.20.1 |
| `gridcraft` | Flows Sheets | storytold/gridcraft | 0.19.1 |
| `pdfcraft` | Flows PDF | storytold/pdfcraft | 0.22.0 |
| `photocraft` | Flows Photo | storytold/photocraft | 0.23.1 |
| `solidcraft` | Flows CAD | tangency-labs/solidcraft | 0.52.0 |
| `soundcraft` | Flows Audio | storytold/soundcraft | 0.20.1 |
| `vectorcraft` | Flows Vector | storytold/vectorcraft | 0.24.1 |

## Layout

- `packages/craft-viewers/<editor>/upstream.json`: the pin, with the repository,
  the exact commit, the version, the `wasm-bindgen` version and the Cargo package.
- `packages/craft-viewers/<editor>/patch.mjs` and `*.rs`: the host adapter applied
  to the upstream checkout. Every seam is replaced exactly once, so an upstream
  change that moves a seam fails the build instead of applying silently.
- `packages/craft-viewers/*.mjs`: the shared build: checkout, adapter, Cargo
  build, `wasm-bindgen`, gzip chunks, license bundle and fingerprint.
- `packages/craft-viewers/{host.js,index.html,protocol.mjs,mcp.mjs}`: the
  editor-side integration that ships inside every editor.
- `packages/craft-viewers/license-data/`: reviewed license notices for
  dependencies whose packages do not carry them.
- `packages/wordcraft/`: the WordCraft adapter.
- `scripts/`: planning, verification and publication for CI.

## Build locally

You need Node 24, Rust through `rustup` (it reads `rust-toolchain.toml`),
`git`, and a clang with a WebAssembly backend (`ring` compiles C for wasm32;
on macOS use Homebrew's `llvm`).

```sh
node packages/craft-viewers/build-web.mjs pdfcraft   # one editor into dist/pdfcraft
node packages/craft-viewers/build-web.mjs            # all editors
bun run fingerprints                                 # build-input hash per editor
bun install && bun run lint && bun run test
```

Upstream checkouts, the Cargo target and the installed `wasm-bindgen` live under
`target/`. A rebuild with unchanged inputs reuses the packaged editor.

## What gets published

`https://cdn.flow-like.com/editors/<editor>/<fingerprint>/` holds exactly what the
build wrote to `dist/<editor>/`:

- `runtime.json`: the pin, the fingerprint, the WASM's size and SHA-256, its
  8 MiB gzip parts, and a SHA-256 for every other file in the directory.
- The `wasm-bindgen` glue (`craft.js`, or `wordcraft.js` for WordCraft) and its
  `snippets/`.
- The WASM as `*.wasm.gz.NNN` parts. The loader joins them, decompresses them
  and checks the hash.
- `host.js`, `protocol.js`, `mcp.mjs` and `index.html`: the integration.
- `licenses/`: upstream license texts and notices, the dependency notices,
  and the source archives for MPL-2.0 code.

The fingerprint is a SHA-256 over the Rust toolchain, the adapter and build
files, and the license data. Tests are excluded, so changing a test publishes
nothing new.

A published directory never changes. CI uploads every file, reads each one back
from the public URL, and uploads `runtime.json` last, so a directory with a
`runtime.json` is always complete.

Every publication also writes an index of all current editors:

- `editors/index/<commit>.json`, written once per commit of this repository.
  Pin this one.
- `editors/index.json`, always the latest. The CDN edge may serve an older copy
  for a while.

```json
{
  "schema": 1,
  "commit": "<this repository's commit>",
  "repository": "https://github.com/Rheosoph/flow-like-editors",
  "generatedAt": "2026-11-29T12:00:00.000Z",
  "editors": {
    "pdfcraft": {
      "label": "Flows PDF",
      "version": "0.22.0",
      "repository": "https://github.com/storytold/pdfcraft.git",
      "revision": "6e910675c68dd5092e889065cfe8d0274c1b2742",
      "fingerprint": "<64 hex>",
      "base": "https://cdn.flow-like.com/editors/pdfcraft/<fingerprint>/",
      "runtime": { "size": 12345, "sha256": "<64 hex>", "integrity": "sha256-<base64>" }
    }
  }
}
```

## Using an editor from an app

1. Pin the editor's index entry in the app: its `base` and `runtime.integrity`.
2. Fetch `base + "runtime.json"` with `fetch(url, { integrity })`. That file pins
   the SHA-256 of every other file and of the joined WASM, so check each file
   you load against it.
3. The CDN answers cross-origin requests from any origin, so `tauri://localhost`,
   `https://app.flow-like.com` and forks can all load directly.

A fork can keep pointing at `cdn.flow-like.com`. To self-host instead, mirror
the `editors/` prefix to any static host and change the base URL. Fingerprints
and hashes stay valid, because they describe the content, not its location.

## CI

- `ci.yml` runs lint and unit tests, and the browser media tests (ffmpeg and
  Chrome for Testing) in their own job.
- `editors.yml` has three jobs:
  - **plan** computes every fingerprint and lists the editors without a
    published `runtime.json`. On a pull request those are exactly the editors
    the change affects.
  - **build** builds one editor per job and checks the result against its
    fingerprint and `runtime.json`.
  - **publish** runs on `main` only, in the `cdn` environment. It uploads,
    reads back and indexes the editors. Finished editors publish even when
    another editor failed; the index then stays unchanged.

Repository settings for publishing:

| Kind | Name | Value |
| --- | --- | --- |
| Variable | `CDN_BUCKET` | `flow-like-cdn` |
| Variable | `CDN_REGION` | `auto` (Cloudflare R2) |
| Variable | `EDITORS_PREFIX` | `editors` (optional) |
| Variable | `EDITORS_PUBLIC_BASE` | `https://cdn.flow-like.com/editors` (optional) |
| Secret | `CDN_S3_ENDPOINT` | the R2 S3 endpoint |
| Secret | `CDN_ACCESS_KEY_ID` | an R2 token with object read and write on the bucket |
| Secret | `CDN_SECRET_ACCESS_KEY` | its secret |

Give this repository its own R2 token. Do not reuse one from another workflow.

## Upgrading an editor

1. Set the new `revision` and `version` in its `upstream.json`, and
   `wasmBindgen` if upstream's `Cargo.lock` changed it. The build names the
   expected values when they disagree.
2. Run the build. Moved adapter seams fail with the seam's name.
3. Review license changes. `licenses.mjs` refuses changed upstream sources for
   packages with reviewed overrides until `license-data/overrides.json` is
   updated.

## Licenses

- This repository's integration code is under the Business Source License 1.1,
  like Flow-Like (see `LICENSE`).
- Every published editor carries its license material in its own `licenses/`
  directory, next to its code on the CDN:
  - the upstream license texts and notices;
  - the notices of every bundled dependency;
  - for MPL-2.0 code, the exact source archive. At the moment that is `krilla`,
    whose `content.rs` adapts MPL-licensed resvg code.
- The upstream editors are under MIT OR Apache-2.0.
- **SolidCraft brand licence.** SolidCraft (`tangency-labs/solidcraft`) ships a
  `LICENSE-BRAND`. Since its 2026-11-27 revision it covers only the SolidCraft name,
  logo, app icon and brand kit (`assets/branding`, `assets/icons/app`) and the
  interface icon masters in `crates/look/icons/design/svg`; all code, including the
  UI, is MIT OR Apache-2.0. Our build ships as "Flows CAD" with its own page, so the
  logo and app icon never load, and `assertNoBrandArtwork` fails the build if either
  appears in the WASM. The interface icons ship as part of the SolidCraft build.
