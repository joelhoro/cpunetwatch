#!/usr/bin/env python3
"""Watch the raw kernel input devices for Fn-row / hotkey events.

Usage: python3 tools/fnwatch.py [seconds]

Reads evdev directly, so it sees key presses regardless of which window has
focus and regardless of whether GNOME acts on them. Used to tell apart "the
hotkey does nothing" (a binding problem) from "the hotkey sends nothing" (the
embedded controller is not delivering it).

Brightness keys normally appear on Video Bus and/or Asus WMI hotkeys; volume
and mute on the AT keyboard as KEY_VOLUMEUP / KEY_VOLUMEDOWN / KEY_MUTE.
Silence on all of them while ordinary keys still register points at the EC.
"""

import os, select, struct, sys, time

FMT = 'qqHHi'; SZ = struct.calcsize(FMT)
DEVS = {2:'AT kbd', 7:'Intel HID', 8:'Intel 5btn', 9:'Asus WMI', 10:'Video Bus'}
NAMES = {
 59:'F1',60:'F2',61:'F3',62:'F4',63:'F5',64:'F6',65:'F7',66:'F8',67:'F9',68:'F10',87:'F11',88:'F12',
 113:'MUTE',114:'VOLUMEDOWN',115:'VOLUMEUP',224:'BRIGHTNESSDOWN',225:'BRIGHTNESSUP',
 190:'F20/micmute',248:'MICMUTE',228:'KBDILLUMTOGGLE',229:'KBDILLUMDOWN',230:'KBDILLUMUP',
 418:'ZOOMIN',419:'ZOOMOUT',431:'TOUCHPAD_TOGGLE',120:'SCALE',}
TYPES = {1:'EV_KEY',4:'EV_MSC',5:'EV_SW',0:'EV_SYN'}

fds = {}
for n, label in DEVS.items():
    p = f'/dev/input/event{n}'
    try: fds[os.open(p, os.O_RDONLY | os.O_NONBLOCK)] = label
    except OSError as e: print(f'skip {p}: {e}')

print('Watching %d devices. Press the Fn-row keys now.' % len(fds), flush=True)
end = time.time() + float(sys.argv[1] if len(sys.argv) > 1 else 25)
seen = 0
while time.time() < end:
    r, _, _ = select.select(list(fds), [], [], 0.5)
    for fd in r:
        try: data = os.read(fd, SZ * 64)
        except OSError: continue
        for i in range(0, len(data) - SZ + 1, SZ):
            _, _, t, c, v = struct.unpack(FMT, data[i:i+SZ])
            if t == 0: continue
            if t == 1 and v == 0: continue   # key release
            nm = NAMES.get(c, f'code {c}')
            print(f'  [{fds[fd]:11s}] {TYPES.get(t,t):7s} {nm:18s} value={v}', flush=True)
            seen += 1
print(f'--- done, {seen} events ---', flush=True)
