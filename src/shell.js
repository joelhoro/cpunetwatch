/* shell.js -- gnome-shell's own memory, read from inside gnome-shell.
 *
 * The extension runs in the gnome-shell process, so /proc/self IS the thing
 * being measured. No pid lookup, no subprocess, no permissions problem.
 *
 * Why this metric earns a place in the panel: gnome-shell runs a full
 * SpiderMonkey garbage collection when the lock screen is dismissed, and the
 * collection blocks the main thread -- the same thread that delivers mouse and
 * keyboard events. The pause scales with the live JS heap, so a shell that has
 * grown over days turns every unlock into a multi-second freeze that looks
 * exactly like failing hardware. Measured on this machine: 822 MB after a
 * fresh login unlocked promptly, 1520 MB after five days took 23 seconds.
 *
 * RSS is the headline number because it is free to read. Pss_Anon is the
 * better proxy for the JS heap (it excludes file-backed pages and shares), but
 * smaps_rollup makes the kernel walk the page tables, so it is read on the
 * same slow poll rather than every tick.
 *
 * Imports only GLib, so it runs under plain gjs for testing.
 */

import GLib from 'gi://GLib';

export const SHELL_STATE = {
    OK:       'ok',
    WARN:     'warn',
    CRITICAL: 'critical',
    UNKNOWN:  'unknown',
};

/* A fresh shell with a busy session sits near 800 MB, so these are set above
 * that rather than at some abstract "large". CRITICAL_MB is where the unlock
 * pause was measured in the tens of seconds. */
export const WARN_MB = 1100;
export const CRITICAL_MB = 1500;

/* Linux reports process start time in clock ticks. USER_HZ is 100 on every
 * architecture Linux currently ships with a 1000 Hz-independent userspace ABI;
 * GLib exposes no sysconf binding, so it is assumed. A wrong value here only
 * skews the displayed uptime, never the memory figures. */
const USER_HZ = 100;

function readFile(path) {
    try {
        const [ok, bytes] = GLib.file_get_contents(path);
        return ok ? new TextDecoder().decode(bytes) : null;
    } catch {
        return null;
    }
}

/** kB-suffixed /proc field -> MB, or null when absent. */
function fieldMb(text, name) {
    const m = new RegExp(`^${name}:\\s+(\\d+)\\s+kB`, 'm').exec(text ?? '');
    return m ? Math.round(parseInt(m[1], 10) / 1024) : null;
}

/**
 * Current memory of this process.
 *   {rssMb, swapMb, anonMb, uptimeSec}
 * anonMb is null when smaps_rollup is unavailable; callers fall back to rss.
 */
export function readShellMemory(withAnon = true) {
    const status = readFile('/proc/self/status');
    const out = {
        rssMb: fieldMb(status, 'VmRSS'),
        swapMb: fieldMb(status, 'VmSwap'),
        anonMb: null,
        uptimeSec: null,
    };

    if (withAnon)
        out.anonMb = fieldMb(readFile('/proc/self/smaps_rollup'), 'Anonymous');

    const stat = readFile('/proc/self/stat');
    const up = readFile('/proc/uptime');
    if (stat && up) {
        /* comm can contain spaces and parentheses, so fields are counted from
         * after the final ')' rather than by splitting the whole line. */
        const tail = stat.slice(stat.lastIndexOf(')') + 2).split(/\s+/);
        const startTicks = parseInt(tail[19], 10);   // field 22 overall
        const bootSec = parseFloat(up.split(/\s+/)[0]);
        if (Number.isFinite(startTicks) && Number.isFinite(bootSec))
            out.uptimeSec = Math.max(0, Math.round(bootSec - startTicks / USER_HZ));
    }

    return out;
}

/** "1.5 GB" above a gigabyte, "822 MB" below it. */
export function formatMem(mb) {
    if (mb === null || mb === undefined || Number.isNaN(mb))
        return '--';
    return mb >= 1024
        ? `${(mb / 1024).toFixed(mb >= 10240 ? 0 : 1)} GB`
        : `${Math.round(mb)} MB`;
}

/** "5d 2h" / "3h 14m" / "12m" -- two units is enough to judge drift by. */
export function formatUptime(sec) {
    if (sec === null || sec === undefined || Number.isNaN(sec))
        return '--';
    const d = Math.floor(sec / 86400);
    const h = Math.floor((sec % 86400) / 3600);
    const m = Math.floor((sec % 3600) / 60);
    if (d) return `${d}d ${h}h`;
    if (h) return `${h}h ${m}m`;
    return `${m}m`;
}

/** Compact panel form: "1.5G" / "822M". */
export function panelMem(mb) {
    if (mb === null || mb === undefined || Number.isNaN(mb))
        return '--';
    return mb >= 1024 ? `${(mb / 1024).toFixed(1)}G` : `${Math.round(mb)}M`;
}

/**
 * MB/day implied by the series, from its oldest usable sample to its newest.
 * Returns null until there is enough span to divide by (an hour), so a fresh
 * series does not report a wild rate from two adjacent points.
 */
export function growthMbPerDay(series, rangeMs = 24 * 3_600_000, nowMs = Date.now()) {
    if (!series)
        return null;
    const {points} = series.query(rangeMs, nowMs);
    const used = points.filter(p => !p.empty && p.avg !== null);
    if (used.length < 2)
        return null;

    const first = used[0], last = used[used.length - 1];
    const spanMs = last.t - first.t;
    if (spanMs < 3_600_000)
        return null;

    return ((last.avg - first.avg) / spanMs) * 86_400_000;
}

/** Days until `mb` reaches CRITICAL_MB at the current rate; null if never. */
export function daysToCritical(mb, perDay) {
    if (!perDay || perDay <= 0 || mb === null || mb >= CRITICAL_MB)
        return null;
    return (CRITICAL_MB - mb) / perDay;
}

/**
 * State plus a sentence that says what the number means for the user, not what
 * the number is -- the figure is already on screen next to it.
 */
export function classifyShell(mem, perDay = null) {
    const mb = mem?.anonMb ?? mem?.rssMb ?? null;
    if (mb === null) {
        return {
            state: SHELL_STATE.UNKNOWN,
            verdict: 'Could not read gnome-shell memory from /proc/self.',
            mb: null,
        };
    }

    const state = mb >= CRITICAL_MB ? SHELL_STATE.CRITICAL
        : mb >= WARN_MB ? SHELL_STATE.WARN
            : SHELL_STATE.OK;

    const drift = perDay !== null && perDay > 20
        ? ` Growing about ${formatMem(Math.round(perDay))} a day.`
        : '';

    const verdict = {
        [SHELL_STATE.OK]:
            `Shell memory is normal, so unlocking should be immediate.${drift}`,
        [SHELL_STATE.WARN]:
            'The shell has grown enough that unlocking will start to stall ' +
            `while its JS heap is collected.${drift} Logging out resets it.`,
        [SHELL_STATE.CRITICAL]:
            'Unlocking the screen will freeze for many seconds: the shell ' +
            'pauses to collect a heap this large, blocking mouse and ' +
            `keyboard.${drift} Log out and back in to clear it.`,
    }[state];

    return {state, verdict, mb};
}
