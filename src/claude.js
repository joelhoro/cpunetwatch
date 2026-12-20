/* claude.js -- Claude Code session activity from local transcripts.
 *
 * 200+ MB of JSONL across dozens of files, so this never re-reads a file it
 * has already seen: each is tracked by byte offset and only the appended tail
 * is parsed. A partial trailing line is carried over to the next pass.
 *
 * Imports only GLib and Gio, so it runs under plain gjs for testing.
 */

import GLib from 'gi://GLib';
import Gio from 'gi://Gio';

export const ACTIVE_WINDOW_MS = 15 * 60_000;

const UUID_RE =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Session id from the transcript filename.
 *
 * More reliable than the sessionId record: every transcript is uuid-named,
 * but a few carry no sessionId line at all.
 */
export function sessionIdFromPath(path) {
    const base = path.replace(/^.*\//, '').replace(/\.jsonl$/, '');
    return UUID_RE.test(base) ? base : null;
}

/** "-home-joel-dev-godot--claude-worktrees-step-name-x-94eeac" -> readable */
export function describeSlug(slug) {
    const m = /^-home-[^-]+-dev-(.+?)(?:--claude-worktrees-(.+))?$/.exec(slug);
    if (!m)
        return {project: slug, worktree: null};
    const project = m[1];
    if (!m[2])
        return {project, worktree: null};
    // worktrees carry a 6-hex suffix the tooling appends
    const wt = m[2].replace(/-[0-9a-f]{6}$/, '');
    return {project, worktree: wt};
}

/** Sum the token fields we care about out of one usage object. */
export function addUsage(acc, usage) {
    if (!usage)
        return acc;
    acc.input += (usage.input_tokens ?? 0);
    acc.cacheRead += (usage.cache_read_input_tokens ?? 0);
    acc.cacheWrite += (usage.cache_creation_input_tokens ?? 0);
    acc.output += (usage.output_tokens ?? 0);
    return acc;
}

/** YYYY-MM-DD in the machine's own timezone. */
export function localDay(ms) {
    if (!Number.isFinite(ms))
        return null;
    const d = new Date(ms);
    const p = n => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

export function emptyUsage() {
    return {input: 0, cacheRead: 0, cacheWrite: 0, output: 0};
}

/**
 * Sum one accumulator into another.
 *
 * Distinct from addUsage, which reads the raw API shape (input_tokens,
 * cache_read_input_tokens, ...). Folded buckets use short names, so passing
 * one to addUsage silently adds nothing -- which is exactly the bug that
 * made the daily total read zero.
 */
export function addAcc(dst, src) {
    if (!src)
        return dst;
    dst.input += src.input ?? 0;
    dst.cacheRead += src.cacheRead ?? 0;
    dst.cacheWrite += src.cacheWrite ?? 0;
    dst.output += src.output ?? 0;
    return dst;
}

/** Total tokens billed-ish: everything that went in, plus what came out. */
export function totalTokens(u) {
    // A missing day bucket is normal (no activity that day); returning 0 keeps
    // a formatting helper from throwing into the panel's update path.
    if (!u)
        return 0;
    return (u.input ?? 0) + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0) + (u.output ?? 0);
}

/**
 * Parse newline-delimited JSON, tolerating a truncated final line.
 * Returns {records, leftover}.
 */
export function parseJsonl(text, carry = '') {
    const records = [];
    const buf = carry + text;
    const lines = buf.split('\n');
    const leftover = lines.pop() ?? '';
    for (const line of lines) {
        if (!line.trim())
            continue;
        try {
            records.push(JSON.parse(line));
        } catch {
            // a genuinely corrupt line; skip it rather than abort the file
        }
    }
    return {records, leftover};
}

/** Fold a batch of records into a session's running state. */
export function foldRecords(state, records) {
    for (const r of records) {
        if (r.timestamp) {
            const t = Date.parse(r.timestamp);
            if (Number.isFinite(t) && t > state.lastTs)
                state.lastTs = t;
        }
        if (r.gitBranch)
            state.branch = r.gitBranch;
        if (r.sessionId && !state.sessionId)
            state.sessionId = r.sessionId;
        if (r.cwd)
            state.cwd = r.cwd;
        if (r.type === 'custom-title' && r.customTitle)
            state.title = r.customTitle;
        else if (r.type === 'ai-title' && r.aiTitle && !state.titleIsCustom)
            state.title = r.aiTitle;
        if (r.type === 'custom-title' && r.customTitle)
            state.titleIsCustom = true;

        const msg = r.message;
        if (msg && typeof msg === 'object' && msg.usage) {
            addUsage(state.usage, msg.usage);
            // Bucket by LOCAL day. Transcript timestamps are UTC, so slicing
            // the ISO string puts an evening's work on tomorrow's date and
            // "today" reads zero from late afternoon onward.
            const day = localDay(Date.parse(r.timestamp));
            if (day) {
                state.byDay[day] ??= emptyUsage();
                addUsage(state.byDay[day], msg.usage);
            }
        }
    }
    return state;
}

function newState(slug, path) {
    const {project, worktree} = describeSlug(slug);
    return {
        slug, path, project, worktree,
        title: null, titleIsCustom: false, branch: null,
        sessionId: sessionIdFromPath(path), cwd: null,
        offset: 0, lastTs: 0,
        usage: emptyUsage(), byDay: {},
    };
}

/**
 * Read `count` bytes starting at `offset`, without pulling in the whole file.
 * Returns null if the file cannot be read. Short reads are looped over, since
 * read_bytes() is permitted to return fewer bytes than asked for.
 */
function readTail(path, offset, count) {
    if (count <= 0)
        return '';
    let stream = null;
    try {
        stream = Gio.File.new_for_path(path).read(null);
        if (offset > 0)
            stream.seek(offset, GLib.SeekType.SET, null);
        const chunks = [];
        let got = 0;
        while (got < count) {
            const b = stream.read_bytes(count - got, null);
            const n = b.get_size();
            if (n === 0)
                break;            // EOF: file shrank under us
            chunks.push(b.get_data());
            got += n;
        }
        const buf = new Uint8Array(got);
        let at = 0;
        for (const c of chunks) {
            buf.set(c, at);
            at += c.length;
        }
        return new TextDecoder().decode(buf);
    } catch {
        return null;
    } finally {
        try { stream?.close(null); } catch { /* already gone */ }
    }
}

/** List <dir>/<slug>/<file>.jsonl paths. */
export function listTranscripts(root) {
    const out = [];
    const dir = GLib.Dir.open?.bind(GLib.Dir);
    try {
        const d = GLib.Dir.open(root, 0);
        let slug;
        while ((slug = d.read_name()) !== null) {
            const sub = GLib.build_filenamev([root, slug]);
            if (!GLib.file_test(sub, GLib.FileTest.IS_DIR))
                continue;
            try {
                const sd = GLib.Dir.open(sub, 0);
                let f;
                while ((f = sd.read_name()) !== null) {
                    if (f.endsWith('.jsonl'))
                        out.push({slug, path: GLib.build_filenamev([sub, f])});
                }
                sd.close();
            } catch { /* unreadable project dir */ }
        }
        d.close();
    } catch { /* no transcripts yet */ }
    void dir;
    return out;
}

/**
 * Incremental scan. `cache` is a Map(path -> state) owned by the caller and
 * reused between polls; only bytes appended since last time are parsed.
 */
export function scanSessions(root, cache, now = Date.now(),
                             budgetBytes = Infinity) {
    const seen = new Set();
    let spent = 0;

    for (const {slug, path} of listTranscripts(root)) {
        seen.add(path);

        let state = cache.get(path);
        if (!state) {
            state = newState(slug, path);
            cache.set(path, state);
        }

        // Stat before reading. This is the whole point of the offset cache:
        // file_get_contents() pulls the entire transcript into memory, and
        // with thousands of them (hundreds of MB each) that allocated over a
        // gigabyte on every poll -- inside gnome-shell, whose next GC then
        // froze the session for 10-15s on unlock. Measured 2026-12-16.
        let size;
        try {
            const info = Gio.File.new_for_path(path).query_info(
                'standard::size', Gio.FileQueryInfoFlags.NONE, null);
            size = info.get_size();
        } catch {
            continue;              // vanished or unreadable
        }

        if (size === state.offset)
            continue;              // untouched since last pass
        if (size < state.offset) { // truncated or rotated: start over
            Object.assign(state, newState(slug, path));
        }

        // Spread a cold scan over several passes. Every path is still put in
        // `seen` above, so deferring a read never makes the prune below drop
        // the entry. `spent > 0` guarantees forward progress on a file that is
        // bigger than the whole budget by itself.
        const want = size - state.offset;
        if (spent > 0 && spent + want > budgetBytes)
            continue;
        spent += want;

        const text = readTail(path, state.offset, want);
        if (text === null)
            continue;
        const {records, leftover} = parseJsonl(text);
        // Rewind to just before the truncated final line rather than saving
        // it: the next pass re-reads those bytes anyway, so carrying them as
        // well both double-counts and corrupts the parse if the tail changed
        // to something other than a continuation of what we saw.
        state.offset = size - new TextEncoder().encode(leftover).length;
        foldRecords(state, records);
    }

    for (const path of [...cache.keys()]) {
        if (!seen.has(path))
            cache.delete(path);
    }

    // Return snapshots, not the live cache entries. The cache is mutated in
    // place by later scans, so handing out references makes an earlier result
    // silently change underneath its holder.
    const sessions = [...cache.values()]
        .map(s => ({
            slug: s.slug, path: s.path, project: s.project,
            worktree: s.worktree, title: s.title, branch: s.branch,
            sessionId: s.sessionId, cwd: s.cwd, lastTs: s.lastTs,
            usage: {...s.usage},
            byDay: Object.fromEntries(
                Object.entries(s.byDay).map(([d, u]) => [d, {...u}])),
        }))
        .sort((a, b) => b.lastTs - a.lastTs);
    const active = sessions.filter(s => now - s.lastTs <= ACTIVE_WINDOW_MS);
    const today = localDay(now);
    const todayUsage = emptyUsage();
    for (const s of sessions) {
        if (s.byDay[today])
            addAcc(todayUsage, s.byDay[today]);
    }

    return {sessions, active, todayUsage, today};
}

export function formatTokens(n) {
    if (n >= 1e9) return `${(n / 1e9).toFixed(1)}B`;
    if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
    if (n >= 1e3) return `${(n / 1e3).toFixed(0)}k`;
    return String(n);
}

export function sessionLabel(s) {
    const base = s.worktree ? `${s.project} · ${s.worktree}` : s.project;
    return s.title ? `${base} — ${s.title}` : base;
}
