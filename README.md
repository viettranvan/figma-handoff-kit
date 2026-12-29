# Figma Handoff Kit

Export Figma screens into developer-friendly design bundles: screenshots, SVG/PNG assets, JSON/Markdown specs, design tokens, font guides and component snippets.

Two export destinations are available in the Figma plugin:

- **Download ZIP** — no CLI, Node.js or local bridge required. Export a selection, page or file, then extract the archive into your project.
- **Save to project** — run the local CLI to write directly into a project folder and skip screens whose design and output files have not changed.

## Install the CLI (for Save to project)

Requires **Node.js 20 or later** on macOS, Windows or Linux. Python is not required.

On macOS/Linux (fixed user installation, available from 0.2.5):

```sh
npx --yes --package=figma-handoff-kit@latest figma-handoff setup
```

Add `export PATH="$HOME/.local/bin:$PATH"` **after nvm initialization** in your
shell profile (`~/.zshrc` on macOS), then open a new terminal:

```sh
figma-handoff plugin --open
figma-handoff start
```

On Windows, continue using `npm install -g figma-handoff-kit`; the fixed-user
installer currently supports macOS/Linux. Node >=20 is still required.

Choose a registered project, or **Add a new project** and enter its folder and output directory. The default output is `figma/exports`; for an ignored docs folder, choose `docs/figma`.

Optional registration from a repository root:

```sh
cd /path/to/project
figma-handoff init --output-dir docs/figma
figma-handoff start
```

To choose a different project from anywhere:

```sh
figma-handoff start --select
```

`figma-export` remains a compatibility alias for `figma-handoff`.

## Install the Figma plugin

The plugin is **not yet published to Figma Community**. For now, use Figma Desktop:

1. Run `figma-handoff plugin --open` to show setup instructions and open the installed plugin folder. No clone or build is needed.
2. Open an editable Design file in **Figma Desktop** (macOS/Windows). Choose **Plugins → Development → Import plugin from manifest…** and select the displayed `manifest.json`.
3. On macOS press **Cmd+Shift+G** in the file picker and paste the full path. On Windows paste it into **File name**. `figma-handoff plugin --path` prints just that path.
4. Run **Plugins → Development → Figma Handoff Kit**. Keep `manifest.json`, `code.js` and `ui.html` together.
5. Choose Download ZIP, or run `figma-handoff start`, choose your project and select Save to project.

Development import is once per computer and requires Desktop; the browser does not import local manifests. If you only have Can view, use an editable file/copy or ask for edit access. Organization plugin policy may require administrator approval. After updates, restart the bridge and reopen the plugin. Fixed-user installation keeps the manifest path stable when changing Node versions. Import again once when migrating from npm global.

Installing the CLI does not automatically install the Figma plugin. A Community installation link will be added after publication. Browser downloads and local-network access may behave differently across Figma Desktop and browsers; verify in your environment.

## Export a ZIP

1. Choose **Download ZIP** in the plugin (default).
2. Choose selected items, the current page, or every page in the file.
3. Select screenshot size: 1× for smaller files, 2× recommended, 3× for larger images.
4. Export. If the automatic download does not start, click **Download ZIP file**.
5. Extract into your project.

Every ZIP export renders the selected screens again. ZIP mode does not read local files, perform incremental skipping or generate the bridge's project-wide catalog/font summary. Screen-level component/font/token files are included. ZIP uses uncompressed storage and is assembled in memory; for large files export smaller selections or use the local bridge. A new ZIP contains the latest names; existing local folders are not synchronized or deleted.

## Save directly into a project

1. Run `figma-handoff start` on the **same computer** as Figma and leave the terminal open.
2. Choose **Save to project** in the plugin.
3. Copy the **Token** printed by `figma-handoff start` into the plugin's bridge token prompt when asked (remembered locally across restarts).
4. Check the displayed project and output directory before exporting.
5. Choose scope and image size, then export. Stop the bridge with Ctrl+C when finished.

The bridge listens on loopback port 3055 and requires the locally persisted Bearer token for project metadata and uploads. If busy, the CLI offers Stop or Exit; it never force-kills a listener automatically. If a browser blocks local access, allow local-network access or use Figma Desktop. The plugin includes Retry and copyable setup commands.

## Connect to a shared team export server (MCP)

Developers who only need to read already-exported specs and assets from a shared server do **not** need the Figma plugin or Python. Works on **macOS, Linux, and Windows** (Node.js 20+ and OpenSSH Client required; Windows 10/11 includes OpenSSH Client in *Settings → System → Optional features*):

### 1. Teammate onboarding (3 steps)

1. **Generate a key and test access:**

   ```sh
   # macOS / Linux / Windows (no global install needed)
   npx --yes --package=figma-handoff-kit@latest figma-handoff connect --host <SERVER_HOST> --port <PORT>

   # Or with a multi-device invite token from your team admin (auto-enrolls new laptops/VPS)
   npx --yes --package=figma-handoff-kit@latest figma-handoff connect --host <SERVER_HOST> --port <PORT> --token <INVITE_TOKEN>
   ```

   Pass `--user <name>` if your server uses an SSH username other than `figma-reader`. On first run, `connect`:
   - Creates a dedicated SSH key (`~/.ssh/figma_handoff_ed25519` on macOS/Linux, `%USERPROFILE%\.ssh\figma_handoff_ed25519` on Windows) unless you choose an existing one.
   - Prompts to save an SSH config alias (`figma-handoff-vps` by default, or pass `--write-ssh-config`). Saving the alias lets `figma-handoff browse` work later without re-typing `--host` and `--port`.
   - Probes the server's read-only `figma-handoff mcp` endpoint (`StrictHostKeyChecking=accept-new`). If your key is not approved yet:
     - With `--token` (or pasting an invite token when prompted), it enrolls this device automatically over the same SSH port and proceeds immediately.
     - Without a token, it highlights and copies your public key (`ssh-ed25519 ...`) to the clipboard and prints the exact command to re-run after manual approval.

