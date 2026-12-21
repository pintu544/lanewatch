#!/usr/bin/env node
// End-to-end demo assertions without OpenClaw (the agent turn calls the same
// scripts): silent kill -> stale-dead -> gated resume -> complete, zero
// duplicate checkpoints. Second lane: 429 loop -> error-loop, restart denied.
// Usage: node demo/run-demo.mjs [--keep]
import { spawn, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const work = resolve(root, 'demo/work');
if (!process.argv.includes('--keep')) rmSync(work, { recursive: true, force: true });
mkdirSync(work, { recursive: true });
const sleep = ms => new Promise(r => setTimeout(r, ms));
const script = n => resolve(root, 'skills/lanewatch/scripts', n);
const run = (file, argv) => {
  try { return { code: 0, out: execFileSync('node', [file, ...argv], { encoding: 'utf8' }) }; }
  catch (e) { return { code: e.status, out: e.stdout?.toString() ?? '' }; }
};
const checkpoints = dir => existsSync(resolve(dir, 'checkpoints.jsonl'))
  ? readFileSync(resolve(dir, 'checkpoints.jsonl'), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l).checkpoint) : [];

const lanes = { lanes: [
  { id: 'demo-lane', heartbeatLog: 'demo/work/lane/heartbeat.jsonl', checkpointFile: 'demo/work/lane/checkpoints.jsonl',
    pidFile: 'demo/work/lane/job.pid', staleAfterMs: 2500, targetCheckpoint: 12,
    resume: ['node', 'demo/job.mjs', '--dir', 'demo/work/lane', '--cycles', '12', '--interval-ms', '600'],
    resumeLog: 'demo/work/lane/resume.log', maxRestarts: 3, backoffMs: 1000 },
  { id: 'loop-lane', heartbeatLog: 'demo/work/loop/heartbeat.jsonl', checkpointFile: 'demo/work/loop/checkpoints.jsonl',
    pidFile: 'demo/work/loop/job.pid', staleAfterMs: 2500,
    resume: ['node', 'demo/error-loop-job.mjs', '--dir', 'demo/work/loop'],
    maxRestarts: 3, backoffMs: 1000 },
]};
// Config paths resolve relative to the config file, so it lives at repo root.
writeFileSync(resolve(root, 'lanes.demo.json'), JSON.stringify(lanes, null, 2));
const cfg = resolve(root, 'lanes.demo.json');
const stateDir = resolve(work, 'state');

const job = spawn('node', ['demo/job.mjs', '--dir', 'demo/work/lane', '--cycles', '12', '--interval-ms', '600'],
  { cwd: root, detached: true, stdio: 'ignore' });
job.unref();
const loop = spawn('node', ['demo/error-loop-job.mjs', '--dir', 'demo/work/loop', '--interval-ms', '500'],
  { cwd: root, detached: true, stdio: 'ignore' });
loop.unref();

while (checkpoints(resolve(work, 'lane')).length < 4) await sleep(200);
const killedAt = Date.now();
process.kill(job.pid, 'SIGKILL'); // silent death: no error, no stop event
console.log(`[demo] silent kill -9 at checkpoint ${checkpoints(resolve(work, 'lane')).at(-1)}`);

let probe;
do { await sleep(400); probe = JSON.parse(run(script('probe.mjs'), ['--config', cfg, '--lane', 'demo-lane']).out); }
while (probe.verdict === 'healthy');
const detectionMs = Date.now() - killedAt;
console.log(`[demo] probe verdict=${probe.verdict} detectionLatencyMs=${detectionMs} evidence=${probe.evidence.join(' | ')}`);

const actRes = run(script('act.mjs'), ['--config', cfg, '--lane', 'demo-lane', '--state-dir', stateDir]);
console.log(`[demo] act: ${actRes.out.trim()}`);

const loopProbe = JSON.parse(run(script('probe.mjs'), ['--config', cfg, '--lane', 'loop-lane']).out);
const loopAct = run(script('act.mjs'), ['--config', cfg, '--lane', 'loop-lane', '--state-dir', stateDir]);
console.log(`[demo] loop verdict=${loopProbe.verdict} actCode=${loopAct.code} (3 = denied, correct)`);
try { process.kill(loop.pid, 'SIGKILL'); } catch {}

let final;
for (let i = 0; i < 60; i++) {
  await sleep(500);
  final = JSON.parse(run(script('probe.mjs'), ['--config', cfg, '--lane', 'demo-lane']).out);
  if (final.verdict === 'complete') break;
}
const ids = checkpoints(resolve(work, 'lane'));
const duplicates = ids.length - new Set(ids).size;
const report = run(script('report.mjs'), ['--config', cfg, '--lane', 'demo-lane', '--state-dir', stateDir,
  '--out', resolve(work, 'demo-lane-report.md')]);
console.log(`[demo] final verdict=${final.verdict} checkpoints=${ids.join(',')} duplicates=${duplicates} report=${report.out.trim()}`);

const ok = probe.verdict === 'stale-dead' && actRes.code === 0 && loopProbe.verdict === 'error-loop'
  && loopAct.code === 3 && final.verdict === 'complete' && duplicates === 0 && ids.length === 12;
console.log(JSON.stringify({ ok, detectionMs, resumedFromCheckpoint: JSON.parse(actRes.out).checkpointBefore,
  duplicates, finalCheckpoint: ids.at(-1), loopVerdict: loopProbe.verdict, loopRestartDenied: loopAct.code === 3 }));
process.exit(ok ? 0 : 1);
