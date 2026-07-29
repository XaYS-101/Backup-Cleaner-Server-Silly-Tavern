/**
 * Backup Cleaner — server plugin.
 *
 * Gives the client extension the three things the built-in /api/backups router
 * cannot do:
 *   1. see EVERYTHING in the backups directory (settings snapshots, secrets
 *      migrations, the _migration / _sysprompt / _group_metadata_update folders,
 *      and corrupted chat backups that /api/backups/chat/get silently hides),
 *   2. delete many files in a single request instead of one POST per file,
 *   3. stream a ZIP of the selection without pushing hundreds of megabytes
 *      through the browser.
 *
 * Everything is hard-scoped to the requesting user's own backups directory.
 * Mounted by ST at /api/plugins/st-backup-cleaner.
 */

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

import archiver from 'archiver';

export const info = {
    id: 'st-backup-cleaner',
    name: 'Backup Cleaner',
    description: 'Scan, bulk-delete and archive the contents of the backups directory.',
};

const VERSION = '1.0.1';

/** Chat backup file name pattern: chat_<sanitized name>_<YYYYMMDD-HHMMSS>.jsonl */
const CHAT_PREFIX = 'chat_';
const TIMESTAMP_SUFFIX = /_(\d{8}-\d{6})$/;

/** Total number of bytes we are willing to hash in one scan before giving up. */
const DEFAULT_HASH_BUDGET = 2 * 1024 * 1024 * 1024;

/**
 * Cap on the first line we are willing to buffer for a JSON validity check.
 *
 * The metadata line of a real chat backup can be enormous — in a 39 MB backup
 * here it runs well past any fixed window. Reading a truncated prefix and
 * failing to parse it would flag a perfectly good backup as CORRUPTED, which is
 * exactly the sort of label that gets a real backup deleted. So past this cap we
 * stop judging and fall back to a structural check instead.
 */
const FIRST_LINE_CAP = 4 * 1024 * 1024;

/**
 * Resolves a client-supplied relative path inside the backups root, refusing
 * anything that escapes it. Returns null when the path is not acceptable.
 * @param {string} root Absolute path of the user's backups directory.
 * @param {unknown} rel Relative path as sent by the client.
 * @returns {string|null} Absolute path, or null if it escapes the root.
 */
function safeResolve(root, rel) {
    if (typeof rel !== 'string' || !rel.length || rel.length > 1024) {
        return null;
    }
    if (rel.includes('\0')) {
        return null;
    }
    const normalizedRoot = path.resolve(root);
    const absolute = path.resolve(normalizedRoot, rel);
    if (absolute !== normalizedRoot && !absolute.startsWith(normalizedRoot + path.sep)) {
        return null;
    }
    return absolute;
}

/**
 * Works out what kind of backup a file is, and which group it belongs to.
 * @param {string} relative Path relative to the backups root (posix separators).
 * @returns {{kind: string, group: string}}
 */
function classify(relative) {
    const segments = relative.split('/');
    const name = segments[segments.length - 1];
    const topDirectory = segments.length > 1 ? segments[0] : '';

    if (topDirectory.startsWith('_')) {
        return { kind: 'system', group: topDirectory };
    }
    if (name.startsWith(CHAT_PREFIX) && name.endsWith('.jsonl')) {
        const stem = name.slice(CHAT_PREFIX.length, -'.jsonl'.length);
        const group = stem.replace(TIMESTAMP_SUFFIX, '');
        return { kind: 'chat', group: group || stem };
    }
    if (name.startsWith('settings_')) {
        return { kind: 'settings', group: 'settings' };
    }
    if (name.startsWith('secrets_')) {
        return { kind: 'secrets', group: 'secrets' };
    }
    return { kind: 'other', group: topDirectory || 'other' };
}

/**
 * Walks the backups directory recursively, collecting files only. Symlinks are
 * skipped so a stray link cannot be used to reach outside the directory.
 * @param {string} root Absolute backups root.
 * @param {string} relative Current relative directory.
 * @param {Array} accumulator Collected entries.
 * @returns {Promise<Array>} Collected entries.
 */
