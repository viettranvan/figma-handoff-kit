# Changelog

## 0.2.17

- Add automatic retry for manual `sync` and `sync --daily` (`bin/sync-retry.js`): recover lost CDP plugin contexts, retry transient launch and bridge errors with `5s → 15s → 30s` backoff, avoid duplicate `/sync/start` dispatches when an export may still be running, and fail fast on configuration or permission errors.
- Add multi-SRS phase mappings and page filtering (`phases`, `sharedPageIds`, optional `phase` parameter) across MCP tools (`bin/mcp-store.js`, `bin/mcp.js`) so shared Figma exports can separate phases and SRS sets cleanly.
- Auto-detect phase from Figma `nodeId` or design URL (`figmaFileKey` validated) across MCP frame, spec, canvas bounds, and SRS tools, requiring explicit `phase` for shared or ambiguous nodes and never falling back to default SRS when a mapped phase has none.

## 0.2.16

- Select projects with `projects daily` and run sequential Figma exports with `sync --daily`. Preview the selection with `--dry-run`.
- Add `auth status` and `auth recover` for Figma Linux Desktop with optional Firefox assistance on X11.
- Check the expected account before each daily export, retry login failures once and prevent concurrent daily batches.

## 0.2.15

- Add `srs status` and `srs sync` for SIT Phase 2 SharePoint batches delivered over SFTP.
- Verify Markdown and Figma screenshots before atomic publication on Linux. Support dry runs, unchanged batch detection and three backups.

## 0.2.14

- Add read-only Figma discussions through `list_figma_comments` and the Browse Comments tab.
- Show comment pins and regions on Canvas with a searchable sidebar, Open/Resolved/All filters and a visibility toggle.
- Record nine snapshot property groups in checkpoints and report `changed_groups` for comparable cache misses.
- Add optional CSS prefetching during screenshot rendering with `--css-warmup`.

- Remove the default 15-minute CLI wait on `sync`/`export`; wait until the job finishes, errors, or the plugin disconnects. Optional `FIGMA_EXPORT_TIMEOUT_MINUTES` (1–1440) remains for CI bounds so long VPS exports are not cut mid-run.

## 0.2.13

- Improve SRS and Markdown table readability in `figma-handoff browse` (`bin/browse-ui.html`) by switching `.markdown` prose wrapping from `overflow-wrap: anywhere` to normal word wrapping (`overflow-wrap: break-word`), keeping code/ID tokens (`srs-code-cell`) unbroken, giving wide prose columns (`srs-prose-cell`) a comfortable `320px` minimum inside `.markdown-table-scroll`, and adding subtle row striping.
- Add collapsible/expandable navigation to both the Figma tree sidebar (`68px` compact rail with icon, short label, instant hover tooltip, and `[` keyboard shortcut) and the SRS/Design System navigation panels (`#btn-srs-nav`, `#btn-ds-nav`) using border-straddling `<` / `>` toggles (`32×36px`) and crisp SVG tree disclosure chevrons.
- Improve visual hierarchy in SRS & Design System views by pairing a flat, recessed TOC rail (formatted micro-codes + Title Case section names) with an elevated reading card (`--reader-surface`).

## 0.2.12

- Add `srsDir` project config and `--srs-dir` CLI support across `figma-handoff mcp` and `figma-handoff browse` (`bin/mcp-store.js`, `bin/mcp.js`, `bin/browse.js`, `bin/help.js`), exposing `hasSrs` and `srs` metadata in `list_projects`.
- Add 4 read-only SRS MCP tools: `list_srs`, `get_srs_section`, `get_srs_asset`, and `search_srs` to browse normalized SRS sections, `INDEX.md`, `COMMENTS.md`, full-text search matches, and embedded `assets/` diagrams.
- Add authenticated `/api/srs`, `/api/srs/section`, `/api/srs/search`, and `/api/srs/asset` endpoints plus the **SRS** tab in `figma-handoff browse` (`bin/browse-ui.html`) with rendered/raw Markdown, sanitized HTML tables, authenticated diagram hydration with lightbox zoom, `COMMENTS.md` access, and **Copy AI Prompt**.

## 0.2.11