2. **Approval (only if you did not use an invite token):** send your public key to your team admin so they can register it on the server with `figma-handoff readers add ...`, then re-run the printed `figma-handoff connect ...` command.

3. **Finish client configuration:** once authorized, select the AI clients to configure (`Claude Code`, `Codex CLI`, `Cursor`, `Antigravity`, or print JSON/TOML snippets for `VS Code`, `Windsurf`, `T3 Code`, etc.), then restart the AI client.

### 2. Available MCP tools

- `list_projects` — list mounted projects, exported documents, node counts, and design system/font availability.
- `list_tree` — browse or filter pages, sections, and frames (`project`, `document`, `query`, `nodeId`, `depth`, `limit`, `offset`).
- `list_canvas_bounds` — read exported frame/section bounds and standalone canvas layers (`project`, `document`, `scope`, `offset`).
- `get_flow_notes` — read `flow_notes.md` for a section or frame plus any ancestor section notes.
- `get_frame` — read a frame's `spec.md`, available files, optional compressed preview or original screenshot (`include_screenshot`: `false`, `"preview"`, or `"original"`), and optional JSON specs (`include_json: true`).
- `get_asset` — list entries from a frame's `assets_manifest.json` (omit `asset`), or read a specific exported asset by `filename` (e.g. `"assets/logo_1_2.svg"` or `"logo_1_2.svg"`) or `nodeId`. Returns raw UTF-8 markup for `.svg` files, or an MCP image payload for raster files (`.png`, `.jpg`, `.jpeg`, `.webp`, `.gif`) with `mode` (`"auto"`, `"preview"`, `"original"`) and optional `include_base64: true` when within the server size limit.
- `get_design_system` — query `DESIGN_SYSTEM_CATALOG.json` and `FONTS_SETUP.md`.
- `search_specs` — search text across `flow_notes.md` and `spec.md`.
- `list_srs` — list normalized SRS sections, version metadata, and summary descriptions for a project with `srsDir` / `--srs-dir` (`project`, `query`, `limit`, `offset`).
- `get_srs_section` — read a normalized SRS section markdown file, `INDEX.md`, or `COMMENTS.md` by id, filename, index number, or title substring (`project`, `section`, `max_chars`).
- `get_srs_asset` — read an embedded SRS diagram or image referenced in an SRS section from `assets/` (`project`, `asset`, `mode`, `include_base64`).
- `search_srs` — search text across normalized SRS sections, `INDEX.md`, and `COMMENTS.md` (`project`, `query`, `limit`).
- `list_figma_comments` — read all Figma threads and replies for a configured project, including resolved threads (`project`).

### 3. Visual browser (`figma-handoff browse`)

To visually browse screens, screenshots, flow notes, Node IDs, Design Systems, and mounted SRS docs in your browser over the same read-only SSH MCP tunnel (without SFTP or extra server ports):

```sh
# Uses the saved "figma-handoff-vps" alias if configured via connect
figma-handoff browse

# Or specify the server directly
figma-handoff browse --host <SERVER_HOST> --port <PORT>
```

Use **Canvas** to arrange exported screens by section, **Design System** to inspect shared components/tokens, and **SRS** (when `srsDir` or `--srs-dir` is mounted) to browse SRS sections, comments, and embedded diagrams. Screen positions in Canvas use their
exported bounds when available. Sections are packed in the viewer. Zoom with
Ctrl/Cmd + scroll, drag the background to pan, and double-click a screen for its
details. Drag a title to adjust the layout locally, or use **Reset layout** to
clear those adjustments.

The **Comments** tab fetches Figma discussions for the selected project. It shows all threads by default, with **Open** and **Resolved** filters. Use **Refresh** to fetch the latest discussions or **Open in Figma** to continue the conversation there.

On **Canvas**, turn **Comments** on or off in the toolbar. Filter by **Open**, **Resolved** or **All**, then search the sidebar to narrow both the list and the pins. Select a thread to focus its pin and region, or select a pin to read replies in the sidebar. Use **Show on Canvas** from the Comments tab for threads with a matching location. Threads outside the current export remain available in the Comments tab.

Browse and the MCP tool `list_figma_comments` read discussions directly from Figma. Refresh comments without running a design sync.

Enable Figma comments per project by setting `figmaFileKey` to the file or branch key in `mcp.json`. Use a Figma personal access token with the `file_comments:read` scope and access to the configured files.

```json
{
  "figmaTokenFile": "figma.token",
  "projects": {
    "web": { "dir": "./export", "figmaFileKey": "YOUR_FIGMA_FILE_KEY" }
  }
}
```

