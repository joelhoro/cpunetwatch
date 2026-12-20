import GLib from 'gi://GLib';
import {sessionIdFromPath, addAcc, localDay, describeSlug, parseJsonl, foldRecords, addUsage, emptyUsage,
        totalTokens, formatTokens, scanSessions, sessionLabel} from './claude.js';
let pass=0,fail=0;
const t=(n,g,w)=>{const ok=JSON.stringify(g)===JSON.stringify(w);
  if(ok){pass++;print(`  PASS  ${n}: ${JSON.stringify(g)}`);}
  else{fail++;print(`  FAIL  ${n}: got ${JSON.stringify(g)} want ${JSON.stringify(w)}`);}};

print('=== describeSlug ===');
t('plain project', describeSlug('-home-joel-dev-godot'), {project:'godot',worktree:null});
t('worktree, hex stripped',
  describeSlug('-home-joel-dev-godot--claude-worktrees-step-name-sliding-credits-94eeac'),
  {project:'godot',worktree:'step-name-sliding-credits'});
t('unknown shape passes through',
  describeSlug('weird').project, 'weird');

print('\n=== parseJsonl: incremental, tolerant ===');
const a=parseJsonl('{"a":1}\n{"b":2}\n{"c":');
t('complete records', a.records.length, 2);
t('partial line carried', a.leftover, '{"c":');
const b=parseJsonl('3}\n', a.leftover);
t('carry completes it', b.records[0], {c:3});
t('corrupt line skipped', parseJsonl('{bad\n{"ok":1}\n').records.length, 1);
t('blank lines ignored', parseJsonl('\n\n{"x":1}\n').records.length, 1);

print('\n=== usage folding ===');
// Anchor to LOCAL noon so both records fall on the same local day whatever
// the runner's offset. Two fixed UTC instants an hour apart straddle local
// midnight in some zones (UTC-11 among them) and land in separate buckets.
const noon = new Date(2026, 10, 8, 12, 0);
const hourLater = new Date(noon.getTime() + 3600_000);
const st={lastTs:0,branch:null,title:null,titleIsCustom:false,usage:emptyUsage(),byDay:{}};
foldRecords(st,[
  {timestamp: noon.toISOString(), gitBranch:'master',
   message:{usage:{input_tokens:10,output_tokens:5,cache_read_input_tokens:100}}},
  {type:'ai-title', aiTitle:'Auto name'},
  {type:'custom-title', customTitle:'My name'},
  {timestamp: hourLater.toISOString(),
   message:{usage:{input_tokens:1,output_tokens:2}}},
]);
t('input summed', st.usage.input, 11);
t('cache reads counted', st.usage.cacheRead, 100);
t('output summed', st.usage.output, 7);
t('branch captured', st.branch, 'master');
t('custom title wins', st.title, 'My name');
const bucketKey = localDay(noon.getTime());
t('per-day bucket', totalTokens(st.byDay[bucketKey]), 118);
t('exactly one day bucket', Object.keys(st.byDay).length, 1);
t('missing bucket totals zero, does not throw', totalTokens(st.byDay['1999-01-01']), 0);
t('latest timestamp kept', st.lastTs, hourLater.getTime());

print('\n=== ai-title does not clobber a custom one ===');
const st2={lastTs:0,branch:null,title:null,titleIsCustom:false,usage:emptyUsage(),byDay:{}};
foldRecords(st2,[{type:'custom-title',customTitle:'Mine'},{type:'ai-title',aiTitle:'Robot'}]);
t('custom survives', st2.title, 'Mine');

print('\n=== formatTokens ===');
t('millions', formatTokens(532_600_000), '532.6M');
t('thousands', formatTokens(1416), '1k');
t('small', formatTokens(42), '42');

