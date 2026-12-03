# Account usage

A local dashboard for checking Claude and Codex account usage, reset times and pace. Accounts and sign-ins stay on your computer. The app starts with no accounts.

## Requirements

- Windows 10 or 11, x64.
- Node.js 24 LTS recommended (minimum 22.12), including npm.
- Google Chrome for Claude accounts.
- The official `codex` CLI installed and available on PATH for Codex accounts.
- The Claude CLI is only relevant to optional CLI Switch; that feature is disabled in this build, so the CLI is not required.

## Install and start

Unzip the folder. Open a terminal in `usage-monitor` and run:

```text
npm install
npm start
```

The first command downloads the public software dependencies. The second builds the server and page, starts the app, and opens `http://127.0.0.1:3181/` in your browser on Windows. Keep the terminal open. If the browser does not open, visit that address yourself.

To use another port, set `USAGE_MONITOR_PORT` before starting. For example, in PowerShell:

```powershell
$env:USAGE_MONITOR_PORT = '3182'
npm start
```

## Add accounts

Click **Add account**, choose a label such as **Account 1**, and enable Claude, Codex or both.

- **Claude:** a separate Chrome window opens. Sign in there, then close the window. Use **More → Log in** to sign in again later.
- **Codex:** click **Sign in** on its card. Follow the CLI sign-in link or browser prompt. Each card has its own Codex login folder. If a localhost callback fails, paste the failed address into the sign-in dialog when offered.

Use **Refresh** to fetch a reading. Automatic checks run about every five minutes. Usage and forecast information appears after sign-in and enough readings. Quota multipliers are manually configured; the supplied plan table is a starting point, not a verified list of current plans.

## Your data

Data is created on first start under `%APPDATA%\usage-monitor\`: account settings, a newly generated admin token, separate Chrome profiles, separate Codex homes, and usage history. No accounts or sign-ins are supplied. Do not share that data folder after adding accounts.

If APPDATA is unavailable, the fallback is `.config/usage-monitor` under your home directory. The app listens only on `127.0.0.1`; use the numeric address above, not a network address. Its page uses a local browser session, and the direct API retains bearer authentication.

For a nonstandard installation, set an absolute executable path in `USAGE_MONITOR_CHROME_BIN` or `USAGE_MONITOR_CODEX_BIN`. Normal Windows Chrome locations and `codex.exe` / npm's `codex.cmd` on PATH are checked. CLI paths containing shell expansion characters are refused; use a normal installation path.

## Stop and update

Press **Ctrl+C** in the terminal. Finish any open sign-in first. To update, stop the app, replace the source files, run `npm install`, then `npm start`. Your data lives separately from the source folder.

## Known limits

- Cross-built and smoke-tested on macOS with temporary empty data. Native Windows startup, real sign-ins, Chrome cookie persistence and live usage reads have not been tested.
- Local “in use” detection and CLI **Switch** are disabled. **Log in** / Codex **Sign in** configure monitoring; they do not switch your main CLI account.
- macOS desktop/spoken notifications are disabled. Installed Chrome version-change detection is macOS-only. Automatic post-login backups are disabled on Windows; best-effort backups before a monitored Chrome launch remain.
- This is a source app with no installer, automatic updates, background service or bundled runtime. Start one instance at a time. If the port is occupied, choose another one.

- The pinned optional type-checking toolchain has three moderate npm audit entries. Updating it requires a larger version change; `npm start` does not run that toolchain.
