# st-backup-cleaner (server plugin)

Companion server plugin for the
[**Backup Cleaner**](https://github.com/XaYS-101/Backup-Cleaner-Silly-Tavern)
extension. Optional — the extension works without it, just with a smaller reach.

## Why it exists

ST's built-in `/api/backups` router only handles chat backups, one file per
request, and hides anything `getChatInfo` fails to parse. This plugin covers the
rest of the backups directory.

## Install

1. Clone this repository into `SillyTavern/plugins/st-backup-cleaner/`.
2. In `config.yaml`, set `enableServerPlugins: true`.
3. Restart SillyTavern.

You should see this in the server log:

```
[Backup Cleaner] Server plugin 1.0.0 ready at /api/plugins/st-backup-cleaner
```

## Endpoints

Mounted at `/api/plugins/st-backup-cleaner`. Auth runs before plugins load, so
every route acts on the requesting user's own backups directory.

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