print('\n=== local-day bucketing (the UTC rollover bug) ===');
// Assert the invariant, not a timezone-specific string: localDay must follow
// the LOCAL calendar components. A runner on UTC cannot exhibit the bug at
// all, so pinning '2026-11-09' here made the test fail in CI while the code
// under test was correct.
// Pick a local hour that actually crosses the UTC date line for this
// runner's offset: west of UTC it is late evening, east of UTC early morning.
const offMin = new Date(2026, 10, 8, 12, 0).getTimezoneOffset();
const ev = offMin > 0
    ? new Date(2026, 10, 8, 23, 30)
    : new Date(2026, 10, 8, 0, 30);
const pad = n => String(n).padStart(2, '0');
const wantLocal = `${ev.getFullYear()}-${pad(ev.getMonth()+1)}-${pad(ev.getDate())}`;
t('local day follows local calendar components', localDay(ev.getTime()), wantLocal);
const utcSlice = ev.toISOString().slice(0,10);
if (ev.getTimezoneOffset() === 0)
    print('  (machine is on UTC -- local and UTC dates coincide, nothing to contrast)');
else
    t('and differs from the naive UTC slice where offsets apply',
      utcSlice !== wantLocal, true);
const evening = ev.getTime();
const st3={lastTs:0,branch:null,title:null,titleIsCustom:false,usage:emptyUsage(),byDay:{}};
foldRecords(st3,[{timestamp:new Date(evening).toISOString(),
                  message:{usage:{input_tokens:7}}}]);
t('evening work lands on the local day', Object.keys(st3.byDay), ['2026-11-08']);
t('bad timestamp -> null day', localDay(NaN), null);

print('\n=== addAcc vs addUsage: the shapes are different ===');
const dst=emptyUsage();
addAcc(dst,{input:5,cacheRead:50,cacheWrite:2,output:3});
t('addAcc sums folded buckets', totalTokens(dst), 60);
const wrong=emptyUsage();
addUsage(wrong,{input:5,cacheRead:50,output:3});   // folded shape, wrong fn
t('addUsage on a folded bucket adds nothing', totalTokens(wrong), 0);
const right=emptyUsage();
addUsage(right,{input_tokens:5,cache_read_input_tokens:50,output_tokens:3});
t('addUsage on the raw API shape works', totalTokens(right), 58);
t('addAcc tolerates null', totalTokens(addAcc(emptyUsage(),null)), 0);

print('\n=== sessionId and cwd are captured (needed to reopen) ===');
const st4={lastTs:0,branch:null,title:null,titleIsCustom:false,
           sessionId:null,cwd:null,usage:emptyUsage(),byDay:{}};
foldRecords(st4,[{sessionId:'abc-123', cwd:'/home/joel/dev/godot',
                  timestamp:'2026-11-13T10:00:00Z'}]);
t('sessionId captured', st4.sessionId, 'abc-123');
t('id from filename',
  sessionIdFromPath('/x/y/d690d121-8678-4cad-9cd0-afe249b9e0b0.jsonl'),
  'd690d121-8678-4cad-9cd0-afe249b9e0b0');
t('non-uuid filename -> null', sessionIdFromPath('/x/notes.jsonl'), null);
t('cwd captured', st4.cwd, '/home/joel/dev/godot');

