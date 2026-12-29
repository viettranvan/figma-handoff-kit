export function help(command) {
  const intro = 'Figma Handoff Kit — export Figma designs to a local project folder.\nRequires Node.js 20 or newer. Core Figma commands do not require Python or a cloud server.\n';
  const init = `USAGE
  figma-handoff init [--output-dir <relative-path>] [--url <Figma URL>] [--account <email-or-id>]

Register the current directory as a project in the global registry.

OPTIONS
  --output-dir <path>  Output folder inside the project (e.g. docs/figma).
                       Prompts when omitted in a terminal; Enter uses
                       figma/exports. Non-interactive default: figma/exports.
  --url <URL>          Optional Figma file URL.
  --account <account>  Optional saved account label/email or numeric Figma user ID.
  -h, --help           Show this help without creating files.

EXAMPLES
  cd /path/to/repository
  figma-handoff init
  figma-handoff init --output-dir docs/figma

NOTES
  Creates the output folder and stores project registration outside the repo.
  Re-registering the same project keeps its project ID.
  A legacy figma-export.config.json is imported if present and left unchanged;
  --output-dir does not override that legacy file.
`;
  const serve = `USAGE
  figma-handoff start [--select]

Start the local bridge at http://localhost:3055.

OPTIONS
  --select            Choose another project, even inside a registered project.
  -h, --help          Show this help without starting a server.

PROJECT SELECTION
  Inside a registered project: selects it automatically.
  Outside projects: choose a registered project or add a new one.
  Legacy config in the current directory or its ancestors takes precedence
  unless --select is supplied.
  Interactive selection requires a terminal; scripts should run inside
  a registered project.

PORT CONFLICTS
  Shows the listener and offers Stop or Exit in an interactive terminal.
  Stopping requires confirmation. No automatic force kill.

EXAMPLES
  figma-handoff start
  figma-handoff start --select

WHILE RUNNING
  Open the Figma Handoff Kit plugin on this same computer.
  Check the project and output directory before exporting.
  Keep this terminal open. Press Ctrl+C to stop.
`;
  const open = `USAGE
  figma-handoff open [--select] [--url <Figma HTTPS URL>]

macOS + Figma Desktop only. Starts the bridge and opens the project's saved
Figma file/section. First use asks for a URL; --url replaces it.
The URL is stored in the global project registry, not your repository.

The plugin must be installed/imported first. macOS Accessibility and
Automation → System Events permissions may be required for Quick Actions.
Quick Actions searches for Figma Handoff Kit; confirm the exact result with
Enter. No automatic export is performed. Keep this terminal open.

EXAMPLES
  figma-handoff open --url "https://www.figma.com/design/FILE_KEY/Design?node-id=1-2"
  figma-handoff open
  figma-handoff open --select
`;
  const sync = `USAGE
  figma-handoff sync [--select] [--platform web|android|ios|mobile|all] [--css-warmup] [--profile file.json]

  figma-handoff sync --daily [--dry-run] [--keep-open] [--css-warmup]

Daily mode runs enabled projects once in registry order on Linux with Node 22+.
It recovers the configured account before each project and keeps Desktop open.
Use projects daily to configure the list. --dry-run lists it without login or export.
No timer is installed.
Manual and daily sync retry transient failures after 5, 15 and 30 seconds.
An uncertain start or active job is never automatically resubmitted.

Run figma-handoff start on this computer, open the plugin, choose Save to project and
check Allow CLI sync/export. This pairs the current Figma document to the bridge.
Sync exports all pages (excluding Trash), 2x, skipping unchanged screens.
Runs once, from Figma to local files. Does not watch, upload changes or delete
obsolete export folders.
Keep Figma, plugin and bridge running. Permission expires on plugin/bridge
restart. Ctrl+C stops waiting, not an export already running in Figma.
Waits until the job finishes (or the plugin errors/disconnects). Optional
FIGMA_EXPORT_TIMEOUT_MINUTES=1..1440 for CI. Results: checked, saved, skipped.
No REST API is used.
`;
  const plugin = `USAGE
  figma-handoff plugin [--path | --open]

Show the installed manifest path and Figma Desktop import instructions.
  --path  Print only the absolute manifest path for copying or scripts.
  --open  Also open the folder in Finder or Windows Explorer.

EXAMPLES
  figma-handoff plugin
  figma-handoff plugin --open

Requires Figma Desktop on macOS/Windows for development import.
Import manually once; npm cannot register the plugin automatically.
`;
  const setup = `USAGE
  figma-handoff setup

Install or update the CLI and plugin at a fixed user path (macOS/Linux):
  ~/.local/share/figma-handoff-kit/node_modules/figma-handoff-kit
Launchers: ~/.local/bin/figma-handoff and ~/.local/bin/figma-export.

Downloads the latest published version. No sudo or npm prefix config changes.
Keep ~/.local/bin before nvm paths. Uses Node >=20 from the current PATH.
Re-import the manifest once after migration; updates keep the same path.
Stop the bridge and close the plugin before updating.

EXAMPLES
  figma-handoff setup
`;
  const projects = `USAGE
  figma-handoff projects
  figma-handoff projects daily [on|off <name-or-path>]
  figma-handoff projects remove [project-path]

Use daily without arguments to select multiple projects. Preferences default
to OFF and do not start a scheduler or change manual sync or SRS.

List registered projects or select one to unregister. Removal requires an
interactive terminal and confirmation. Stop the selected project's bridge first.
Checks the port from FIGMA_EXPORT_PORT (default 3055); stop any bridge for this
project on other ports too. Exports, project folders and legacy config are kept.
Legacy config cannot silently register a removed project again; use init explicitly.

EXAMPLES
  figma-handoff projects
  figma-handoff projects remove
  figma-handoff projects remove /path/to/project
`;
  const exportHelp = `USAGE
  figma-handoff export <Figma-HTTPS-URL-with-node-id> [--scale 1|2|3] [--platform web|android|ios|mobile|all] [--force] [--select] [--paired-file] [--foreground] [--css-warmup] [--profile file.json]

Export one section/frame. Reuse the project bridge or start one for this command.
Default background mode never opens files/menus or sends keyboard input.
It waits for an authorized plugin to reconnect. --foreground explicitly permits
opening Figma Desktop and launching the plugin using macOS Accessibility.
Import the plugin and enable CLI sync/export once per file/project on this device.
The plugin remembers that permission and reconnects on subsequent launches.
A bridge started by export stops when the command ends; an existing bridge stays open.
If Figma does not expose fileKey, verify the open file and use --paired-file once.
The confirmed URL/document mapping is remembered locally for this project; it is
user-confirmed, not a Figma-verified file key. Changed URLs/documents need confirmation.
Use --profile file.json to save per-screen phase timings from the updated plugin.
Use --css-warmup to prefetch native CSS during screenshot rendering.
Default platform: web. mobile includes Android and iOS. all includes web and mobile.
Default scale: 2. --force renders again even when unchanged. No REST API is used.

EXAMPLES
  figma-handoff export "https://www.figma.com/design/FILE/Design?node-id=1-2" --force
`;
  const mcp = `USAGE
  figma-handoff mcp [--dir [label=]path]... [--srs-dir [label=]path]... [--config file.json] [--project name|id]... [options]

Start a read-only Model Context Protocol (MCP) server over stdio (JSON-RPC 2.0).
Logs and errors go to stderr; stdout carries MCP protocol messages only.

OPTIONS
  --dir [label=]path         Mount an export directory directly (repeatable).
  --srs-dir [label=]path     Mount a normalized SRS directory (repeatable; or set "srsDir" in mcp.json).
  --config <file.json>       Load projects from a JSON config file.
  --project <name|id>        Filter mounted/registered projects (repeatable).
  --cache-dir <path>         Directory for resized preview screenshots (default: OS tmpdir).
  --max-image-bytes <bytes>  Max raw image size returned inline (default: 3500000).
  --preview-max-dim <px>     Max long-edge pixels for preview JPEG (default: 1600).
  --preview-quality <1-100>  JPEG quality for preview screenshots (default: 82).
  -h, --help                 Show this help without starting the server.

TOOLS
  list_projects, list_tree, list_canvas_bounds, get_flow_notes, get_frame, get_asset, get_design_system, search_specs,
  list_srs, get_srs_section, get_srs_asset, search_srs

EXAMPLES
  figma-handoff mcp
  figma-handoff mcp --dir web=/srv/figma/web/export --dir mobile=/srv/figma/mobile/export
  figma-handoff mcp --config /etc/figma-handoff/mcp.json
`;
  const connect = `USAGE
  figma-handoff connect [--host <host>] [--user <name>] [--port <22>] [--alias <name>] [options]

Connect to a shared team Figma export server over read-only SSH MCP.
Works on macOS, Linux, and Windows (PowerShell/Terminal). Requires Node.js 20+
and OpenSSH Client (built-in on macOS/Linux/Windows 10+); no Figma plugin or Python.

OPTIONS
  --host <host>              Shared server hostname or IP (ask your team admin).
  --user <name>              SSH read-only username (default: figma-reader).
  --port <port>              SSH port (default: 22).
  --alias <name>             SSH config alias to create/update (default: figma-handoff-vps).
  --key <path>               SSH private key path (default: ~/.ssh/figma_handoff_ed25519
                             or %USERPROFILE%\\.ssh\\figma_handoff_ed25519 on Windows).
  --token <invite-token>     Multi-device invite token from your team admin (auto-enrolls
                             this device over SSH without manual key approval).
  --device <name>            Optional device label when enrolling with --token
                             (default: sanitized machine hostname).
  --write-ssh-config         Add or update Host alias block in SSH config.
  --client <mode>            claude, codex, cursor, antigravity, both, all, or print.
  --non-interactive          Skip prompts (requires --host).
  -h, --help                 Show this help without touching SSH files.

EXAMPLES
  figma-handoff connect
  figma-handoff connect --host figma.example.com --port 2222
  figma-handoff connect --host figma.example.com --port 2222 --token fhk1_...
  npx --yes --package=figma-handoff-kit@latest figma-handoff connect --host figma.example.com --port 2222
`;
  const readers = `USAGE
  figma-handoff readers [<list|add|invite|invites|revoke-invite|set-scope|revoke|lint|setup-enroll> [options]]

Manage read-only SSH public keys and multi-device invite tokens for team members.
Run with no arguments in a terminal for an interactive wizard, or pass flags directly.
Always enforces "restrict" and a forced "figma-handoff mcp" command per reader key.

SUBCOMMANDS
  list                       List configured reader keys and scopes.
  invite [member]            Create a multi-device invite token (default --max-uses 5).
  invites                    List invite tokens, usage counts, and enrolled devices.
  revoke-invite [id|member]  Revoke an active invite token.
  add [name]                 Add a reader key (supports <member> or <member>/<device>).
  set-scope [name]           Update project scope for a member (all devices) or one device.
  revoke [name]              Remove access for a member (all devices + invites) or one device.
  lint                       Verify strict key syntax, forced commands, and file permissions.
  setup-enroll               Initialize SSH token enrollment key and sudoers rule.

OPTIONS
  --file <path>              Authorized keys file (default: /etc/ssh/authorized_keys.d/figma-reader).
  --invites <path>           Invite store file (default: /etc/figma-handoff/invites.json).
  --enroll-key <path>        Server enroll seed file (default: /etc/figma-handoff/enroll.key).
  --mcp-bin <path>           Path to figma-handoff binary on server.
  --config <path>            Path to server mcp.json config (also populates interactive scopes).
  --cache-dir <path>         Path to preview cache directory on server.
  --device <name>            Device label when adding a key manually via add.
  --max-uses <N|unlimited>   Max devices an invite token can enroll (default: 5).
  --from <cidr-list>         Optional SSH source IP/CIDR restriction.
  --replace                  Allow replacing an existing reader key on add.
  -h, --help                 Show this help without modifying files.

EXAMPLES
  figma-handoff readers
  figma-handoff readers invite alice --scope all --max-uses 5
  figma-handoff readers invites
  figma-handoff readers add alice/laptop --scope all --key "ssh-ed25519 AAAA..."
  figma-handoff readers set-scope alice --scope web
  figma-handoff readers revoke alice/old-vps
  figma-handoff readers lint
`;
  const auth = `USAGE
  figma-handoff auth status [--account <id-or-label>] [--json]
  figma-handoff auth recover [--account <id-or-label>] [--timeout <seconds>] [--json]

Inspect Figma Linux Desktop via local CDP (Node 22+). Defaults to the
single account configured across registered projects. Recovery starts
Desktop if necessary and requests browser login once. Optional Firefox X11
assistance uses firefox-auth.json beside the registry. Complete remaining
prompts within the timeout (default 120 seconds). Exit 0 means the expected
account is visible in Desktop. No export is started.
`;
  const srs = `USAGE
  figma-handoff srs status [--root <project-dir>]
  figma-handoff srs sync [--root <project-dir>] [--incoming <dir>]
                         [--as-user <sftp-user>] [--dry-run]

Process a complete Phase 2 SharePoint batch from an SFTP inbox.
The root defaults to the current directory and must contain srs/ and
figma/exports/. Incoming defaults to <root>/incoming. Use --as-user
to read via sudo -n as the drop account. Dry runs rebuild and verify
without publishing, pruning uploads or updating state.
Requires Python 3.10+ and Pillow 9.1+ for sync; publishing requires Linux.
`;
  const browse = `USAGE
  figma-handoff browse [--target <ssh-alias> | --host <host> | --local | --dir [label=]path] [options]

Open a local read-only web explorer (127.0.0.1) to visually browse exported
screens, screenshots, flow notes, specs, and design systems — without needing
an AI agent or exposing any SFTP/file-sharing ports.

OPTIONS
  --target <ssh-alias>       SSH host alias (auto-uses "figma-handoff-vps" if configured).
  --host <host>              Direct SSH server hostname or IP (with --user/--port/--key).
  --user <name>              SSH user (default: figma-reader).
  --port <port>              SSH port (default: 22).
  --key <path>               SSH private key path.
  --local                    Browse local registered projects instead of SSH.
  --dir [label=]path         Browse a local export directory directly (repeatable).
  --srs-dir [label=]path     Mount a local normalized SRS directory (repeatable).
  --config <file.json>       Browse local projects listed in an mcp.json file.
  --project <name|id>        Filter local projects (repeatable).
  --http-port <port>         Local viewer port (default: random free port).
  --dev                      Read the UI from disk on each browser reload.
  --no-open                  Print the local URL without opening the browser.
  -h, --help                 Show this help without starting the viewer.

EXAMPLES
  figma-handoff browse
  figma-handoff browse --host figma.example.com --port 2222
  figma-handoff browse --local
  figma-handoff browse --dir web=./figma/exports
`;
  const overview = `USAGE
  figma-handoff <command> [options]

COMMANDS
  start               Start the local bridge; select or add a project.
  projects            List projects, configure daily Figma sync or unregister.
  setup               Install/update at a fixed user path (macOS/Linux).
  plugin              Show the plugin manifest and import instructions.
  export <URL>        Export the section/frame identified by a Figma link.
  sync                Export once from Figma to local files (requires opt-in).
  mcp                 Start a read-only MCP stdio server for exported specs.
  connect             Connect to a team's shared export server over SSH MCP.
  auth                Inspect or recover the Figma Desktop session.
  srs                 Verify and publish SRS batches or inspect sync state.
  browse              Open a local read-only web UI to browse team/local exports.
  readers             Manage read-only SSH keys on an export server (admin).
  help [command]      Show general or command-specific help.

OPTIONS
  --version           Print the installed package version.
  -h, --help          Show help. Supported after every command.

QUICK START (EXPORT FROM FIGMA)
  figma-handoff plugin --open
  figma-handoff start

  Import the plugin into Figma Desktop once. Keep the terminal open while
  exporting. Press Ctrl+C to stop. To switch projects: start --select.

QUICK START (CONNECT & BROWSE TEAM EXPORTS)
  figma-handoff connect
  figma-handoff browse

  Connect configures SSH MCP for your AI clients; browse opens a local
  read-only web explorer over the same SSH MCP tunnel.

ADVANCED
  init                Register the current folder; supports --output-dir.
  open                Start bridge and open Figma (experimental, macOS only).

COMPATIBILITY
  serve               Alias for start.
  figma-export        Alias for figma-handoff.

MORE HELP
  figma-handoff help start
  figma-handoff plugin --help
  figma-handoff connect --help
  figma-handoff browse --help
  figma-handoff readers --help
`;
  return intro + '\n' + (command === 'auth' ? auth : command === 'srs' ? srs : command === 'mcp' ? mcp : command === 'connect' ? connect : command === 'browse' ? browse : command === 'readers' ? readers : command === 'export' ? exportHelp : command === 'projects' ? projects : command === 'setup' ? setup : command === 'init' ? init : (command === 'start' || command === 'serve') ? serve : command === 'open' ? open : command === 'sync' ? sync : command === 'plugin' ? plugin : overview);
}
