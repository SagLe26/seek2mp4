# Benchmark Pages

Deterministic, self-contained HTML benchmark pages with pure `window.seek(t)` and zero external network requests. Kept out of the published npm package.

- **`motion-dom.html`** — Heavy DOM/SVG motion graphics (~748 animated DOM/SVG nodes, 1920×1080, 15 s): stresses Chromium `CrGpuMain` OOP-Raster and tile rasterization.
- **`effects.html`** — Heavy CSS effects (1080p procedural image with `filter: blur`, `backdrop-filter`, `mask-image`, `mix-blend-mode`, 15 s): stresses OOP-Raster and Viz multi-RenderPass compositing.
- **`webgl.html`** — WebGL2 procedural FBM shader + 6,400 animated triangles (15 s): stresses WebGL2 + NVENC/OSR pipeline throughput.

Run any page with `seek2mp4 bench --page <name>` (e.g. `seek2mp4 bench --page motion-dom --warm 3`).