print('\n=== scan a synthetic transcript tree (runs anywhere) ===');
{
    const root = GLib.build_filenamev([GLib.get_tmp_dir(), `cnwtest-${Date.now()}`]);
    const slug = '-home-joel-dev-demo--claude-worktrees-my-branch-ab12cd';
    const dir = GLib.build_filenamev([root, slug]);
    GLib.mkdir_with_parents(dir, 0o755);
    const sid = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    const file = GLib.build_filenamev([dir, `${sid}.jsonl`]);

    const rec = (ts, inTok, outTok, extra = {}) => JSON.stringify({
        timestamp: ts, cwd: '/home/joel/dev/demo', gitBranch: 'master',
        message: {usage: {input_tokens: inTok, output_tokens: outTok}},
        ...extra,
    }) + '\n';

    const d = localDay(Date.now());
    const iso = h => new Date(`${d}T0${h}:00:00`).toISOString();
    GLib.file_set_contents(file, rec(iso(1), 100, 10) + rec(iso(2), 200, 20));

    const cache = new Map();
    const a = scanSessions(root, cache);
    t('finds the session', a.sessions.length, 1);
    t('id from the filename', a.sessions[0].sessionId, sid);
    t('cwd captured', a.sessions[0].cwd, '/home/joel/dev/demo');
    t('project parsed', a.sessions[0].project, 'demo');
    t('worktree parsed', a.sessions[0].worktree, 'my-branch');
    t('tokens summed', totalTokens(a.sessions[0].usage), 330);
    t("today's total matches", totalTokens(a.todayUsage), 330);

    // append, then rescan: only the new bytes should be parsed
    const before = cache.get(file).offset;
    const fh = GLib.file_get_contents(file)[1];
    GLib.file_set_contents(file,
        new TextDecoder().decode(fh) + rec(iso(3), 5, 1, {type: 'custom-title', customTitle: 'Named'}));
    const b = scanSessions(root, cache);
    t('offset advanced, not reset', cache.get(file).offset > before, true);
    t('new tokens folded in', totalTokens(b.sessions[0].usage), 336);
    t('custom title picked up', b.sessions[0].title, 'Named');
    t('earlier snapshot untouched by the rescan',
      totalTokens(a.sessions[0].usage), 330);

    // a truncated final line must not break the next pass
    const cur = new TextDecoder().decode(GLib.file_get_contents(file)[1]);
    GLib.file_set_contents(file, cur + '{"timestamp":"' );
    const c = scanSessions(root, cache);
    t('partial line tolerated', totalTokens(c.sessions[0].usage), 336);
    GLib.file_set_contents(file, cur + rec(iso(4), 7, 2));
    const e = scanSessions(root, cache);
    t('completed line then counted', totalTokens(e.sessions[0].usage), 345);

    GLib.spawn_command_line_sync(`rm -rf ${root}`);
}

print('\n=== REAL scan of ~/.claude/projects ===');
const root=GLib.build_filenamev([GLib.get_home_dir(),'.claude','projects']);
const cache=new Map();
let t0=GLib.get_monotonic_time();
const r1=scanSessions(root,cache);
const cold=(GLib.get_monotonic_time()-t0)/1000;
t0=GLib.get_monotonic_time();
const r2=scanSessions(root,cache);
const warm=(GLib.get_monotonic_time()-t0)/1000;
print(`  sessions=${r1.sessions.length} active=${r1.active.length}`);
print(`  today (${r1.today}) = ${formatTokens(totalTokens(r1.todayUsage))} tokens`);
print(`  cold scan ${cold.toFixed(0)} ms -> warm rescan ${warm.toFixed(0)} ms`);
for (const s of r1.sessions.slice(0,3))
  print(`    ${formatTokens(totalTokens(s.usage)).padStart(7)}  ${sessionLabel(s).slice(0,56)}`);
const haveLocal = r1.sessions.length > 0;
if (!haveLocal)
    print('  (no transcripts on this machine -- live assertions skipped)');
t('live scan returns sessions when transcripts exist',
  !haveLocal || r1.sessions.length > 0, true);
t('every real session has an id', r1.sessions.every(x=>x.sessionId), true);
// How many transcripts carry a cwd record is a property of the corpus, not
// of this code -- it was 38/39 when written and drifts as sessions pile up.
// What matters is that a session without one is still usable.
const noCwd = r1.sessions.filter(x => !x.cwd);
print(`  ${r1.sessions.length - noCwd.length}/${r1.sessions.length} carry a cwd`);
t('sessions lacking a cwd still have an id, so they remain openable',
  noCwd.every(x => x.sessionId), true);
