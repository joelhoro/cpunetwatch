import {Series} from './history.js';
import {readShellMemory, formatMem, panelMem, growthMbPerDay, daysToCritical,
        classifyShell, formatUptime, SHELL_STATE, WARN_MB, CRITICAL_MB} from './shell.js';
let pass=0,fail=0;
const t=(n,g,w)=>{const ok=JSON.stringify(g)===JSON.stringify(w);
  if(ok){pass++;print(`  PASS  ${n}: ${JSON.stringify(g)}`);}
  else{fail++;print(`  FAIL  ${n}: got ${JSON.stringify(g)} want ${JSON.stringify(w)}`);}};

print('=== reading this very process ===');
const m = readShellMemory();
print(`  rss=${m.rssMb}MB anon=${m.anonMb}MB swap=${m.swapMb}MB up=${m.uptimeSec}s`);
t('rss is a positive number', typeof m.rssMb === 'number' && m.rssMb > 0, true);
t('swap is readable (may be 0)', typeof m.swapMb === 'number', true);
t('uptime is non-negative', m.uptimeSec >= 0, true);
t('uptime is not absurd (< 1 year)', m.uptimeSec < 31536000, true);
t('anon omitted when not asked', readShellMemory(false).anonMb, null);

print('\n=== formatting ===');
t('megabytes below 1 GB', formatMem(822), '822 MB');
t('one decimal in the GB range', formatMem(1520), '1.5 GB');
t('no decimal past 10 GB', formatMem(11264), '11 GB');
t('null is a dash', formatMem(null), '--');
t('panel form, MB', panelMem(822), '822M');
t('panel form, GB', panelMem(1536), '1.5G');
t('panel form, null', panelMem(null), '--');

print('\n=== uptime formatting ===');
t('days and hours', formatUptime(5*86400 + 2*3600 + 30*60), '5d 2h');
t('hours and minutes', formatUptime(3*3600 + 14*60), '3h 14m');
t('minutes only', formatUptime(12*60 + 30), '12m');
t('zero', formatUptime(0), '0m');
t('null', formatUptime(null), '--');

print('\n=== growth rate ===');
const now = Date.UTC(2026, 11, 12, 12, 0, 0);
const s = new Series();
/* 24 h apart, +240 MB: a clean 240 MB/day */
s.push(now - 24*3600_000, 800, 0);
s.push(now, 1040, 0);
const rate = growthMbPerDay(s, 24*3600_000, now);
print(`  measured rate: ${rate === null ? 'null' : rate.toFixed(1)} MB/day`);
t('rate is recovered from two points a day apart', Math.round(rate), 240);

const flat = new Series();
flat.push(now - 24*3600_000, 900, 0);
flat.push(now, 900, 0);
t('a flat series reports no growth', Math.round(growthMbPerDay(flat, 24*3600_000, now)), 0);

const brief = new Series();
brief.push(now - 60_000, 800, 0);
brief.push(now, 900, 0);
t('under an hour of span reports null, not a wild rate',
  growthMbPerDay(brief, 24*3600_000, now), null);
t('an empty series reports null', growthMbPerDay(new Series(), 24*3600_000, now), null);
t('a null series is tolerated', growthMbPerDay(null), null);

print('\n=== projection ===');
t('days to critical at a known rate', Math.round(daysToCritical(1000, 200)), 3);
t('already critical -> null', daysToCritical(CRITICAL_MB, 200), null);
t('shrinking -> null', daysToCritical(1000, -50), null);
t('no rate -> null', daysToCritical(1000, null), null);

print('\n=== classification ===');
const mk = anonMb => ({rssMb: anonMb + 90, anonMb, swapMb: 0, uptimeSec: 3600});
t('fresh shell -> ok', classifyShell(mk(822)).state, SHELL_STATE.OK);
t('at the warn line -> warn', classifyShell(mk(WARN_MB)).state, SHELL_STATE.WARN);
t('at the critical line -> critical', classifyShell(mk(CRITICAL_MB)).state, SHELL_STATE.CRITICAL);
t('just below critical -> warn', classifyShell(mk(CRITICAL_MB - 1)).state, SHELL_STATE.WARN);
t('the measured 1520 MB freeze case is critical', classifyShell(mk(1520)).state, SHELL_STATE.CRITICAL);
t('unreadable -> unknown',
  classifyShell({rssMb: null, anonMb: null}).state, SHELL_STATE.UNKNOWN);
t('null memory -> unknown', classifyShell(null).state, SHELL_STATE.UNKNOWN);
t('prefers anon over rss', classifyShell(mk(1300)).mb, 1300);
t('falls back to rss when anon is absent',
  classifyShell({rssMb: 1300, anonMb: null, swapMb: 0}).mb, 1300);
t('critical verdict names the freeze',
  classifyShell(mk(1700)).verdict.includes('freeze'), true);
t('ok verdict promises an immediate unlock',
  classifyShell(mk(500)).verdict.includes('immediate'), true);
t('drift is mentioned when meaningful',
  classifyShell(mk(1300), 240).verdict.includes('a day'), true);
t('trivial drift is not mentioned',
  classifyShell(mk(1300), 5).verdict.includes('a day'), false);

print(`\n${fail===0?'ALL TESTS PASSED':fail+' FAILURES'}  (${pass} passed)`);