- Support multi-device SSH reader entries (`<member>/<device>`, e.g. `alice/laptop`, `alice/vps`) alongside legacy single-device names in `bin/readers.js`, with member-wide or per-device `set-scope` and `revoke`.
- Add member-level invite tokens (`figma-handoff readers invite`, `invites`, `revoke-invite`, `setup-enroll`, `enroll-stdio`) with configurable `--max-uses` (default `5`), atomic lock-protected usage tracking, idempotent re-enrollment, and automatic sudoers validation via `visudo -cf`.
- Add `--token` and `--device` support (plus interactive token prompt on unauthorized probes) to `figma-handoff connect` (`bin/connect.js`) so new devices and VPSs self-enroll over the existing SSH port without manual key approval.

## 0.2.10

- Guard `.visible` and `.children` reads against stale or missing Figma instance sublayers (`figma-exporter-plugin/code.js`), attempting live recovery via `figma.getNodeByIdAsync` before skipping and recording missing sublayers in `spec.json` (`skippedNodeWarnings`) and `spec.md`.
- Improve Linux/CDP plugin launch reliability (`bin/open-figma.js`) by focusing `input.focus-target`, spacing out cold-start retries, and re-checking plugin presence before every Quick Actions step to prevent double-launching over an opening plugin.
- Extend active job `/sync/pair` grace window in `bin/bridge.js` from 10s to 30s while a sync/export job is queued or running.

## 0.2.9

- Add the `get_asset` MCP tool (`bin/mcp.js`, `bin/mcp-store.js`) to list `assets_manifest.json` entries and read exported SVG markup or raster image assets within strict per-frame `assets/` path boundaries.
- Add `list_canvas_bounds` MCP support and Canvas section boundaries, standalone canvas layers, light/dark canvas background toggle, and markdown table layout improvements in `figma-handoff browse`.
- Persist the local bridge Bearer token across restarts, support Linux/CDP Figma launch and saved account switching (`--url`, `--account`) in `init`, `start`, and `open`, and reconcile deleted/moved screens and section replacements cleanly.
- Ignore whole-frame canvas translation during incremental change checks, persist excluded page selections (including Trash/Archived/separator pages by default), and restrict plugin `manifest.json` network access to `http://localhost:3055`.
- Expand `README.md` with step-by-step teammate SSH MCP onboarding, all 8 MCP tools (`get_asset` included), server admin setup, and connection troubleshooting.

## 0.2.8

- Add a read-only browser explorer for local exports and SSH MCP, with screens, specs, flow notes and design systems.
- Add an interactive Canvas with section layouts, viewport-based preview loading and light/dark backgrounds.
- Improve SSH connection setup and reader management.

## 0.2.7

- Add read-only MCP stdio server (`figma-handoff mcp`) with `list_projects`, `list_tree`, `get_flow_notes`, `get_frame`, `get_design_system`, and `search_specs`, plus preview screenshot caching and bounded stdin line buffering.
- Add `figma-handoff connect` to help team members generate/select a dedicated SSH key, test read-only MCP access against a shared export server, and configure Claude Code or Codex CLI.
- Add `figma-handoff readers` (`list`, `add`, `set-scope`, `revoke`, `lint`) for strict SSH public key validation and forced `restrict,command=...` management.
- Harden the local HTTP bridge (`127.0.0.1:3055`) with a per-session random Bearer token, strict `Host` and Figma `Origin` checks, `application/json` enforcement, and minimal unauthenticated `/health` responses; update the Figma plugin UI to authenticate with the bridge token.

## 0.2.6

- Add Android, iOS, mobile and combined web/native handoff profiles. Native-only exports skip Figma CSS lookups and write to separate profile folders.
- Keep export controls and feedback visible in a fixed footer, show scope counts before export, and surface CLI readiness and recovery separately from bridge health.

- Diagnose SVG cache eligibility, accept exact float32 full-circle angles, and reuse safe circle renders with bounded per-export caches.
- Cache original image bytes/size by image hash without sharing consumer crop/transform metadata.

- Cache shared component definitions/descriptions for each export while retaining instance overrides; profile component work, metadata reads and cache hits.

- Cache successful variable resolution per consumer node and prefer the Figma base64 API.
- Add per-screen phase timings and token cache counters, saved with export --profile.

