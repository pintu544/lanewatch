import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { validateConfig, probeLane, guardRestart, loadState, saveState } from '../skills/lanewatch/scripts/lib.mjs';
import { act } from '../skills/lanewatch/scripts/act.mjs';
import { renderReport } from '../skills/lanewatch/scripts/report.mjs';

const NOW = Date.parse('2026-12-21T10:00:00Z');
function fixture({ hb = [], cp = null, pid = null } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'lanewatch-'));
  mkdirSync(join(dir, 'lane'), { recursive: true });
  writeFileSync(join(dir, 'lane/heartbeat.jsonl'), hb.map(r => JSON.stringify(r)).join('\n') + (hb.length ? '\n' : ''));
  if (cp != null) writeFileSync(join(dir, 'lane/checkpoints.jsonl'), cp);
  if (pid != null) writeFileSync(join(dir, 'lane/job.pid'), String(pid));
  const lane = { id: 't', heartbeatLog: 'lane/heartbeat.jsonl', checkpointFile: 'lane/checkpoints.jsonl',
    pidFile: 'lane/job.pid', staleAfterMs: 5000, targetCheckpoint: 10,
    resume: ['node', '-e', 'process.exit(0)'], maxRestarts: 2, backoffMs: 60000 };
  return { dir, cfg: { lanes: [lane], __dir: dir }, lane };
}
const hbAt = (msAgo, extra = {}) => ({ ts: new Date(NOW - msAgo).toISOString(), event: 'heartbeat', checkpoint: 3, ...extra });
const cp3 = JSON.stringify({ checkpoint: 3 }) + '\n';

test('config validation rejects shell-string resume and bad lanes', () => {
  assert.ok(validateConfig({ lanes: [{ id: 'x', heartbeatLog: 'h', staleAfterMs: 1, resume: 'rm -rf /', maxRestarts: 1, backoffMs: 0 }] }).length);
  assert.ok(validateConfig({ lanes: [] }).length);
  assert.equal(validateConfig({ lanes: [{ id: 'x', heartbeatLog: 'h', staleAfterMs: 1, resume: ['node', 'job.mjs'], checkpointFile: 'c', maxRestarts: 1, backoffMs: 1000 }] }).length, 0);
});

test('healthy when heartbeat fresh', () => {
  const { cfg, lane } = fixture({ hb: [hbAt(1000)], cp: cp3, pid: 4242 });
  assert.equal(probeLane(cfg, lane, { now: NOW, aliveFn: () => true }).verdict, 'healthy');
});

test('stale-dead: stale heartbeat, pid dead, no complete event (silent death)', () => {
  const { cfg, lane } = fixture({ hb: [hbAt(60000)], cp: cp3, pid: 4242 });
  const p = probeLane(cfg, lane, { now: NOW, aliveFn: () => false });
  assert.equal(p.verdict, 'stale-dead');
  assert.equal(p.lastCheckpoint, 3);
});

test('stale-hung: stale heartbeat but pid alive', () => {
  const { cfg, lane } = fixture({ hb: [hbAt(60000)], cp: cp3, pid: 4242 });
  assert.equal(probeLane(cfg, lane, { now: NOW, aliveFn: () => true }).verdict, 'stale-hung');
});

test('error-loop: 429s after last checkpoint progress, pid alive', () => {
  const hb = [hbAt(4000), ...[3000, 2000, 1000].map(ms => ({ ts: new Date(NOW - ms).toISOString(), event: 'error', error: '429 rate limited' }))];
  const { cfg, lane } = fixture({ hb, cp: cp3, pid: 4242 });
  assert.equal(probeLane(cfg, lane, { now: NOW, aliveFn: () => true }).verdict, 'error-loop');
});

test('complete via event and via target checkpoint', () => {
  const a = fixture({ hb: [hbAt(60000), { ts: new Date(NOW - 59000).toISOString(), event: 'complete', checkpoint: 10 }], cp: cp3, pid: 4242 });
  assert.equal(probeLane(a.cfg, a.lane, { now: NOW, aliveFn: () => false }).verdict, 'complete');
  const b = fixture({ hb: [hbAt(60000, { checkpoint: 10 })], cp: JSON.stringify({ checkpoint: 10 }) + '\n', pid: 4242 });
  assert.equal(probeLane(b.cfg, b.lane, { now: NOW, aliveFn: () => false }).verdict, 'complete');
});

test('corrupt checkpoint never restarts', () => {
  const { cfg, lane } = fixture({ hb: [hbAt(60000)], cp: 'not-json{{{', pid: 4242 });
  const p = probeLane(cfg, lane, { now: NOW, aliveFn: () => false });
  assert.equal(p.verdict, 'corrupt');
  assert.equal(guardRestart(lane, p, { restarts: 0 }, NOW).allowed, false);
});

