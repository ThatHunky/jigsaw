# Jigsaw

A tactile 3D jigsaw puzzle for the web. Play it at **https://jigsaw.dobrovolskyi.com.ua**.

Pieces are solid, bevelled meshes that float above the table, tilt as you drag them and drop into place with a bounce. Haptics, synthesised sound and particles mark every pickup and snap.

## How it is built

- `core/` — Rust compiled to WebAssembly. Piece cutting, the 3D meshes, physics (floating, drag, snapping, landings, combos) and a WebGL2 renderer with shadow mapping. One draw call for all pieces.
- `web/` — a small TypeScript shell (Vite): input, haptics, Web Audio, HUD and menus.
  It installs as an app (an Install key where the browser offers one, Share-menu steps on iPhone) and plays offline: the build generates `dist/sw.js` from `web/sw.template.js`, precaching the app shell and caching pictures as they are played.
- `deploy/` — the Caddy site block that serves `dist/`.

## Develop

Needs Rust with the `wasm32-unknown-unknown` target, `wasm-bindgen-cli` 0.2.130, Node and pnpm.

```bash
cd web && pnpm install
pnpm build       # wasm + type-check + bundle into ../dist
pnpm preview     # serve dist with the production CSP
```

Tests:

```bash
cd core && cargo test
node scripts/smoke.mjs http://localhost:4173/?debug   # headless drag-and-snap test
```