Store the token alone in the token file, with access restricted to the account running MCP or local Browse. Relative paths resolve from `mcp.json`. For local use, you can omit `figmaTokenFile` and set `FIGMA_API_KEY` in the process environment. Run `figma-handoff browse --config ./mcp.json` locally, or configure the MCP host for SSH Browse. Readers authorized for a project with `figmaFileKey` can read its discussions through the shared Figma credential.

### 4. Server admin setup & key management

1. Create an MCP config file (for example `/etc/figma-handoff/mcp.json`) mapping project names to export directories (and optional `srsDir` folders):

   ```json
   {
     "projects": [
       { "name": "web", "dir": "/srv/figma-exports/web/export", "srsDir": "/srv/figma-exports/web/srs" },
       { "name": "mobile", "dir": "/srv/figma-exports/mobile/export" }
     ]
   }
   ```

2. Ensure the dedicated read-only SSH user (e.g. `figma-reader`) has read access to each export directory and write access to the MCP preview cache directory (e.g. `/var/cache/figma-handoff-mcp/figma-reader`), with SSH configured for key-only auth and no shell/forwarding (`PermitTTY no`, `DisableForwarding yes`).
3. Manage reader keys and multi-device invite tokens safely with `figma-handoff readers` (always enforces `restrict` and a forced `figma-handoff mcp` command per reader key):

   ```sh
   # Recommended for teammates using multiple laptops/PCs/VPSs:
   sudo figma-handoff readers invite alice --scope all --max-uses 5
   figma-handoff readers invites
   sudo figma-handoff readers revoke-invite inv_1234abcd

   # Manual per-key management (supports <member> or <member>/<device>):
   figma-handoff readers add alice/laptop --scope all --key "ssh-ed25519 AAAA..."
   figma-handoff readers set-scope alice --scope web
   figma-handoff readers list
   figma-handoff readers revoke alice/old-vps   # or `revoke alice` for all devices + invites
   figma-handoff readers lint
   ```

   Running `sudo figma-handoff readers invite ...` automatically initializes the server's SSH enroll key (`/etc/figma-handoff/enroll.key`), adds a restricted `fhk-enroll:default` forced-command entry, and configures `/etc/sudoers.d/figma-handoff-enroll` (validated with `visudo -cf`) so new devices can self-enroll over the existing SSH port.
   Pass `--from <cidr-list>` to restrict source IPs, `--config /etc/figma-handoff/mcp.json`, and `--cache-dir <path>` as needed (or set defaults in `/etc/figma-handoff/readers.json`).

### 5. Troubleshooting SSH MCP connections

- **`Permission denied (publickey)` after sending your key:** confirm `--host`, `--port`, and `--user` (default `figma-reader`) match the server, and verify the admin added the exact `.pub` key (`~/.ssh/figma_handoff_ed25519.pub`) via `figma-handoff readers list`.
- **`Host key verification failed` in an AI client:** happens when manually pasting an MCP `ssh -T -o BatchMode=yes ...` snippet without accepting the server fingerprint first. Run `figma-handoff connect --host <SERVER_HOST> --port <PORT>` once (or connect interactively with `ssh -T -p <PORT> figma-reader@<SERVER_HOST>` and accept the host key).
- **Connection timed out or refused:** check that `<PORT>` is reachable from your network (firewall/security group or VPN/Tailscale).
- **Windows `ssh` / `ssh-keygen` not found:** enable *OpenSSH Client* in *Settings → System → Optional features*, then open a new terminal.

## Storage and incremental export

- Project registry: `~/.config/figma-export/projects.json` (outside your repositories).
- Export data: your selected project/output directory, not the npm installation directory or a cloud server.
- `export-manifest.json`: maps document/node IDs to stable folders, preserving paths after renames.
- `.export-checkpoint.json`: stores the screen design hash, per-property-group hashes (`groups`, for `snapshot_changed` diagnostics), and output file hashes.

An unchanged screen is skipped only if its output files remain intact. Missing/modified output triggers another export. **Re-export all** bypasses skipping within the selected scope. Section notes are uploaded separately. Existing legacy root configs remain supported. Keep manifests/checkpoints when reusing an output folder.

Shared library/style change detection still needs live Figma verification. Component usage counts in the local catalog retain cumulative behavior on repeated exports. When no Figma file key is available, document identity falls back to plugin data; duplicated documents may copy that identity.

## Help and updates

```sh
figma-handoff --help
figma-handoff init --help
figma-handoff start --help
figma-handoff setup
```

Restart the bridge and reload the development plugin after updating.

## Development

```sh
npm ci
npm test
npm pack --dry-run
npm install -g .
```

The Node bridge and plugin live in this repository. Legacy Python scripts are reference-only and excluded from the npm package. The plugin and CLI are distributed together in npm; update Figma Community separately when published.

Source and issues: https://github.com/viettranvan/figma-handoff-kit

Version 0.2.0 adds ZIP downloads, CLI sync, updated setup guidance and export fixes. See [CHANGELOG.md](CHANGELOG.md).

## Open a project in Figma Desktop (macOS, experimental)

```sh
figma-handoff open --url "https://www.figma.com/design/FILE_KEY/Design?node-id=1-2"
figma-handoff open
figma-handoff open --select
```

