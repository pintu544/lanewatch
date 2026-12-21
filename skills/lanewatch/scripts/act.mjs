#!/usr/bin/env node
// Single gate (Claude review): the agent may ONLY invoke this script.
// It re-probes, re-checks guardrails + persisted restart state, and launches
// the owner-declared resume argv itself — only if every check passes.
// The agent can never run the resume command directly, and no string from
// logs or model output is ever executed: argv comes from lanes.json only.
// Concurrency (Kiro QA): exclusive lock file; restart budget is persisted
// BEFORE spawn so a crash mid-launch still counts; pid file is updated so
// the next probe sees the new process, not the dead one.
// Usage: node act.mjs --config lanes.json --lane <id> [--state-dir state] [--dry-run]
import { spawn } from 'node:child_process';
import { openSync, closeSync, writeFileSync, unlinkSync, mkdirSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { loadConfig, getLane, probeLane, guardRestart, loadState, saveState, appendIncident, lanePath } from './lib.mjs';
import { parseArgs } from './probe.mjs';

function acquireLock(stateDir, laneId, now) {
  mkdirSync(stateDir, { recursive: true });
  const lock = resolve(stateDir, `${laneId}.lock`);
  try {
    const fd = openSync(lock, 'wx');
    writeFileSync(fd, String(process.pid));
    closeSync(fd);
    return lock;
  } catch {
    try {
      if (now - statSync(lock).mtimeMs > 60000) { unlinkSync(lock); return acquireLock(stateDir, laneId, now); }
    } catch { /* raced removal */ }
    return null;
  }
}

export function act({ cfg, lane, stateDir, dryRun = false, now = Date.now(), spawnFn = spawn }) {
  const lock = dryRun ? null : acquireLock(stateDir, lane.id, now);
  if (!dryRun && !lock) {
    const incident = { at: new Date(now).toISOString(), lane: lane.id, action: 'denied', verdict: 'unknown',
      checkpointBefore: null, checkpointAfter: null, reason: 'another act.mjs holds the lane lock — concurrent restart refused' };
    appendIncident(stateDir, incident);
    return { ...incident, allowed: false };
  }
  try {
    const probe = probeLane(cfg, lane, { now });
    const state = loadState(stateDir, lane.id);
    if (state.stateCorrupt) {
      const incident = { at: new Date(now).toISOString(), lane: lane.id, action: 'escalate', verdict: probe.verdict,
        checkpointBefore: probe.lastCheckpoint, checkpointAfter: null, reason: 'persisted restart state corrupt — refusing to restart blind' };
      appendIncident(stateDir, incident);
      return { ...incident, allowed: false };
    }
    const guard = guardRestart(lane, probe, state, now);
    if (!guard.allowed) {
      const action = probe.verdict === 'healthy' || probe.verdict === 'complete' ? 'wait' : 'denied';
      const incident = { at: new Date(now).toISOString(), lane: lane.id, action, verdict: probe.verdict,
        checkpointBefore: probe.lastCheckpoint, checkpointAfter: null, reason: guard.reason, evidence: probe.evidence };
      appendIncident(stateDir, incident);
      return { ...incident, allowed: false };
    }
    if (dryRun) {
      return { at: new Date(now).toISOString(), lane: lane.id, action: 'dry-run', verdict: probe.verdict,
        checkpointBefore: probe.lastCheckpoint, checkpointAfter: null, reason: guard.reason, allowed: true, argv: lane.resume };
    }
    // Persist budget BEFORE spawn: a crash mid-launch still counts.
    state.restarts += 1;
    state.lastRestartAt = new Date(now).toISOString();
    state.incidents = [...(state.incidents ?? []), { at: state.lastRestartAt, checkpoint: probe.lastCheckpoint, pid: null }];
    saveState(stateDir, state);

    const [cmd, ...argv] = lane.resume;
    const logFd = lane.resumeLog ? openSync(lanePath(cfg, lane.resumeLog), 'a') : 'ignore';
    let child;
    try { child = spawnFn(cmd, argv, { detached: true, stdio: ['ignore', logFd, logFd], cwd: cfg.__dir }); }
    catch (e) { child = { pid: undefined, error: e }; }
    if (logFd !== 'ignore') closeSync(logFd);
    if (!child.pid) {
      const incident = { at: state.lastRestartAt, lane: lane.id, action: 'escalate', verdict: probe.verdict,
        checkpointBefore: probe.lastCheckpoint, checkpointAfter: null,
        reason: `resume spawn failed (${child.error?.code ?? 'no pid'}) — restart budget consumed, human needed`, evidence: probe.evidence };
      appendIncident(stateDir, incident);
      return { ...incident, allowed: false };
    }
    child.unref?.();
    if (lane.pidFile) writeFileSync(lanePath(cfg, lane.pidFile), String(child.pid));
    state.incidents[state.incidents.length - 1].pid = child.pid;
    saveState(stateDir, state);
    const incident = { at: state.lastRestartAt, lane: lane.id, action: 'restart', verdict: probe.verdict,
      checkpointBefore: probe.lastCheckpoint, checkpointAfter: null, reason: guard.reason,
      evidence: probe.evidence, newPid: child.pid, restartsUsed: state.restarts };
    appendIncident(stateDir, incident);
    return { ...incident, allowed: true };
  } finally {
    if (lock) try { unlinkSync(lock); } catch { /* already gone */ }
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = parseArgs(process.argv.slice(2));
  if (!args.config || !args.lane) { console.error('usage: act.mjs --config <lanes.json> --lane <id> [--state-dir <dir>] [--dry-run]'); process.exit(2); }
  const cfg = loadConfig(args.config);
  const lane = getLane(cfg, args.lane);
  const result = act({ cfg, lane, stateDir: resolve(args['state-dir'] ?? 'state'), dryRun: !!args['dry-run'] });
  console.log(JSON.stringify(result, null, 2));
  process.exit(result.action === 'denied' || result.action === 'escalate' ? 3 : 0);
}