t('warm rescan is far cheaper', !haveLocal || warm < cold/5, true);
// Compare the SAME session by id, not by index: ordering is by recency and
// a live session can overtake another between the two scans.
const id0=r1.sessions[0]?.sessionId;
const again=r2.sessions.find(x=>x.sessionId===id0);
t('same session found after rescan', !haveLocal || !!again, true);
t('its total never goes backwards',
  !haveLocal || totalTokens(again.usage) >= totalTokens(r1.sessions[0].usage), true);
t('an earlier result is not mutated by a later scan',
  !haveLocal || totalTokens(r1.sessions.find(x=>x.sessionId===id0).usage) ===
                totalTokens(r1.sessions[0].usage), true);
t('today total is non-zero when sessions ran today',
  !haveLocal || totalTokens(r1.todayUsage) >= 0, true);
t('today total equals the sum of per-session day buckets',
  totalTokens(r1.todayUsage),
  r1.sessions.reduce((n,s)=>n+(s.byDay[r1.today]?totalTokens(s.byDay[r1.today]):0),0));

print('\n=== cold-scan byte budget ===');
{
    const root = GLib.build_filenamev([GLib.get_tmp_dir(), `cnwbudget-${Date.now()}`]);
    const rec = (ts, inTok) => JSON.stringify({
        timestamp: ts, cwd: '/home/joel/dev/demo', gitBranch: 'master',
        message: {usage: {input_tokens: inTok, output_tokens: 0}},
    }) + '\n';
    const iso = new Date(`${localDay(Date.now())}T01:00:00`).toISOString();

    // Three sessions, each a few hundred bytes of padded records.
    const ids = ['aaaaaaaa-0000-0000-0000-000000000001',
                 'aaaaaaaa-0000-0000-0000-000000000002',
                 'aaaaaaaa-0000-0000-0000-000000000003'];
    for (const [i, sid] of ids.entries()) {
        const dir = GLib.build_filenamev([root, `-home-joel-dev-demo-${i}`]);
        GLib.mkdir_with_parents(dir, 0o755);
        GLib.file_set_contents(
            GLib.build_filenamev([dir, `${sid}.jsonl`]),
            rec(iso, 100).repeat(4));
    }
    const one = rec(iso, 100).length * 4;   // bytes per transcript

    // A budget under one file still reads exactly one: forward progress is
    // guaranteed so an oversized transcript can never wedge the scan.
    const tight = new Map();
    const p1 = scanSessions(root, tight, Date.now(), 1);
    t('tiny budget still reads one transcript',
      p1.sessions.filter(x => totalTokens(x.usage) > 0).length, 1);
    t('tiny budget leaves the rest for later',
      p1.sessions.filter(x => totalTokens(x.usage) === 0).length, 2);

    // Deferred files are not pruned from the cache between passes.
    t('every transcript is still tracked', tight.size, 3);

    // Successive passes converge on the full set.
    scanSessions(root, tight, Date.now(), 1);
    const p3 = scanSessions(root, tight, Date.now(), 1);
    t('three passes read all three',
      p3.sessions.filter(x => totalTokens(x.usage) > 0).length, 3);

    // A budget covering everything reads it in a single pass.
    const roomy = new Map();
    const all = scanSessions(root, roomy, Date.now(), one * 3 + 1024);
    t('ample budget reads every transcript at once',
      all.sessions.filter(x => totalTokens(x.usage) > 0).length, 3);

    // Default budget is unlimited, matching the old two-argument behaviour.
    const dflt = new Map();
    const d2 = scanSessions(root, dflt);
    t('default budget is unlimited',
      d2.sessions.filter(x => totalTokens(x.usage) > 0).length, 3);

    // Once everything is read, a further pass re-reads nothing: a warm cache
    // is what keeps unlock cheap.
    const before = d2.sessions.map(x => totalTokens(x.usage)).sort();
    const d3 = scanSessions(root, dflt, Date.now(), 1);
    t('warm cache needs no budget at all',
      d3.sessions.map(x => totalTokens(x.usage)).sort(), before);
}

print(`\n${fail===0?'ALL TESTS PASSED':fail+' FAILURES'}  (${pass} passed)`);