Stores the URL in the project's global registry, starts the bridge, and opens the file/section in Figma Desktop. The plugin must already be imported/installed. Quick Actions searches for Figma Handoff Kit and attempts to activate an exact accessible button/menu result. If the result cannot be identified, confirm it manually with Enter. No design is exported until you click Export in the plugin.

macOS may request Accessibility permission for the hosting terminal and Automation permission for System Events. File load speed, localization and Figma's accessibility structure can affect automatic plugin launch; this is not a supported Figma launch API. If it fails, launch the plugin manually. This command has not been verified end-to-end against Figma Desktop yet.

## Sync changes with one command

1. Run `figma-handoff start` in your registered project and leave this terminal open.
2. Open the updated plugin in the target Figma file, select **Save to project** and enable **Allow CLI sync/export**.
3. From another terminal inside the registered project, run `figma-handoff sync` (or `figma-handoff sync --select`).

Use `--css-warmup` with `sync` or `export` to prefetch native CSS during screenshot rendering. The bridge adds nine property hashes to existing matching checkpoints as it checks them. When comparable snapshots differ, inspect `changed_groups` to see which properties changed.

Sync sends one explicit request to the paired plugin. It exports all pages except Trash at 2× with incremental skipping, then prints checked/saved/skipped counts. The bridge and plugin must remain running. Permission is remembered locally for each file/project after the first explicit opt-in; disabling the checkbox revokes both the current pairing and remembered permission. Only one active document may pair with a bridge. A second sync is rejected while one is queued/running. Failed/disconnected syncs are reported; no export is triggered by merely opening the plugin. Ctrl+C only stops the CLI waiting, not a running Figma export. There is no default wall-clock timeout (large files may run for hours); set `FIGMA_EXPORT_TIMEOUT_MINUTES` (1–1440) only when a script must bound the wait. Automated protocol tests cover pairing, dispatch and completion; verify the real Figma workflow before publishing.


```sh
# Terminal 1 — leave running
cd /path/to/project
figma-handoff start

# Enable Allow CLI sync/export in the plugin, then use terminal 2 whenever needed
cd /path/to/project
figma-handoff sync
```

Sync uses the plugin's full export pipeline, not the REST API. It always checks all pages except Trash at 2×; the manual scope, screenshot size and Re-export all controls do not change CLI sync. It does not launch Figma, open files, install plugins, or duplicate designs. No PAT, sudo, Accessibility or Automation permission is needed for this connected-plugin workflow. Keep the computer awake and Figma, plugin and bridge running.

Sync updates new/changed screens and recreates missing or modified outputs. It does **not** remove local folders when screens are deleted in Figma. An enabled plugin may still finish an export after you disable pairing or stop the CLI.

## Permissions and troubleshooting

- **Can view on the original file:** this Design plugin needs permission to run in the file. Ask for edit access, have the designer export, or duplicate into your Drafts if the owner permits copying. A copy does not receive later changes from the original automatically.
- **Cannot reach bridge:** run `figma-handoff start` on the same computer, check port 3055 and local-network permissions, then Retry in the plugin.
- **Enable CLI sync first:** choose Save to project, verify the destination and enable Allow CLI sync/export. Enable once per file/project; the updated plugin remembers permission locally and reconnects after restart.
- **Different project:** stop the old bridge, run `figma-handoff start --select` and select the intended project. Reconnect the plugin before enabling sync.
- **Already paired/running:** only one plugin session and one sync job are supported per bridge. Disable pairing in the other plugin, or restart the bridge if that session is unavailable.
- **Plugin disconnected / timeout:** inspect Figma and its export log before retrying. Ctrl+C does not cancel the Figma export. Restart the bridge if an abandoned job blocks future requests.
- **Digest error or older behavior:** update the npm package, restart the bridge and reload the updated plugin. Update both parts together.
- **ZIP too large:** export a smaller selection or save through the bridge. ZIP assembly uses memory.

## Release and privacy

The plugin sends design data to the local loopback bridge only when Save to project is selected. ZIP mode assembles the archive inside the plugin UI. This project has no hosted upload service or telemetry. Exported designs and the project registry remain on your computer; take care when sharing export folders.

The npm package includes the CLI and plugin source. Figma Community distributes the plugin separately; npm installation does not register it with Figma. For release instructions, the Community description and manual validation checklist, see [PUBLISHING.md](PUBLISHING.md).


### Variant metadata recovery

If Figma throws while reading variant properties, the exporter tries the main component's name (not a renamed instance). It removes leading `=` characters and accepts only unique, nonempty `Property=Value` pairs. Recovered metadata is marked `variantMetadataSource: "normalized-name"`, with original/normalized names and the original `variantWarning`. For one unassigned value, the exporter can infer a missing key only if all other sibling components have a consistent, fully named schema, exactly one key is missing, and the result does not duplicate a sibling combination. Such results use `variantMetadataSource: "sibling-schema"`. If siblings only define Compare, `=Compare=Off, Nobody started` preserves Compare and stores Nobody started in `unassignedVariantLabels`, with `variantMetadataSource: "partial-name"`; the exporter does not invent State. This does not repair or rename anything in Figma. Re-export affected screens with Re-export all to refresh existing checkpoints after upgrading.


### Quick import: manifest discovery

Use `figma-handoff plugin --open` to open the installed plugin folder and display import instructions, or `figma-handoff plugin --path` for the absolute manifest path. The CLI resolves the path relative to its own installed module, not the current project or a hardcoded npm root; this also works with Node version managers.

