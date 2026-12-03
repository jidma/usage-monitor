# Build notes

Source base: `d57da36`, exported with `git archive` into a new temporary folder. Only the transitive local imports for the account-usage server and page, including their shared browser/transport helpers and types, were retained. Tests, fixtures, scripts for the original deployment, all user state, environment files, other panels, installed dependencies, compiled output and Git history are excluded.

The package is source-only. Its root manifest pins direct dependency versions, and package-lock.json records registry dependencies. `npm install` installs them; `npm start` runs the local esbuild/Vite build and starts the server. Node 24 LTS is recommended. `npm run check` checks strict server/shared TypeScript and Vue types.

Changes for standalone operation:

- A small entrypoint creates an empty account configuration and a random 256-bit bearer token at first run. All state is rooted under APPDATA/usage-monitor, with a home-relative .config fallback.
- The existing monitor HTTP transport serves the page itself. The page imports only the account-usage components and calls /v1 directly. A per-process HttpOnly, SameSite=Strict browser session bridges to the existing bearer guard after Host, Origin and fetch-site validation. No cross-origin permission is enabled. The app binds to numeric loopback only and starts opening the browser only after the port is successfully owned and auth self-checks pass.
- Empty configuration and removal of the last account are supported. Generated account identifiers and example labels are neutral.
- Windows Chrome discovery checks Program Files, Program Files (x86) and LocalAppData. An explicit Chrome path override is honored for sign-in, usage reads and user-agent discovery. No password-store or mock-keychain switch is used on Windows.
- Windows Codex discovery checks executable and npm shim names on PATH, or an explicit path override. Child environments preserve required Windows variables. Fixed CLI commands can run through cmd.exe when necessary; shell-expansion paths are refused. Owned CLI trees use taskkill on Windows. Each monitored Codex account receives a separate CODEX_HOME.
- Owned Windows Chrome sign-in windows request CloseMainWindow through PowerShell before a timed process-tree fallback. Native behavior remains unverified.
- Local identity detection and optional CLI Switch are disabled. Desktop notifications and Windows post-login backup polling are disabled. macOS installed-version detection remains platform-guarded. The existing Mac command-line login wrapper and production lifecycle scripts are not included.
- Personal example wording and historic comments were neutralized. No credentials, accounts, notes, user home paths, fixture data or original Git history were copied into this deliverable.

Validation and the final archive checksum are recorded in the external smoke evidence and scan report. The source archive contains no runtime, installed node_modules or build output.

Dependency maintenance: Vue was patched to 3.5.46 and Vite to 6.4.6 after reviewing the initial install audit. A larger optional type-checker upgrade is deferred; the remaining audit entries are documented in the README and external audit report.