- Prefetch up to four node CSS reads while preserving ordered extraction/rendering; cache repeated style reads per screen without sharing consumer variable resolutions.
- Add bounded target-loading retries and strict background export: automatic Desktop/plugin launch now requires explicit --foreground.

- Add local CLI export by Figma URL with file identity validation, explicit node targeting, scale and force options.

- Prefer Save to project when the plugin discovers a compatible local bridge, respecting explicit destination choices.
- Use one Allow CLI sync/export checkbox; remember explicit permission per file/project on the device and reconnect automatically.
- Prepare bridge and request Figma Desktop/plugin launch from URL export; wait for actual pairing before dispatch.
- Remember explicitly confirmed URL/document mappings when Figma does not expose fileKey.
- Retry completion delivery, tolerate delayed active-job heartbeats, and correct CLI-force skipped counts.

## 0.2.5

- Add project listing and confirmed unregistration, preserving exports and preventing silent re-registration from legacy configuration.

- Add macOS/Linux fixed-user installation and updates via `figma-handoff setup`, stable manifest paths and launchers independent of the nvm installation path.

## 0.2.4

- Preserve full stroke metadata and native CSS; only generate safe inside-solid box border fallbacks.
- Export official Figma component properties/definitions and separate layer-name guesses from the code API.
- Follow variable aliases across modes with cycle/missing-reference diagnostics, and retain source metadata within SVG assets.

- Refresh the bridge destination before local export and require a second click if the project changed.
- Preserve the actual HTTP/bridge error during change checks instead of incorrectly asking users to upgrade.

- Preserve original image formats, source sizes and per-fill crop/transform metadata.
- Keep typography units and distinct full-record variants, and export text runs for fill/decoration differences.
- Build font guides from actual families and normal/italic variants; label provider URLs unverified instead of claiming automatic font availability.

- Correct Semi Bold weights across CSS/font tracking, prevent text fill from creating a background, and map Fill sizing to the parent layout axis.
- Preserve native gradient CSS and original gradient paint data; warn when native gradient CSS is unavailable instead of guessing geometry.

- Preserve named Figma paint/text styles and variable bindings in a token catalog with per-node and per-text-range references.
- Retain per-consumer variable values and source values by mode; record unavailable metadata without stopping export.
- Refresh export checkpoints for the new token metadata.

## 0.2.3

- Move the npm package from `@viettran210/figma-handoff-kit` to `figma-handoff-kit`.

- Add `help [command]` and `--version`; simplify help and clarify one-way sync.

- Add GitHub Actions checks and npm trusted publishing after merges to main with a new version.
- Add `figma-handoff start` while retaining `serve`; update plugin copy commands and CLI documentation.

## 0.2.2

- Preserve partial variant properties and unassigned labels when name recovery cannot determine a missing key.

- Infer a single missing variant key from a consistent sibling schema; reject ambiguous or conflicting combinations.

- Recover variant metadata from normalized main-component names when the native getter throws; retain warnings and explicit inferred provenance.

- Add `figma-handoff plugin`, `--path` and `--open` for local plugin discovery and member setup instructions.

## 0.2.1

- Handle mixed Figma text properties without Symbol conversion failures; preserve styled text ranges.
- Continue exporting components whose variant getter fails, recording a metadata warning.
- Bound asset filenames by UTF-8 byte length with stable hash suffixes and bound new bridge folder names.

## 0.2.0

- Download design bundles as ZIP without installing a CLI.
- Save to a project through the Node.js bridge, with stable ID-based folders and incremental screen checks.
- Run `figma-handoff sync` after explicitly enabling CLI sync in the connected plugin: all pages except Trash, 2×, unchanged screens skipped.
- Revoke pairing when disabling CLI sync; reject concurrent sessions and jobs.
- Fix hash calculation for Figma UI environments without WebCrypto and guard exports against unintended/stale events.
- Improve VI/EN interface, setup guidance, copy feedback, scope help and export logs.
- Add experimental macOS `open` command; automatic plugin launch still depends on macOS permissions and Figma UI behavior.
- Expand CLI help and installation, troubleshooting and release documentation.

## 0.1.0

Initial npm CLI and local bridge release.