On macOS, copy the path with `figma-handoff plugin --path | pbcopy`. In Figma Desktop choose Plugins → Development → Import plugin from manifest, press Cmd+Shift+G, paste the path and select it. On Windows, paste the path into the file picker's File name field. Import is a manual Figma registration step; the CLI does not bypass it or request Accessibility access.

Keep using the files in the installed package rather than copying only manifest.json: code.js and ui.html must remain beside it. Updating that installation updates those files; restart the plugin and bridge. With npm global, switching Node installations can change the path. The fixed-user installation keeps the path stable. A future Community release removes this local import step. The plugin command is available from npm 0.2.2.

`figma-handoff serve` remains available as a compatibility alias for `figma-handoff start`.

### Everyday commands

```sh
figma-handoff start           # Start bridge; select or add a project
figma-handoff start --select  # Choose another project
figma-handoff plugin         # Show import instructions
figma-handoff plugin --open  # Open the plugin folder
figma-handoff plugin --path  # Print only the manifest path
figma-handoff sync           # Export once from Figma; requires CLI sync opt-in
figma-handoff help start     # Help for a command
figma-handoff --version      # Installed package version
```

Sync is one-way from Figma to local files, not a continuous watcher; it does not
delete obsolete export folders. `init` is optional for interactive onboarding:
`start` can register a project. `open` is an experimental macOS-only shortcut
that starts the bridge and opens Figma. Keep the terminal open; Ctrl+C stops it.

### Migrating from the scoped package

Stop the bridge before switching:

```sh
npm uninstall -g @viettran210/figma-handoff-kit
npm install -g figma-handoff-kit
figma-handoff plugin --open
```

Import the new manifest path in Figma Desktop, then reopen the plugin and run
`figma-handoff start`. Existing project registration and exported files are
preserved. The old package does not automatically upgrade to the new name.

### Named Figma colors and typography

`design_tokens.json` keeps resolved CSS color/typography inventories and adds
`namedTokens`, keyed by `style:<id>` or `variable:<id>`. Entries retain original
names, keys and source IDs. Paint styles include paints; Text Styles include
font metrics. Variables include collection ID and original values by mode,
including alias IDs. Aliases are expanded across source modes with cycle and
missing-variable diagnostics. This catalogs encountered bindings and their
dependencies, rather than every unused token in the design system.

`spec.json` adds `tokenReferences` to nodes: property, token ID, optional text
range (`start` inclusive / `end` exclusive), and variable `resolvedValue` for that
consumer. CSS and typography remain the resolved visual values, including local
overrides. Use references to identify source styles; do not infer identity from
matching hex values. Several names may intentionally share a color or font size.
Mixed text styles/fills are inspected per range even with identical font metrics.
Unavailable styles/variables retain references and `tokenWarnings` without
stopping export. Raw unbound values do not receive invented names.

The extractor checkpoint version changes to refresh existing exports once.
After future library token changes, use Re-export all if a screen is skipped.

### CSS extraction fidelity

Font weights prefer Figma numeric values, then native CSS, then a shared style-name
fallback (including Semi Bold = 600). Text fills set glyph color without adding a
background. Fill sizing uses the parent auto-layout axis: remaining-space growth
on the main axis and stretch on the cross axis; absolute children do not flex.

Gradient CSS is retained from Figma rather than regenerated with a fixed angle.
`spec.json` also retains visible gradient paints as `gradientFills`, including
transforms and stops. If native gradient CSS is unavailable, `cssWarnings` explains
that the gradient needs the original metadata/screenshot or an exported asset.
The exporter does not claim a guessed gradient is accurate.

### Image sources and rich text

Original image files retain their detected format (PNG/JPEG/GIF/WebP, otherwise
`.bin`). `spec.json.imageFills` records each visible image paint, original hash,
scale mode, crop transform, rotation, opacity/filters when supplied by Figma,
source image size and node size. Assets are original bytes: apply those paint
settings to reproduce the crop; source dimensions are not the node dimensions.
`assetImage` remains a compatibility pointer to the first available source;
use `imageFills` for nodes with multiple image paints. Missing source data gets
a per-fill warning. This does not bake the crop into a new image.

Typography lineHeight/letterSpacing now retain `{unit, value}` (or `{unit: AUTO}`
for automatic line height), rather than ambiguous numbers. Typography inventory
keys encode the full record; readers should use record fields rather than parse
keys. Text nodes always include `textRuns`, retaining fills, decoration, case,
style IDs and font metrics for each range, including direct unbound colors.

Font guides use encountered family names and normal/italic variants. They do not
assume private fonts exist on Google Fonts. `googleFontUrl` is null; the optional
`googleFontsCandidateUrl` must be verified before use. Supply licensed font files
or a verified stylesheet. The suggested stack ends with sans-serif and includes
no invented default family. Consumers of the previous typography/font-guide
schema need to handle these richer fields.

### Exporting one Figma file to two projects

Register A and B separately and keep their output directories separate. The same
Figma document can be exported to both; each destination owns its manifest and
checkpoints. Stop the bridge for A, then start B and review the destination shown
in the plugin. If the project changed since the last health check, export asks
you to review the new destination and click again.