async function walk(root, relative, accumulator) {
    const absolute = relative ? path.join(root, relative) : root;
    /** @type {import('node:fs').Dirent[]} */
    let entries;
    try {
        entries = await fsp.readdir(absolute, { withFileTypes: true });
    } catch (error) {
        console.warn('[Backup Cleaner] Could not read directory', absolute, error.message);
        return accumulator;
    }

    for (const entry of entries) {
        if (entry.isSymbolicLink()) {
            continue;
        }
        const childRelative = relative ? `${relative}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
            await walk(root, childRelative, accumulator);
            continue;
        }
        if (!entry.isFile()) {
            continue;
        }
        try {
            const stats = await fsp.stat(path.join(root, childRelative));
            const { kind, group } = classify(childRelative);
            accumulator.push({
                rel: childRelative,
                name: entry.name,
                dir: relative,
                kind,
                group,
                size: stats.size,
                mtime: Math.round(stats.mtimeMs),
                messages: null,
                corrupt: false,
                hash: null,
            });
        } catch (error) {
            console.warn('[Backup Cleaner] Could not stat', childRelative, error.message);
        }
    }
    return accumulator;
}

/**
 * Counts messages in a .jsonl chat backup and checks that it is readable.
 *
 * Deliberately does NOT parse every line — that is exactly what makes the
 * built-in /api/backups/chat/get endpoint slow on large backup folders. We scan
 * raw bytes for newlines and only parse the first line to detect corruption.
 * @param {string} absolute Absolute file path.
 * @param {number} size File size in bytes.
 * @returns {Promise<{messages: number, corrupt: boolean}>}
 */
async function inspectJsonl(absolute, size) {
    if (size === 0) {
        return { messages: 0, corrupt: true };
    }

    let handle;
    try {
        handle = await fsp.open(absolute, 'r');

        // One pass: count newlines, capture the first line, remember the last
        // byte. Reading the file twice on a 39 MB backup is not worth it.
        let newlines = 0;
        let lastByte = 0;
        let firstByte = 0;
        // A file may legitimately start with a 0x00 byte, so "is it zero" cannot
        // stand in for "have we looked yet".
        let firstByteSeen = false;
        /** @type {Buffer[]} */
        const firstLineChunks = [];
        let firstLineBytes = 0;
        let firstLineComplete = false;
        let firstLineTooLong = false;

        const stream = handle.createReadStream({ autoClose: false, start: 0 });
        for await (const chunk of stream) {
            if (!firstByteSeen && chunk.length) {
                firstByte = chunk[0];
                firstByteSeen = true;
            }

            if (!firstLineComplete && !firstLineTooLong) {
                const newlineIndex = chunk.indexOf(0x0a);
                const slice = newlineIndex === -1 ? chunk : chunk.subarray(0, newlineIndex);
                if (firstLineBytes + slice.length > FIRST_LINE_CAP) {
                    firstLineTooLong = true;
                    firstLineChunks.length = 0;
                } else {
                    firstLineChunks.push(Buffer.from(slice));
                    firstLineBytes += slice.length;
                    firstLineComplete = newlineIndex !== -1;
                }
            }

            for (let i = 0; i < chunk.length; i++) {
                if (chunk[i] === 0x0a) {
                    newlines++;
                }
            }
            lastByte = chunk[chunk.length - 1];
        }

        let corrupt;
        if (firstLineComplete || (!firstLineTooLong && firstLineBytes > 0)) {
            try {
                const parsed = JSON.parse(Buffer.concat(firstLineChunks).toString('utf8'));
                // A valid chat backup opens with a metadata object, not a message.
                corrupt = !parsed || typeof parsed !== 'object';
            } catch {
                corrupt = true;
            }
        } else {
            // The line outran the cap, so we never saw all of it. Judge only on
            // structure — a file that opens with '{' is not called corrupted on
            // the strength of a guess.
            corrupt = firstByte !== 0x7b; // '{'
        }

        const lines = newlines + (lastByte === 0x0a ? 0 : 1);
        // The first line is chat metadata, the rest are messages.
        return { messages: Math.max(0, lines - 1), corrupt };
    } catch (error) {
        console.warn('[Backup Cleaner] Could not inspect', absolute, error.message);
        return { messages: 0, corrupt: true };
    } finally {
        await handle?.close().catch(() => { });
    }
}

/**
 * SHA-1 of a file, streamed so large backups do not land in memory.
 * @param {string} absolute Absolute file path.
 * @returns {Promise<string|null>} Hex digest, or null on failure.
 */
function hashFile(absolute) {
    return new Promise((resolve) => {
        const hash = crypto.createHash('sha1');
        const stream = fs.createReadStream(absolute);
        stream.on('data', chunk => hash.update(chunk));
        stream.on('error', () => resolve(null));
        stream.on('end', () => resolve(hash.digest('hex')));
    });
}

/**
 * Removes directories that became empty after a delete pass. Never touches the
 * root itself.
 * @param {string} root Absolute backups root.
 * @param {Set<string>} directories Relative directories to consider.
 */
async function pruneEmptyDirectories(root, directories) {
    // Emptying a nested directory usually empties its parent too, so every
    // ancestor is a candidate as well.
    const candidates = new Set();
    for (const relative of directories) {
        let current = relative;
        while (current && current !== '.' && current !== path.sep) {
            candidates.add(current);
            const parent = path.dirname(current);
            if (parent === current) {
                break;
            }
            current = parent === '.' ? '' : parent;
        }
    }

    // Deepest first, so a nested empty chain collapses fully.
    const ordered = [...candidates].filter(Boolean).sort((a, b) => b.length - a.length);
    for (const relative of ordered) {
        const absolute = safeResolve(root, relative);
        if (!absolute || absolute === path.resolve(root)) {
            continue;
        }
        try {
            const remaining = await fsp.readdir(absolute);
            if (remaining.length === 0) {
                await fsp.rmdir(absolute);
            }
        } catch {
            // Directory already gone or not empty — nothing to do.
        }
    }
}

/**
 * @param {import('express').Request} request
 * @returns {string|null} The requesting user's backups directory.
 */
function backupsRootOf(request) {
    const root = request.user?.directories?.backups;
    return typeof root === 'string' && root.length ? root : null;
}

export async function init(router) {
    router.get('/ping', (_request, response) => {
        response.json({ ok: true, version: VERSION, id: info.id });
    });

    /**
     * Full inventory of the backups directory.
     * Body: { withHash?: boolean, hashBudget?: number }
     */
    router.post('/scan', async (request, response) => {
        try {
            const root = backupsRootOf(request);
            if (!root) {
                return response.status(500).json({ error: 'No backups directory for this user.' });
            }
            if (!fs.existsSync(root)) {
                return response.json({ root: path.basename(root), files: [], hashed: 0, hashSkipped: 0 });
            }

            const files = await walk(root, '', []);

            // Message counts + corruption flags for chat backups only.
            for (const file of files) {
                if (file.name.endsWith('.jsonl')) {
                    const { messages, corrupt } = await inspectJsonl(path.join(root, file.rel), file.size);
                    file.messages = messages;
                    file.corrupt = corrupt;
                }
            }

            // Exact duplicate detection, but only where it can pay off: two files
            // of different sizes can never be identical, so we hash size
            // collisions and nothing else.
            let hashed = 0;
            let hashSkipped = 0;
            if (request.body?.withHash !== false) {
                const budget = Number(request.body?.hashBudget) > 0
                    ? Number(request.body.hashBudget)
                    : DEFAULT_HASH_BUDGET;

                /** @type {Map<string, Array>} */
                const bySize = new Map();
                for (const file of files) {
                    if (file.size === 0) {
                        continue;
                    }
                    const key = `${file.kind}:${file.size}`;
                    const bucket = bySize.get(key);
                    bucket ? bucket.push(file) : bySize.set(key, [file]);
                }

                let spent = 0;
                for (const bucket of bySize.values()) {
                    if (bucket.length < 2) {
                        continue;
                    }
                    for (const file of bucket) {
                        if (spent + file.size > budget) {
                            hashSkipped++;
                            continue;
                        }
                        file.hash = await hashFile(path.join(root, file.rel));
                        spent += file.size;
                        hashed++;
                    }
                }
            }

            response.json({ files, hashed, hashSkipped });
        } catch (error) {
            console.error('[Backup Cleaner] Scan failed:', error);
            response.status(500).json({ error: String(error?.message || error) });
        }
    });

    /**
     * Bulk delete. Body: { paths: string[] }
     */
    router.post('/delete', async (request, response) => {
        try {
            const root = backupsRootOf(request);
            if (!root) {
                return response.status(500).json({ error: 'No backups directory for this user.' });
            }

            const paths = Array.isArray(request.body?.paths) ? request.body.paths : null;
            if (!paths || paths.length === 0) {
                return response.status(400).json({ error: 'No paths supplied.' });
            }

            // The browser's Cancel button aborts this request. Without watching
            // for that, the loop would keep deleting files nobody is waiting for
            // and the UI's idea of what survived would be pure fiction.
            let clientGone = false;
            response.on('close', () => {
                if (!response.writableEnded) {
                    clientGone = true;
                }
            });

            let deleted = 0;
            let freed = 0;
            const failed = [];
            const touchedDirectories = new Set();

            for (const relative of paths) {
                if (clientGone) {
                    break;
                }
                const absolute = safeResolve(root, relative);
                if (!absolute) {
                    console.warn('[Backup Cleaner] Refused path outside backups:', relative);
                    failed.push({ path: String(relative), reason: 'outside-backups' });
                    continue;
                }
                try {
                    const stats = await fsp.lstat(absolute);
                    if (!stats.isFile()) {
                        failed.push({ path: String(relative), reason: 'not-a-file' });
                        continue;
                    }
                    await fsp.unlink(absolute);
                    deleted++;
                    freed += stats.size;
                    touchedDirectories.add(path.dirname(String(relative)).replace(/^\.$/, ''));
                } catch (error) {
                    failed.push({ path: String(relative), reason: error.code || 'error' });
                }
            }

            await pruneEmptyDirectories(root, touchedDirectories);

            if (clientGone) {
                console.info(`[Backup Cleaner] Cancelled by the client after ${deleted} file(s).`);
                return;
            }

            console.info(`[Backup Cleaner] Deleted ${deleted} file(s), freed ${freed} byte(s).`);
            response.json({ deleted, freed, failed });
        } catch (error) {
            console.error('[Backup Cleaner] Delete failed:', error);
            response.status(500).json({ error: String(error?.message || error) });
        }
    });

    /**
     * Streams a ZIP of the selection (or of everything when paths is null).
     * Body: { paths?: string[]|null, name?: string }
     */
    router.post('/archive', async (request, response) => {
        try {
            const root = backupsRootOf(request);
            if (!root) {
                return response.status(500).json({ error: 'No backups directory for this user.' });
            }

            const paths = Array.isArray(request.body?.paths) ? request.body.paths : null;
            const archive = archiver('zip', { zlib: { level: 6 } });

            archive.on('warning', (error) => {
                console.warn('[Backup Cleaner] Archive warning:', error.message);
            });
            archive.on('error', (error) => {
                console.error('[Backup Cleaner] Archive error:', error);
                if (!response.headersSent) {
                    response.status(500).json({ error: error.message });
                } else {
                    response.end();
                }
            });
            archive.on('end', () => response.end());

            // Give up as soon as the download is cancelled — otherwise the whole
            // backups folder keeps getting compressed for nobody.
            response.on('close', () => {
                if (!response.writableEnded) {
                    console.info('[Backup Cleaner] Archive cancelled by the client.');
                    archive.abort();
                }
            });

            const fileName = typeof request.body?.name === 'string' && /^[\w.-]{1,80}$/.test(request.body.name)
                ? request.body.name
                : 'backups.zip';
            response.attachment(fileName);
            archive.pipe(response);

            if (paths === null) {
                archive.glob('**/*', { cwd: root, follow: false, dot: true, stat: true });
            } else {
                for (const relative of paths) {
                    const absolute = safeResolve(root, relative);
                    if (!absolute) {
                        console.warn('[Backup Cleaner] Refused path outside backups:', relative);
                        continue;
                    }
                    if (fs.existsSync(absolute) && fs.lstatSync(absolute).isFile()) {
                        archive.file(absolute, { name: String(relative) });
                    }
                }
            }

            await archive.finalize();
        } catch (error) {
            console.error('[Backup Cleaner] Archive failed:', error);
            if (!response.headersSent) {
                response.status(500).json({ error: String(error?.message || error) });
            }
        }
    });

    /**
     * Downloads a single file of any kind. Body: { path: string }
     * The built-in /api/backups/chat/download only serves chat_* files.
     */
    router.post('/file', async (request, response) => {
        try {
            const root = backupsRootOf(request);
            if (!root) {
                return response.status(500).json({ error: 'No backups directory for this user.' });
            }
            const absolute = safeResolve(root, request.body?.path);
            if (!absolute) {
                console.warn('[Backup Cleaner] Refused path outside backups:', request.body?.path);
                return response.sendStatus(400);
            }
            if (!fs.existsSync(absolute) || !fs.lstatSync(absolute).isFile()) {
                return response.sendStatus(404);
            }
            response.download(absolute);
        } catch (error) {
            console.error('[Backup Cleaner] File download failed:', error);
            response.sendStatus(500);
        }
    });

    console.info(`[Backup Cleaner] Server plugin ${VERSION} ready at /api/plugins/${info.id}`);
}

export async function exit() {
    // Nothing to clean up — no timers, no handles, no state.
}

export default { info, init, exit };
