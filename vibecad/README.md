# VibeCAD

A browser 3D modeling studio with a built-in AI copilot, powered by **Claude Fable 5**
(`claude-fable-5`) through the Claude API. Describe an object (or sketch it), and Claude
designs it live — geometry *and* surfaces: PBR materials (roughness / metalness / opacity /
emissive glow / flat low-poly shading) and procedural textures (checker, stripes, noise,
wood, marble, bricks, or a free-form `paint()` canvas Claude draws on). Export a textured
GLB for game engines, or an STL print kit.

## Run it

```sh
ANTHROPIC_API_KEY=sk-ant-... node server.js
# → http://localhost:4117
```

No dependencies — the server is plain Node (≥18), the front end loads three.js from a CDN.
If you don't set the env var, the app asks for a key in the browser (stored in
localStorage, sent only to your local server, which forwards it to Anthropic).

Want a feel for it without a key? `http://localhost:4117/?demo=1` replays a scripted
"Desktop Lighthouse" build through the exact same UI/kernel pipeline.

## How it works

```
browser ──POST /api/generate──▶ server.js ──stream──▶ Anthropic /v1/messages (claude-fable-5)
   ▲                                                        │ SSE (thinking, text, tool_use)
   │      tool_use: write_model / edit_model                ▼
   └── kernel.js executes model.js → three.js viewport, tool_result loops back to Claude
```

- **server.js** — static files + streaming proxy. Holds the system prompt + tool schemas;
  uses adaptive thinking (`display: "summarized"`) so the UI can show Claude's reasoning,
  and prompt caching on the system block.
- **public/kernel.js** — the DSL Claude writes against: primitives
  (`box/cylinder/cone/sphere/torus/prism/capsule/ring/roundedBox/lathe/extrude/tube/text3d`),
  chainable transforms, CSG booleans (three-bvh-csg), procedural textures, material options
  on `add()`, and `param()` sliders.
- **public/viewport.js** — studio-lit three.js scene, animated part diffing, view cube,
  camera tweening, STL import/export, PNG snapshots.
- **public/app.js** — the agent loop (SSE parsing, tool execution, tool_result round-trips),
  chat UI with live thinking blocks, the live code-diff panel, params/parts/share/undo.

## Notes

- Model: `claude-fable-5` (override with `VIBECAD_MODEL`).
- Booleans need WebGL + the CSG lib from CDN; if it fails to load, the kernel reports it
  to Claude so it designs around it.
- SHARE encodes the model into the URL hash; EXPORT writes binary STL.