Do not copy an export manifest from A into a newly registered B: it belongs to
A's project ID. A change-check error now reports the actual bridge rejection.
`Project changed` means the plugin/request targets a different project;
`Output belongs to another project` means the output manifest belongs to another
registration. Use a fresh output folder for an independent B export; preserve the
old folder rather than deleting or editing its manifest to bypass the check.

### Stroke, component properties and SVG metadata

`spec.json.stroke` retains every stroke paint (including visibility), alignment,
weight/side weights, dash pattern, cap, join and miter limit. Native border CSS
wins. The CSS fallback only maps one solid inside stroke on box-like nodes;
complex strokes retain their metadata and a warning instead of becoming black
or a guessed dashed border. SVG/rendered assets remain the visual reference.

Component instances export official `componentProperties` and
`componentPropertyDefinitions` with full property names (including # IDs),
types, values, defaults and preferred swaps where available. Node-level
`componentPropertyReferences` retain links to those definitions. `inferredTextProps`
records layer-name guesses separately, retaining multiple text layers. Nested
instances keep their own properties. Missing getters produce warnings.
`sampleUsages.props` now means official Figma properties; the previous
`extractedProps` guesses are replaced by `inferredTextProps`. Recommended usage
requires mapping the Figma component to the verified code API, rather than
assuming a Figma property name is a valid React/Vue prop.

Named variables recursively include aliases from all source modes. Collection
names/modes/default mode IDs are included when available. Cycles and unavailable
variables are recorded; alias traversal is capped at 64 levels and warns on
truncation. Consumer values still resolve via Figma for the actual node.
SVG assets retain `sourceChildren`: source-only metadata with tokens, typography
and component properties inside the SVG. These children are not additional DOM
or assets to render. Export remains limited to visible nodes in the selected
scope and their variable dependencies, not the entire unused library.

## Fixed user installation and migration (0.2.5+)

- Package: `~/.local/share/figma-handoff-kit/node_modules/figma-handoff-kit/`
- CLI launchers: `~/.local/bin/figma-handoff`, `~/.local/bin/figma-export`
- Manifest: the package path above plus `figma-exporter-plugin/manifest.json`
- Update: stop the bridge, close the plugin, run `figma-handoff setup`, then restart.

Setup uses a per-command npm prefix; it does not change npm configuration, nvm,
shell profiles or system directories, and does not require sudo. Its launchers
use `node` from PATH, so active Node must be >=20. Setup does not install Node.
It downloads a published release; a local development version newer than npm
latest is not downgraded. Existing unrelated launchers are never overwritten.

For an existing global install: run `figma-handoff setup` from 0.2.5+, add the PATH
line after nvm initialization, open a new terminal and check `which figma-handoff`.
It should point to `~/.local/bin/figma-handoff`. Re-import the fixed manifest once
in Figma Desktop. After verifying the new CLI, optionally remove the old global
copy with `npm uninstall -g figma-handoff-kit` under each nvm version that has it.
Project registry and exports are separate and are not removed during migration.
Do not delete the fixed installation while its manifest is imported in Figma.

The setup command requires 0.2.5 or newer. Older npm-global installations can
bootstrap with the npx command above after 0.2.5 becomes available on npm.

## Registered projects

```sh
figma-handoff projects
figma-handoff projects remove
figma-handoff projects remove /path/to/project
```

### Daily Figma sync preferences

Run `figma-handoff projects daily` in a terminal. Use Space to toggle each
project and Enter to save. Clear all selections to disable all projects.
For scripts, use `figma-handoff projects daily on sap-phase2` or
`figma-handoff projects daily off sap-phase2`. Use an absolute project path
when names overlap. Run `figma-handoff projects` to see all preferences.

The registry field `figmaDailySync` defaults to false. Setting this only records preferences. Manual sync and SRS are unaffected.

```sh
figma-handoff sync --daily --dry-run
figma-handoff sync --daily
```

Daily mode runs one batch on Linux with Node 22+. Invoke it from a timer
as the desktop user to schedule it. No timer is installed automatically.
The preview lists enabled project paths and account IDs without starting
Desktop. An empty list exits successfully. Each enabled project needs a
registered Figma URL and account. The CLI keeps Desktop open, checks the
account before each export and uses the same recovery as `auth recover`.
An explicit login error triggers one recovery and retry. Failed authentication
stops the batch. Other export errors are reported after processing the
remaining projects. A second daily run for the same Linux user is rejected
while one is active. Set FIGMA_EXPORT_TIMEOUT_MINUTES to bound each export.


The list shows each project root and export directory. Remove opens a picker
(or uses the supplied root) and asks for confirmation in an interactive terminal.
It only removes the registration: export files and the project folder remain.
A project whose directory has disappeared can still be removed from the list.

Stop the selected project's bridge before removal. The CLI checks the active
port (`FIGMA_EXPORT_PORT`, default 3055) again after confirmation; bridges on
other ports must also be stopped manually. Removing a project does not kill
processes. Other registrations remain available.

Removed registrations are retained internally to suppress automatic legacy-config
imports and preserve identity if you explicitly add the same project again.
Legacy `figma-export.config.json` stays on disk, but `start`/`open` cannot silently
re-register it. To restore the registration, run `figma-handoff init` in that
project, or explicitly add it in the project picker. This avoids breaking existing
export manifests by assigning a new project ID during re-registration.

When the plugin opens, it checks the local bridge. A compatible connected bridge
automatically selects Save to project; otherwise ZIP remains selected. Installing
the package alone cannot be detected by the plugin: run `figma-handoff start`.
An explicit destination choice is respected, including when the bridge reconnects.
The single Allow CLI sync/export checkbox remains off until enabled explicitly.
This permission is remembered per file/project on this device after the first explicit opt-in; uncheck to revoke it.

## Export a section from a Figma URL (local development)

Import the updated local plugin once and enable **Allow CLI sync/export** in the
correct file/project once. The plugin remembers permission on this device. Then:

```sh
figma-handoff export "https://www.figma.com/design/FILE/Design?node-id=1-2" --force --scale 2
```

### Export for Android and iOS

Choose **Export platform** in the plugin or pass `--platform` to `export` or `sync`.

```sh
figma-handoff export "https://www.figma.com/design/FILE/Design?node-id=1-2" --platform android
figma-handoff export "https://www.figma.com/design/FILE/Design?node-id=1-2" --platform ios
figma-handoff sync --platform mobile
```

- `web` is the default and uses the existing output location and format.
- `android`, `ios`, and `mobile` (both) skip Figma native CSS lookups and export screenshots, SVG/raster assets, layout, text runs, component metadata and design tokens without HTML snippets or node CSS.
- `all` includes web output and mobile handoff metadata in one bundle.

Each non-web profile uses its own document folder and change checkpoint. In
`mobile_handoff.json`, target units describe the expected implementation units.
Bounds and typography retain Figma design values. Screenshot scale controls
pixel density only. Assets are SVG or raster source files for native import or
conversion. Project exports from the CLI require an updated bridge and plugin.


The CLI reuses a compatible bridge for the current project or starts one for the
command. If no matching plugin is connected, it waits for the authorized plugin to reconnect.
Only `--foreground` opens the file in Figma Desktop and requests the plugin
through the native Development menu (Quick Actions fallback) on macOS. Grant Accessibility to
the terminal/app hosting the CLI and Automation access to System Events for this
step. Opening a URL alone does not launch a development plugin. If launch cannot
be automated, run Figma Handoff Kit manually; the CLI waits up to 90 seconds for
an actual handshake. Other platforms can use an already-connected plugin.

The plugin automatically selects Save to project unless you explicitly chose ZIP.
It restores permission only for a remembered file/project, then reconnects without
another checkbox click. Scope, scale and force come from the command, with no UI
option selection required. A CLI-created bridge stops when the command ends;
a bridge already running remains open. Keep Figma/plugin open during export.

Figma may not expose `fileKey` to development plugins. On the first URL export,
verify the open paired file and add `--paired-file`. This records your confirmed
URL-to-local-document mapping in the local project registry; subsequent exports
of that same URL/file can omit the flag. A different URL or document needs a fresh
confirmation. This mapping is user-confirmed, not a Figma-verified file key. Known
mismatched file keys are always rejected. Unchecking CLI permission still blocks
export even when a URL mapping exists.

Only one job runs at a time. A delayed heartbeat during an active job does not
immediately abort the CLI; there is no default overall job timeout (optional
`FIGMA_EXPORT_TIMEOUT_MINUTES`). Completion messages retry after transient
connection failures. Ctrl+C stops waiting and any bridge owned by that command;
an export already running inside Figma may continue.
The existing sync command continues to export all pages. These changes require
the updated CLI and local plugin and have not been published to npm.

URL export uses strict background mode by default: it never opens a Figma file,
activates Figma, invokes native menus or sends keyboard input. It reuses the
connected plugin, or waits for a previously authorized plugin to reconnect to the
bridge. If no plugin is running, open it yourself or explicitly use
`--foreground` to allow automatic Desktop/plugin launch. `open -g` and native AX
menu actions are not sufficient to guarantee that Figma preserves focus, so they
are not used in background mode. Target lookup waits up to 30 seconds for loading.

To save per-screen phase timings, add `--profile /path/to/profile.json` to URL
export. Timings are elapsed wall-clock milliseconds, not CPU time. Main phases
(snapshot/check, screenshot render/encode, extraction, serialization and upload
acknowledgment) are sequential. CSS wait, token extraction, asset render/read and
asset encode are nested within extraction; do not add them to extraction again.
CSS wait measures time on the critical path, not summed prefetched API time.
Upload acknowledgment includes IPC, UI JSON encoding, HTTP and bridge file writes.
Profiles also record actual consumer-variable resolutions and per-node cache hits.

### Publish Phase 2 SRS batches from Power Automate

The optional SRS worker uses Python 3.10+ and Pillow 9.1+ on Linux. Start
with an existing normalized project containing `srs/manifest.json` and
`figma/exports/export-manifest.json`. The project root defaults to the
current directory. No SharePoint credentials are needed by this worker.

```sh
cd /srv/figma-exports/sap-phase2
figma-handoff srs status
figma-handoff srs sync --incoming /srv/srsdrop/incoming --as-user srsdrop --dry-run
figma-handoff srs sync --incoming /srv/srsdrop/incoming --as-user srsdrop
```

Without `--as-user`, the current user reads the inbox (default
`<root>/incoming`). With it, only the receiver runs via noninteractive
sudo as the SFTP account. The worker expects the existing Power Automate
flow to send a full Markdown snapshot with flat filenames of the form
`<run>_<count>_Shared Documents~SRS~Phase_2~07_Membership_and_Keys~SIT_SRS_UC_MEM_01_v0.10.md`.
Count includes archived files. The worker waits for all files and 25 seconds
of inactivity. A count of 500 or more is rejected to avoid truncated listings.

Schedule the last command with a systemd oneshot and timer (e.g. every two
minutes). Set WorkingDirectory to the project root or pass `--root`.
The scheduler and Power Automate flow are configured separately. Status
reports the last processed batch, not the remote flow's health.

The receiver excludes Archive and 00_My Keys, and removes older matching
batches after three days. A dry run skips cleanup and rebuilds even a
previously processed batch. Duplicate or missing UCs and missing Figma
screenshots block publication. After refreshing Figma, retry a failed batch
with the same command. Unchanged inputs skip generation. Successful updates
exchange directories atomically on Linux (same filesystem required) and
retain three prior releases under `sync/backup-*`. Reserve `sync/` for
worker state and backups. The current naming convention and node mapping
are specific to the SIT Phase 2 SRS.

### Figma Desktop authentication on Linux

Use Node 22+ with figma-linux-next and local CDP enabled (default port 9222).
Run as the desktop user in the graphical session.

```sh
figma-handoff auth status --json
figma-handoff auth recover --timeout 120
figma-handoff auth status --account maren
```

The expected ID defaults to the single account across registered projects.
Use a numeric ID or an unambiguous registered label if there are multiple.
Status reads open Desktop pages without starting Figma. Exit 0 means
`signed_in` for that ID. Other results include `unavailable`, `unknown`,
`logged_out` and `wrong_account`. Loaded pages can be stale after server-side
revocation. This probe does not check Firefox sessions or file permissions.

Recovery starts Desktop if CDP is unavailable, tries the English browser
sign-in button once and waits for Desktop to show the expected account.
Without the optional helper, complete browser prompts manually. The command does not
switch accounts, enter credentials, run exports or schedule jobs.

#### Optional Firefox assistance for a dedicated X11 desktop

Place `firefox-auth.json` beside the project registry to opt in. Example
values below need to match your registered ID, exact account email and
screen layout. The address box is the pixel rectangle (left, top, right,
bottom) containing the start of the Firefox address. Remove the file to
disable assistance.

```json
{"userId":"123","email":"name@example.org","display":":1","addressBox":[310,75,540,109]}
```

Requires Python Pillow, xdotool and Tesseract English. The helper reads
screen pixels in memory and controls the mouse after a Desktop login request.
Use only on a trusted dedicated display. It targets the English Figma account
chooser and Firefox System Handler prompt on the tested 1405×903 layout.
UI, scaling or focus changes can prevent recovery or misdirect clicks.
It leaves permanent protocol permissions unchanged. MFA, expired Firefox
sessions and unexpected prompts require manual attention.

### Sync retries

Manual and daily sync rediscover stale plugin contexts before restarting.
Transient launch, bridge and terminal plugin errors allow up to three retries
after 5, 15 and 30 seconds. A login error can trigger one Desktop recovery
within that budget on Linux with a configured account. Background and
`--no-auto` runs do not initiate browser recovery.

After dispatch, a failed status request retries the same job. A lost start
response, changed job ID or local timeout does not resubmit the export:
the plugin may still be running. A missing heartbeat alone is tolerated for
running jobs. Use `FIGMA_EXPORT_TIMEOUT_MINUTES` to bound the wait.

### Multiple SRS sets on one Figma export

Register the Figma file once for daily sync. In the MCP JSON config, give each
phase its own page IDs and optional normalized SRS directory. Relative paths
resolve from the config file. For example:

```json
{
  "projects": [{
    "name": "scb",
    "dir": "./scb/export",
    "srsDir": "./scb/srs",
    "sharedPageIds": ["666:1164"],
    "phases": {
      "phase-1": { "pageIds": ["662:1485"], "srsDir": "./scb/srs" },
      "phase-2": { "pageIds": ["12652:277577"] }
    }
  }]
}
```

Use `list_projects` to discover mappings. Pass `{"project":"scb","phase":"phase-2"}`
to `list_tree` or `list_srs`. Tree, bounds, frames, assets, flow notes, spec
search and all SRS tools accept an explicit phase. Shared pages are included
in every phase. Design system and comments remain file-wide. Without a phase
the full export and top-level SRS remain available. This is a query filter,
not an access control boundary.

A phase without its own SRS returns `hasSrs: false` from `list_srs`.
Once its documents are ready, add the phase's `srsDir` pointing to an
existing normalized directory and reconnect MCP. No Figma re-export is needed.

### Resolve a phase from a Figma node

For projects with phase mappings, pass a node ID (`123:456` or `123-456`)
or a Figma design URL with `node-id`. URLs require a matching project
`figmaFileKey`. Use `path_or_id` for frame, asset and notes tools. These
tools and `list_tree` return the inferred phase when the target is unique.

Pass `nodeId` to each SRS tool, `search_specs` or `list_canvas_bounds`
to select a phase. For example, `list_srs({"project":"scb","nodeId":"12652:277577"})`
selects Phase 2. These calls are stateless. Shared, unknown or ambiguous
nodes require an explicit phase. An explicit `phase` overrides inference.
A mapped phase without SRS never inherits the project's default documents.