test('unknown when heartbeat log empty/missing timestamps', () => {
  const { cfg, lane } = fixture({ hb: [], cp: cp3, pid: 4242 });
  assert.equal(probeLane(cfg, lane, { now: NOW, aliveFn: () => false }).verdict, 'unknown');
});

test('guard: budget and backoff enforced', () => {
  const { lane } = fixture({});
  const probe = { verdict: 'stale-dead', lastCheckpoint: 3 };
  assert.equal(guardRestart(lane, probe, { restarts: 2 }, NOW).allowed, false);
  assert.equal(guardRestart(lane, probe, { restarts: 1, lastRestartAt: new Date(NOW - 1000).toISOString() }, NOW).allowed, false);
  assert.equal(guardRestart(lane, probe, { restarts: 1, lastRestartAt: new Date(NOW - 120000).toISOString() }, NOW).allowed, true);
  assert.equal(guardRestart(lane, { verdict: 'error-loop', lastCheckpoint: 3 }, { restarts: 0 }, NOW).allowed, false);
});

test('act denies error-loop and records incident; dry-run allows stale-dead', () => {
  const hb = [hbAt(4000), ...[3000, 2000, 1000].map(ms => ({ ts: new Date(NOW - ms).toISOString(), event: 'error', error: '429' }))];
  const loop = fixture({ hb, cp: cp3, pid: process.pid });
  const denied = act({ cfg: loop.cfg, lane: loop.lane, stateDir: join(loop.dir, 'state'), now: NOW });
  assert.equal(denied.allowed, false);
  assert.equal(denied.action, 'denied');

  const dead = fixture({ hb: [hbAt(60000)], cp: cp3, pid: 999999 });
  const dry = act({ cfg: dead.cfg, lane: dead.lane, stateDir: join(dead.dir, 'state'), now: NOW, dryRun: true });
  assert.equal(dry.allowed, true);
  assert.equal(dry.checkpointBefore, 3);
});

test('act refuses when persisted state corrupt', () => {
  const { cfg, lane, dir } = fixture({ hb: [hbAt(60000)], cp: cp3, pid: 999999 });
  const stateDir = join(dir, 'state');
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(stateDir, 't.json'), '{{{');
  const r = act({ cfg, lane, stateDir, now: NOW });
  assert.equal(r.action, 'escalate');
  assert.equal(r.allowed, false);
});

test('state persists restart count', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lanewatch-state-'));
  saveState(dir, { lane: 't', restarts: 1, lastRestartAt: new Date(NOW).toISOString(), incidents: [] });
  assert.equal(loadState(dir, 't').restarts, 1);
});

test('report renders verdict, incidents, human actions', () => {
  const { lane } = fixture({});
  const md = renderReport({ lane, probe: { verdict: 'complete', lastCheckpoint: 10, lastHeartbeatAt: 'x', heartbeatAgeMs: 5, evidence: ['complete event'] },
    state: { restarts: 1 }, incidents: [{ at: 't', action: 'restart', verdict: 'stale-dead', checkpointBefore: 3, checkpointAfter: null, reason: 'ok' }] });
  assert.match(md, /Final verdict: \*\*complete\*\*/);
  assert.match(md, /restart \(stale-dead\)/);
  assert.match(md, /none — lane completed/);
});

import { parseArgs } from '../skills/lanewatch/scripts/probe.mjs';
test('parseArgs: --dry-run last is boolean true (Kiro QA critical)', () => {
  assert.equal(parseArgs(['--config', 'c', '--lane', 'x', '--dry-run'])['dry-run'], true);
  assert.equal(parseArgs(['--dry-run', '--lane', 'x']).lane, 'x');
});
test('no pid evidence => unknown, not stale-dead (duplicate-instance guard)', () => {
  const { cfg, lane } = fixture({ hb: [hbAt(60000)], cp: cp3 });
  assert.equal(probeLane(cfg, lane, { now: NOW }).verdict, 'unknown');
  lane.allowNoPid = true;
  assert.equal(probeLane(cfg, lane, { now: NOW }).verdict, 'stale-dead');
});
test('torn final checkpoint line tolerated, earlier ids are truth', () => {
  const { cfg, lane } = fixture({ hb: [hbAt(60000)], cp: cp3 + '{"checkpoint":4', pid: 999999 });
  const p = probeLane(cfg, lane, { now: NOW, aliveFn: () => false });
  assert.equal(p.verdict, 'stale-dead');
  assert.equal(p.lastCheckpoint, 3);
});
test('guard denies missing checkpoint', () => {
  const { lane } = fixture({});
  assert.equal(guardRestart(lane, { verdict: 'stale-dead', lastCheckpoint: null, checkpointMissing: true }, { restarts: 0 }, NOW).allowed, false);
});
