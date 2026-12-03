#!/usr/bin/env node
/**
 * Helper for the unattended weekly power-rankings run.
 * Every step is ONE plain command with no shell pipeline, so a scheduled run never
 * stops on a permission prompt:
 *   node /abs/path/scripts/pr-run.js status
 *   node /abs/path/scripts/pr-run.js save-live --week N
 *   node /abs/path/scripts/pr-run.js restore-pickups --week N
 *   node /abs/path/scripts/pr-run.js validate --week N
 *   node /abs/path/scripts/pr-run.js wait-live --week N [--finalized]
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const https = require('https');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const args = process.argv.slice(2);
const cmd = args[0];
const argVal = (k, d) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : d; };
const SEASON = parseInt(argVal('--season', String(new Date().getMonth() >= 7 ? new Date().getFullYear() : new Date().getFullYear() - 1)), 10);
const WEEK = parseInt(argVal('--week', '0'), 10);
const SITE = argVal('--site', 'https://fadunkadunk.up.railway.app/');
const DIR = path.join(ROOT, 'data', 'power-rankings', String(SEASON));
const rel = w => `data/power-rankings/${SEASON}/week-${String(w).padStart(2, '0')}.json`;
const weekFile = w => path.join(ROOT, rel(w));
const LIVE_DIR = path.join(os.tmpdir(), 'fadunkadunk-pr');
const liveFile = w => path.join(LIVE_DIR, `week-${String(w).padStart(2, '0')}-live.json`);
const git = (...a) => { try { return execFileSync('git', ['-C', ROOT, ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim(); } catch (e) { return null; } };
const load = f => JSON.parse(fs.readFileSync(f, 'utf8'));
const needWeek = () => { if (!WEEK) { console.error('--week N is required'); process.exit(1); } };

function describe(w) {
    const f = weekFile(w);
    if (!fs.existsSync(f)) return { week: w, exists: false };
    const d = load(f);
    const c = d.commentary || {};
    return {
        week: w, exists: true, finalized: !!d.finalized, hasIntro: !!c.intro,
        blurbs: d.teams.filter(t => t.commentary).length, featured: Array.isArray(c.featured) ? c.featured.length : 0,
        pickups: ((d.receipts || {}).pickups || []).length, generatedAt: d.generatedAt || null,
        published: !!git('log', '--oneline', '-1', '--', rel(w))
    };
}

if (cmd === 'status') {
    let L = 0;
    const idx = git('show', 'HEAD:data/power-rankings/index.json');
    try { const j = JSON.parse(idx); if (j.latest && j.latest.season === SEASON) L = j.latest.week; } catch (e) { /* no committed index */ }
    const cur = L ? describe(L) : null;
    const next = describe(L + 1);
    let target, mode;
    if (cur && cur.exists && !cur.finalized) { target = L; mode = 'RE-FINALIZATION of an already published week (do not re-email)'; }
    else {
        target = L + 1;
        if (next.exists && next.hasIntro && next.blurbs === 12 && next.finalized) mode = 'FINISHED LOCAL DRAFT: skip the build, go to validate, publish and email';
        else if (next.exists && next.hasIntro) mode = 'LOCAL DRAFT WITH COMMENTARY, never published: rebuild, re-check its numbers, then publish and email as a new week';
        else mode = 'NEW WEEK: build, research, write, publish and email';
    }
    if (target > 14) mode = 'REGULAR SEASON OVER: do nothing';
    console.log(`season ${SEASON}`);
    console.log(`committed latest week (L): ${L}`);
    if (cur) console.log(`week ${L}: ${JSON.stringify(cur)}`);
    console.log(`week ${L + 1}: ${JSON.stringify(next)}`);
    console.log(`TARGET WEEK: ${target}`);
    console.log(`MODE: ${mode}`);
    console.log(`uncommitted changes:\n${git('status', '--short') || '(none)'}`);
} else if (cmd === 'save-live') {
    needWeek();
    fs.mkdirSync(LIVE_DIR, { recursive: true });
    fs.copyFileSync(weekFile(WEEK), liveFile(WEEK));
    const d = load(liveFile(WEEK));
    console.log(`Saved live copy to ${liveFile(WEEK)} (pickups ${((d.receipts || {}).pickups || []).length}, finalized ${d.finalized})`);
} else if (cmd === 'restore-pickups') {
    needWeek();
    const d = load(weekFile(WEEK));
    const have = ((d.receipts || {}).pickups || []).length;
    if (have) { console.log(`Final build already has ${have} pickups; nothing to restore`); process.exit(0); }
    if (!fs.existsSync(liveFile(WEEK))) { console.log('No live copy saved; pickups stay empty (diff rosters against last week instead)'); process.exit(0); }
    const live = ((load(liveFile(WEEK)).receipts || {}).pickups || []);
    if (!live.length) { console.log('Live copy also has 0 pickups (diff rosters against last week instead)'); process.exit(0); }
    d.receipts.pickups = live;
    fs.writeFileSync(weekFile(WEEK), JSON.stringify(d, null, 1));
    console.log(`Restored ${live.length} pickups from the live copy`);
} else if (cmd === 'validate') {
    needWeek();
    const d = load(weekFile(WEEK));
    const c = d.commentary || {};
    const problems = [];
    if (!c.intro) problems.push('commentary.intro is empty');
    if (!c.outro) problems.push('commentary.outro is empty');
    if (c.author !== 'Claude') problems.push('commentary.author should be "Claude"');
    if (!Array.isArray(c.featured) || c.featured.length !== 3) problems.push('commentary.featured must list exactly three award keys');
    else for (const k of c.featured) { if (!d.awards || !d.awards[k]) problems.push(`featured key "${k}" is not in awards`); if (!c.awards || !c.awards[k]) problems.push(`featured key "${k}" has no blurb in commentary.awards`); }
    const missing = d.teams.filter(t => !t.commentary).map(t => t.owner);
    if (missing.length) problems.push(`teams without commentary: ${missing.join(', ')}`);
    const texts = [['intro', c.intro], ['outro', c.outro], ...Object.entries(c.awards || {}).map(([k, v]) => [`awards.${k}`, v]), ...d.teams.map(t => [`team ${t.owner}`, t.commentary])];
    for (const [where, t] of texts) {
        if (!t) continue;
        for (const m of String(t).matchAll(/\b(model|algorithm|formula)\b|\b(?:19|20)\d\d\b|—/gi)) problems.push(`${where}: remove "${m[0]}" (near "${String(t).slice(Math.max(0, m.index - 30), m.index + 30)}")`);
    }
    // Injury tags are ESPN's status after the games. A starter who scored anything played, so his tag
    // cannot be written up as a lineup decision ("ruled out", "on a questionable tag", ...).
    const lastName = n => n.split(' ').filter(x => !/^(Jr\.?|Sr\.?|II|III|IV|V)$/.test(x)).pop();
    const playedHurt = d.teams.flatMap(t => ((t.thisWeek || {}).starters || []).filter(p => p.injury && !['ACTIVE', 'NORMAL'].includes(p.injury) && p.pts !== 0).map(p => ({ ...p, owner: t.owner, last: lastName(p.name) })));
    const TAG_AS_DECISION = /\b(?:had been |was |been )?ruled out\b|\bwho was out\b|\bwas inactive\b|\bon an? \w+ tag\b|\b(?:questionable|doubtful|out) tag\b/i;
    for (const [where, t] of texts) {
        if (!t) continue;
        const mine = where.startsWith('team ') ? playedHurt.filter(p => `team ${p.owner}` === where) : playedHurt;
        for (const sentence of String(t).split(/(?<=[.!?])\s+/)) {
            const hit = sentence.match(TAG_AS_DECISION);
            if (!hit) continue;
            const full = mine.filter(p => sentence.includes(p.name.replace(/ (Jr\.?|Sr\.?|II|III|IV|V)$/, '')));
            const who = full.length ? full : mine.filter(p => sentence.includes(p.last));
            if (who.length) problems.push(`${where}: "${hit[0]}" next to ${who.map(p => `${p.name} (${p.pts} points)`).join(', ')}, who played this week, so the tag came during or after the game. Do not present it as a lineup decision; drop it or call it bad luck.`);
        }
    }
    if (problems.length) { console.log('PROBLEMS:\n- ' + problems.join('\n- ')); process.exit(1); }
    console.log(`ok: week ${WEEK} commentary is complete (finalized ${d.finalized}, ${texts.filter(x => x[1]).map(x => String(x[1]).split(/\s+/).length).reduce((a, b) => a + b, 0)} words)`);
} else if (cmd === 'wait-live') {
    needWeek();
    const wantFinal = args.includes('--finalized');
    const url = wantFinal ? `${SITE}${rel(WEEK)}` : `${SITE}data/power-rankings/index.json`;
    const get = () => new Promise(res => https.get(`${url}?t=${Date.now()}`, { timeout: 10000 }, r => { let b = ''; r.on('data', x => b += x); r.on('end', () => res(b)); }).on('error', () => res('')).on('timeout', function () { this.destroy(); res(''); }));
    const ok = body => { try { const j = JSON.parse(body); return wantFinal ? j.week === WEEK && j.finalized === true : ((j.seasons || {})[SEASON] || {}).weeks.includes(WEEK); } catch (e) { return false; } };
    (async () => {
        for (let i = 0; i < 10; i++) {
            if (ok(await get())) { console.log(`live: week ${WEEK} is on the site${wantFinal ? ' and marked final' : ''}`); return; }
            await new Promise(r => setTimeout(r, 10000));
        }
        console.log(`not live yet after 100 seconds (run this once more, then move on)`);
    })();
} else {
    console.error('Usage: pr-run.js status | save-live --week N | restore-pickups --week N | validate --week N | wait-live --week N [--finalized]');
    process.exit(1);
}
