# 🧠 pi-notes

**A Pi extension for local Brain review pages, data-backed notes, and browser-to-agent feedback.**

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg?style=for-the-badge)](LICENSE)
[![Pi Package](https://img.shields.io/badge/Pi-package-6f42c1.svg?style=for-the-badge)](https://github.com/earendil-works/pi)

pi-notes turns a repo-local `.brain/` folder into readable review pages at `/notes`. The browser is for reading, selecting, and commenting. Pi still owns the source edits and leaves receipts.

![pi-notes data-backed note UI](docs/assets/pi-notes-real-ui.png)

It is not Obsidian in a trench coat. It is a local review surface wired to the agent session that opened it.

## Why

Long-running agent work needs better artifacts than chat exhaust.

- `.svx` and `.mdfx` Brain pages keep project memory small, linked, and reviewable.
- `.brain/data/**` keeps giant source-derived dumps out of MDSvX.
- `.brain/components/**` lets projects render rich local review pages without forking pi-notes.
- Browser feedback comes back to the active Pi session as a Review Batch.

## What You Get

| Piece | What it does |
| --- | --- |
| Pi extension | Adds `/notes`, starts the local Document Host, binds feedback to the current Pi session |
| Document Host | SvelteKit/mdsvex app that renders `.brain/**/*.{svx,mdfx}` at `/notes` |
| Review Surface | Select blocks, write comments, queue feedback, send batches back to Pi |
| Brain scaffold | Creates `BRAIN.md` and `.brain/` on first awakening when missing |
| Updatable templates | `pi-notes rig install|update` applies the default Brain scaffold and managed harness instruction blocks |
| Data-backed notes | Canonical `.brain/data/**` + `.brain/components/**` pattern for large JSON/source material |
| Standard Brain components | shadcn-like MDSvX component base: callouts, status, source refs, review receipts, diagram frames |
| Brain component composition skill | Agent skill for designing reusable MDSvX components, data contracts, and project Brain component libraries |
| Diagram compiler | Tiny DAG DSL that compiles to Excalidraw previews |
| Mermaid rendering | Fenced `mermaid` blocks render to tldraw-style light/dark SVGs |
| CLI | `pi-notes brain check`, `pi-notes rig install`, `pi-notes inbox`, `pi-notes diagram compile`, `pi-notes mermaid render` |

## Install

| Mode | Command |
| --- | --- |
| Project install | `pi install -l git:github.com/joelhooks/pi-notes` |
| Global install | `pi install git:github.com/joelhooks/pi-notes` |
| One-off run | `pi -e git:github.com/joelhooks/pi-notes` |
| HTTPS fallback | `pi install https://github.com/joelhooks/pi-notes` |
| Local checkout | `pi install -l ./pi-notes` |

Project installs write to the current repo's `.pi/settings.json`. You can also add the package explicitly:

```json
{
  "packages": ["git:github.com/joelhooks/pi-notes"]
}
```

After installing or changing package refs, run `/reload` in Pi.

## Commands

### Pi slash commands

| Command | What it does |
| --- | --- |
| `/notes` | Open the local notes surface |
| `/notes status` | Show Document Host and bridge state |
| `/notes connect` | Repair/rebind the current session bridge and start the Document Host |
| `/notes open` | Start the Document Host if needed and print the local notes URL |
| `/notes inbox` | Read the latest saved Review Batch |
| `/notes check` | Validate the local Brain scaffold |

The extension auto-connects the session bridge on session start, but it starts the Document Host (`bun run dev` → `vite dev`) only when a page is requested with `/notes open`, `/notes connect` or `/notes brain`. Until then the status line reads `brain (open with /notes open)`. A host for the same cwd that answers is reused; its port is read from `.pi/notes-bridge/document-host.json`. Otherwise the Pi spawns its own host on a free port. There is no cross-Pi lock: two Pis opening the same cwd at the same moment can each start a host. A Pi only ever signals a host it spawned itself. If its own host stops answering while its process still runs, or never answered through a full startup wait, the next `/notes open` gives it about 3 s, then kills that host's process group and starts a new one. If a reused host stops answering, the Pi leaves it alone and spawns its own host on another free port. If its log file in `.pi/notes-bridge` can't be opened, the host is still spawned, with its output discarded.

Each host the extension starts gets its own vite cache and SvelteKit output, in a fresh dir under the cwd's `.pi/notes-bridge/host-state/` (`PI_NOTES_HOST_STATE_DIR`), or under the system temp dir when that isn't writable. So no two hosts share build state, even two for the same cwd. A later spawn deletes a state dir once the Pi that started it has been seen gone for at least 2 minutes (a `.dead-since` marker beside the dir records when), or at once if that Pi is gone and the dir is over 24 hours old. A dir whose Pi is still running is never deleted. A host exits within about 30 s of its Pi going away, so no running host loses its state.

A Pi started before this change keeps the old extension code loaded. If its Document Host was stopped from outside, the old code won't start a new one, so `/notes open` returns a URL with nothing behind it. Run `/reload` first, then `/notes open`.

### CLI

```bash
pi-notes brain check
pi-notes rig install /path/to/repo
pi-notes rig update /path/to/repo
pi-notes inbox
pi-notes diagram compile docs/diagrams/example.diagram
pi-notes mermaid render
```

## How It Works

```txt
Pi session
  ├─ pi-notes extension
  │   ├─ initializes BRAIN.md and .brain/ when missing
  │   ├─ starts the local Document Host on a free loopback port
  │   └─ starts a session bridge for Review Batches
  └─ browser at /notes
      ├─ renders .brain/**/*.{svx,mdfx} through mdsvex/Svelte
      ├─ lazy project components can read .brain/data/**
      └─ sends selected feedback back to the spawning Pi session
```

Package resources are advertised with the `pi` key:

```json
{
  "pi": {
    "extensions": ["./extensions/pi-notes/index.ts"],
    "skills": ["./skills"]
  }
}
```

The package uses an explicit `files` list so npm/git installs do not ship local receipts, `.pi/notes-*` scratch state, reference repos, or this repo's private `.brain/` content.

Check the payload:

```bash
npm pack --dry-run --json
```

## Brain Pages

Brain entries are `.svx` or `.mdfx` files under `.brain/`:

```txt
.brain/projects/my-project.mdfx
.brain/areas/my-area.svx
.brain/resources/my-reference.svx
.brain/archives/old-thing.svx
```

Routes strip the extension. If two files would share a route, the index lists one entry and the page names both files so you can rename or remove one:

```txt
/notes/projects/my-project
/notes/areas/my-area
/notes/resources/my-reference
```

Project entries can include a status:

```svx
---
status: active
---

# My Project
```

Allowed statuses: `active`, `queued`, `blocked`, `paused`, `done`, `archived`.

### MDFX components and diagnostics

`.svx` keeps the existing MDSvX pipeline. `.mdfx` checks the note before rendering: use registered PascalCase tags with quoted string props, Markdown children, and no Svelte scripts or expressions. Author MDFX in a trusted workspace; the compiler validates MDFX syntax, not arbitrary HTML.

A Svelte file such as `.brain/components/StatusBadge.svelte` registers `<StatusBadge />`. Add a sibling `StatusBadge.schema.ts` to check its props. Default-export the schema and import `Schema` from `mdfx/schema`, not the workspace's own Effect. The Document Host resolves MDFX imports from its own install only when the importer is a `.schema.ts` file. Schema helpers can be `.ts` or `.js` files under `.brain/components/` or `.brain/data/`. Their imports still resolve in the workspace. Put the `mdfx/schema` import in the schema file and pass `Schema` to a helper if needed. A local tag without a schema accepts string props; a same-name package tag keeps its package schema unless you supply a local schema.

```ts
import { Schema } from "mdfx/schema";

export default Schema.Struct({ label: Schema.String });
```

To opt into the rat-stack tag schemas, add the literal `mdfxRegistry` setting to `.brain/pipeline.config.ts` (or `.brain/pipeline.config.js`):

```ts
export default {
  mdfxRegistry: "mdfx/rat-stack",
};
```

This belongs with the Markdown pipeline because it changes what MDFX validates, not what Svelte components the workspace binds. `mdfx/rat-stack` is the only supported package registry. It includes `Ref` for links such as `<Ref target="#claim" />` to a block ending in `{#claim}`. A valid tag without a Svelte renderer shows a missing-component card in place; add a local component to render it.

The MDFX validator rejects braces in Markdown link titles and image alt text; use plain wording there. Code in the rendered `.mdfx` document has no syntax highlighting. Mermaid fences render as literal code; the legacy `.svx` diagram path is unchanged.

A diagnostics card means MDFX could not render the page. It shows the source and every diagnostic with its file, line, column, and code. Fix the source and reload the page. The index and other notes still work.

## Data-Backed Brain Notes

Use `.brain/data/` for large JSON-backed source material. Use `.brain/components/` for renderers. Keep Brain pages as narrative shells, not databases. Agents should load the bundled `brain-component-composition` skill before substantial Brain page, `.brain/data`, or `.brain/components` work.

Canonical shape:

```txt
.brain/projects/tweet-wall.svx
.brain/data/tweet-wall.json
.brain/components/TweetWall.svelte
```

Tiny `.svx` shell:

```svx
# Tweet Wall

This note reviews a large source-backed tweet archive without inlining it into MDSvX.

<TweetWall />
```

Project-local components in `.brain/components/**/*.svelte` are auto-imported by tag name. If the page already imports a component, pi-notes does not add a duplicate import. Components can import JSON from `.brain/data/**` with normal relative imports:

```svelte
<script lang="ts">
  import records from "../data/tweet-wall.json";
</script>
```

Performance rules:

- paginate or virtualize large lists
- lazy-load images and embeds near scroll/intersection
- use `preload="none"` for videos
- render raw source text with Svelte text interpolation like `{record.text}`, never `{@html record.text}`
- do not paste raw JSON/tweets/media dumps into `.svx`; raw `{}` source text can break MDSvX parsing

The Brain checker accepts:

```txt
.brain/**/*.{svx,mdfx}
.brain/data/**
.brain/components/**/*.{svelte,ts,js}
.brain/*.config.ts
.brain/*.config.js
```

See `examples/brain-data-backed-note/` and this repo's dogfood page at `.brain/projects/example-data-backed-note.svx`.

In `.svx`, standard components auto-import by tag name: `NoteCallout`, `StatusPill`, `SourceReference`, `ReviewReceipt`, `DiagramFrame`, plus review/support helpers. Project components with the same tag name override package defaults.

For a reusable provider plus child component scaffold, see `examples/brain-provider-variant-surface/`. It includes `BrainDataProvider`, `BrainSummaryCard`, `BrainReceiptList`, and explicit receipt variants. Use that shape when a Brain surface needs shared data, local UI actions, provenance metadata, and multiple workflow states.

## Feedback Loop

The browser sends a Review Batch to the same-origin SvelteKit API. Do not POST from the browser directly to `127.0.0.1`; HTTPS, tailnet, and phone browsers make that brittle. The Document Host saves an ingress receipt, forwards the batch server-side to the extension bridge, and the bridge sends it into the current Pi session as a user turn.

Receipts and traces live under ignored local state:

```txt
.pi/notes-inbox/
.pi/notes-bridge/events.jsonl
.pi/notes-bridge/receipts/
```

A successful browser POST means delivery to Pi. A handled batch should also get a session-written receipt.

## Diagrams

Author tiny DAG diagrams in:

```txt
docs/diagrams/*.diagram
```

Compile them to Excalidraw artifacts:

```bash
pi-notes diagram compile docs/diagrams/pi-notes-feedback-loop.diagram
```

Reference either artifact from a Brain page with a fenced single-path block:

````md
```txt
docs/diagrams/pi-notes-feedback-loop.diagram
```
````

The note renderer previews the existing artifact and shows stale/missing warnings. Page render does not mutate files.

Fenced Mermaid blocks render through a tldraw/Playwright harness into workspace-local SVGs:

````md
```mermaid width=520
flowchart LR
  Note --> Host --> Pi
```
````

Generated SVGs live in ignored local cache `.pi/notes-cache/diagrams/` and are served at `/diagrams/{hash}.svg`. Dev/build render them automatically; to render manually:

```bash
pi-notes mermaid render
pi-notes mermaid clean
```

Fresh machines may need one Playwright browser install first:

```bash
bunx playwright install chromium
```

## Templates and harness instructions

The default project scaffold lives in `templates/default/`. It installs missing Brain pages and appends managed instruction blocks to `AGENTS.md`, `CLAUDE.md`, and `.pi/APPEND_SYSTEM.md`.

```bash
pi-notes rig install /path/to/repo # create missing scaffold, preserve local files
pi-notes rig update /path/to/repo  # refresh managed pi-notes instruction blocks
```

`rig update` does not overwrite project-owned `.brain` pages or local components. It only refreshes managed instruction blocks and creates missing defaults.

Codex package coverage lives in `.codex-plugin/` and `hooks/`; Pi coverage lives in `extensions/pi-notes/`; Claude/Codex repo-file coverage comes from the managed template blocks.

## Development

```bash
bun install
bun run check
bun run brain:check
bun run build
npm pack --dry-run --json
```

Run the Document Host directly:

```bash
bun run dev
```

The extension normally starts the host itself with a free `PI_NOTES_PORT` and its own `PI_NOTES_HOST_STATE_DIR`. Without that variable, as here, the host uses the checkout's `.svelte-kit/` and `node_modules/.vite`.

## Limitations

- pi-notes is Pi-first. Other harnesses can read the files, but the bridge behavior is Pi-specific.
- The Document Host is local-only; it is not a public publishing service.
- Project-local Svelte components execute as local code. Review them like any other repo code.
- RPC mode may become the future transport, but the current bridge is intentionally in-process so feedback targets the spawning session.

## License

MIT
