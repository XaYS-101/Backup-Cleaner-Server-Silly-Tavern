[English](README.md) | [Русский](README_ru.md)

---

# Backup Cleaner — server plugin

The optional server half of
[**Backup Cleaner**](https://github.com/XaYS-101/Backup-Cleaner-Silly-Tavern).
The extension works without it; this plugin extends its reach to the whole
backups directory.

SillyTavern's built-in `/api/backups` router only handles chat backups, one file
per request, and silently drops anything `getChatInfo` fails to parse. A browser
extension cannot go around that on its own — reading a directory, deleting many
files at once and zipping hundreds of megabytes are filesystem jobs. That's what
this plugin is for.

## What it adds

| | Extension alone | With this plugin |
|---|---|---|
| List chat backups | yes | yes |
| Delete chat backups | one request per file | one bulk request |
| ZIP export | built in the browser | streamed by the server |
| Exact duplicate detection | on demand, downloads candidates | during the scan |
| File sizes | approximate (ST reports "38.1MB") | exact byte counts |
| Settings snapshots | listed read-only | deletable |
| Service folders (`_migration`, `_sysprompt`, …) | invisible | visible and deletable |
| Corrupted chat backups | invisible | visible and deletable |

---

## Installation

### 1. Clone it into `SillyTavern/plugins/`

Server plugins live in the **server** folder — the one containing `server.js`
and `config.yaml` — **not** in `data/<user>/extensions/`, where UI extensions go.

**Linux / macOS:**

```bash
cd /path/to/SillyTavern
git clone https://github.com/XaYS-101/Backup-Cleaner-Server-Silly-Tavern plugins/st-backup-cleaner
```

**Windows (PowerShell or cmd):**

```powershell
cd C:\path\to\SillyTavern
git clone https://github.com/XaYS-101/Backup-Cleaner-Server-Silly-Tavern plugins\st-backup-cleaner
```

Prefer `git clone` over downloading the ZIP: SillyTavern updates git-cloned
plugins itself on every start (`enableServerPluginsAutoUpdate`, on by default).
A ZIP copy stays at the version you downloaded.

**There is no `npm install` step.** The only dependency is `archiver`, which
SillyTavern already ships, and Node resolves it from ST's own `node_modules`.

The result should look like this:

```
SillyTavern/
├── config.yaml
├── server.js
├── node_modules/
└── plugins/
    └── st-backup-cleaner/
        ├── index.js
        └── package.json
```

Keep `package.json` next to `index.js`. `plugins/package.json` declares
CommonJS for the whole folder, and the plugin's own `package.json`
(`"type": "module"`) is what marks it as an ES module. Copying `index.js` alone
gives you *"Cannot use import statement outside a module"*.

The folder name is only for your convenience — the route comes from the plugin's
own id, so it is `/api/plugins/st-backup-cleaner` whatever you call the
directory.

### 2. Enable server plugins

They are **off by default**. Open `config.yaml` in the SillyTavern root, find the
`-- SERVER PLUGIN CONFIGURATION --` block, and set:

```yaml
enableServerPlugins: true
```

Or do it from the command line.

**Linux / macOS:**

```bash
sed -i.bak 's/^[[:space:]]*enableServerPlugins[[:space:]]*:.*/enableServerPlugins: true/' config.yaml
```

**Windows (PowerShell):**

```powershell
(Get-Content config.yaml) -replace '^\s*enableServerPlugins\s*:.*','enableServerPlugins: true' | Set-Content config.yaml
```

**Docker, or no config file you can edit?** Every config key has an environment
variable twin: `SILLYTAVERN_` + the key in upper case. This does the same thing
and takes priority over `config.yaml`:

```bash
SILLYTAVERN_ENABLESERVERPLUGINS=true
```

```yaml
# docker-compose.yml
services:
  sillytavern:
    environment:
      - SILLYTAVERN_ENABLESERVERPLUGINS=true
```

If you installed SillyTavern globally (`npm i -g sillytavern`), `config.yaml`
lives in the app-data folder rather than next to `server.js` (and `--configPath`
is ignored in that mode) — but the `plugins/` folder is always next to
`server.js`.

### 3. Restart SillyTavern

The config is read once at startup, so reloading the browser page is not enough.
Stop the server (Ctrl+C in its console, or `docker compose restart`) and start it
again.

---

## Checking that it loaded

**In the server console**, at startup:

```
Initializing plugin from .../plugins/st-backup-cleaner/index.js
[Backup Cleaner] Server plugin 1.0.1 ready at /api/plugins/st-backup-cleaner
1 server plugin(s) are currently loaded. Make sure you know exactly what they do…
```

**In SillyTavern**, open **Extensions → Backup Cleaner**. The status line reads
*Server plugin active — full access to the backups folder*. Without the plugin
it says *Server plugin not active — chat backups only*.

**Quick check from the browser:** in the tab where SillyTavern is already open,
go to `/api/plugins/st-backup-cleaner/ping`. You should get
`{"ok":true,"version":"1.0.1","id":"st-backup-cleaner"}`.

## If it doesn't load

| What you see | What it usually is |
|---|---|
| Console says nothing about plugins at all | `enableServerPlugins` is still `false`, or you edited a different `config.yaml` than the one ST reads, or the server wasn't restarted |
| `Failed to load plugin from … Cannot find module 'archiver'` | ST's `node_modules` is incomplete — run `npm install` in the SillyTavern root |
| `Cannot use import statement outside a module` | `package.json` is missing next to `index.js` |
| Plugin loads, panel still says "not active" | The plugin folder ended up somewhere else (`data/<user>/extensions/`), or a reverse proxy is blocking `/api/plugins/` |
| `plugin ID 'st-backup-cleaner' is already in use` | The plugin is installed twice under two folder names |

## Updating and removing

- **Update:** automatic on every start, as long as you cloned it with git. By
  hand: `git -C plugins/st-backup-cleaner pull`. To turn the automatic pull off
  for all plugins, set `enableServerPluginsAutoUpdate: false`.
- **Remove:** delete `plugins/st-backup-cleaner/` and restart. The extension
  detects the loss and falls back to built-in mode by itself. The plugin keeps no
  state of its own — nothing is left behind.

---

## Endpoints

Mounted at `/api/plugins/st-backup-cleaner`. SillyTavern's auth runs before
plugins load, so every route acts on the requesting user's own backups
directory.

| Route | Body | Returns |
|---|---|---|
| `GET /ping` | — | `{ ok, version, id }` |
| `POST /scan` | `{ withHash?, hashBudget? }` | `{ files[], hashed, hashSkipped }` |
| `POST /delete` | `{ paths[] }` | `{ deleted, freed, failed[] }` |
| `POST /archive` | `{ paths?, name? }` | streamed ZIP (`paths: null` = everything) |
| `POST /file` | `{ path }` | the file as a download |

## How the scan stays fast

Two things keep a 190 MB backup folder scanning in about a second and a half:

- **Message counts come from raw newline counting**, not from parsing every line
  as JSON. Parsing every line is what makes the stock `/api/backups/chat/get`
  slow on large folders.
- **Only size collisions get hashed.** Two files of different sizes cannot be
  identical, so hashing is limited to files that share a size with another file.
  A `hashBudget` caps the total bytes hashed; anything skipped is reported back
  as `hashSkipped` rather than silently dropped.

Corruption is judged from the file's first line — with a 4 MB cap on how much of
that line will be buffered. A chat backup's metadata line can run past any fixed
window, and parsing a truncated prefix would flag a perfectly good backup as
corrupted. Past the cap the plugin falls back to a structural check instead of
guessing.

## Safety

- Every client-supplied path is resolved and checked to be inside the user's
  backups directory. Escapes (`../`, absolute paths, traversal through a real
  file name) are refused and logged.
- Symlinks are never followed during the walk or the archive glob.
- `/delete` only ever unlinks regular files. Directories are not deleted
  directly; those that become empty are pruned afterwards.
- Nothing outside `data/<user>/backups/` is reachable through any route.

## License

MIT
