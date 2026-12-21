// LaneWatch shared library: config validation, heartbeat/checkpoint parsing,
// deterministic probe classification, guardrails, persisted restart state.
// No model involvement anywhere in this file — code owns permission.
import { existsSync, readFileSync, writeFileSync, mkdirSync, appendFileSync, renameSync } from 'node:fs';
import { dirname, resolve, isAbsolute } from 'node:path';

export const VERDICTS = ['healthy', 'stale-dead', 'stale-hung', 'error-loop', 'complete', 'corrupt', 'unknown'];

export function validateConfig(cfg) {
  const errors = [];
  if (!cfg || typeof cfg !== 'object') return ['config must be an object'];
  if (!Array.isArray(cfg.lanes) || cfg.lanes.length === 0) errors.push('lanes must be a non-empty array');
  const ids = new Set();
  for (const [i, lane] of (cfg.lanes ?? []).entries()) {
    const at = `lanes[${i}]`;
    if (!lane.id || typeof lane.id !== 'string' || !/^[a-z0-9][a-z0-9-]*$/i.test(lane.id)) errors.push(`${at}.id must be a slug`);
    if (ids.has(lane.id)) errors.push(`${at}.id duplicate: ${lane.id}`);
    ids.add(lane.id);
    if (!lane.heartbeatLog) errors.push(`${at}.heartbeatLog required`);
    if (!lane.checkpointFile) errors.push(`${at}.checkpointFile required (guard must verify checkpoint readable)`);
    if (!(lane.staleAfterMs > 0)) errors.push(`${at}.staleAfterMs must be > 0`);
    if (!Array.isArray(lane.resume) || lane.resume.length === 0 || lane.resume.some(a => typeof a !== 'string' || a === ''))
      errors.push(`${at}.resume must be a non-empty argv array of strings (no shell strings)`);
    if (!(Number.isInteger(lane.maxRestarts) && lane.maxRestarts >= 0)) errors.push(`${at}.maxRestarts must be an integer >= 0`);
    if (!(lane.backoffMs >= 1000)) errors.push(`${at}.backoffMs must be >= 1000 (prevents double-launch before fresh heartbeat)`);
  }
  return errors;
}

export function loadConfig(path) {
  const cfg = JSON.parse(readFileSync(path, 'utf8'));
  const errors = validateConfig(cfg);
  if (errors.length) throw new Error(`invalid lanes config: ${errors.join('; ')}`);
  cfg.__dir = dirname(resolve(path));
  return cfg;
}

export function lanePath(cfg, p) {
  if (!p) return null;
  return isAbsolute(p) ? p : resolve(cfg.__dir ?? process.cwd(), p);
}

export function getLane(cfg, id) {
  const lane = cfg.lanes.find(l => l.id === id);
  if (!lane) throw new Error(`lane not found: ${id} (have: ${cfg.lanes.map(l => l.id).join(', ')})`);
  return lane;
}

function parseTs(v) {
  if (typeof v === 'number') return v > 1e12 ? v : v * 1000;
  const t = Date.parse(v);
  return Number.isNaN(t) ? null : t;
}

// Parse heartbeat JSONL. Returns rows with {ts, event, checkpoint, raw}.
// Non-JSON lines are kept as evidence with ts=null (error lines often are).
export function parseHeartbeat(text, tail = 200) {
  const lines = text.split('\n').filter(l => l.trim() !== '').slice(-tail);
  return lines.map(raw => {
    try {
      const o = JSON.parse(raw);
      return {
        ts: parseTs(o.ts ?? o.time ?? o.timestamp),
        event: o.event ?? o.type ?? null,
        checkpoint: o.checkpoint ?? o.cycleId ?? o.cycle ?? null,
        error: o.error ?? (o.level === 'error' ? (o.msg ?? 'error') : null),
        raw: sanitize(raw).slice(0, 300),
      };
    } catch {
      const m = raw.match(/checkpoint[=:\s]+(\d+)/i);
      return { ts: null, event: null, checkpoint: m ? Number(m[1]) : null, error: /error|429|rate.?limit|failed/i.test(raw) ? sanitize(raw).slice(0, 200) : null, raw: sanitize(raw).slice(0, 300) };
    }
  });
}

// Checkpoint source: JSON file {lastCheckpoint|checkpoint|lastCycle} or
// JSONL with one {checkpoint|cycleId} per line. Returns {value, ids, corrupt}.
export function readCheckpoint(path) {
  if (!path || !existsSync(path)) return { value: null, ids: [], corrupt: false, missing: true };
  const text = readFileSync(path, 'utf8').trim();
  if (text === '') return { value: null, ids: [], corrupt: false, missing: false };
  try {
    const o = JSON.parse(text);
    const v = o.lastCheckpoint ?? o.checkpoint ?? o.lastCycle ?? null;
    return { value: v, ids: v == null ? [] : [v], corrupt: false, missing: false };
  } catch { /* try JSONL */ }
  const ids = [];
  const lines = text.split('\n').filter(l => l.trim());
  for (const [i, line] of lines.entries()) {
    try {
      const o = JSON.parse(line);
      const v = o.checkpoint ?? o.cycleId ?? o.cycle ?? null;
      if (v == null) return { value: null, ids, corrupt: true, missing: false };
      ids.push(v);
    } catch {
      // Torn final line (kill -9 mid-append): earlier checkpoints are truth.
      if (i === lines.length - 1 && ids.length) break;
      return { value: null, ids, corrupt: true, missing: false };
    }
  }
  return { value: ids.length ? ids[ids.length - 1] : null, ids, corrupt: false, missing: false };
}

export function pidAlive(pid) {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return null;
  try { process.kill(pid, 0); return true; }
  catch (e) { return e.code === 'EPERM' ? true : false; }
}

export function readPid(path) {
  if (!path || !existsSync(path)) return null;
  const n = Number(readFileSync(path, 'utf8').trim());
  return Number.isInteger(n) && n > 0 ? n : null;
}

export const sanitize = s => String(s).replace(/\x1b\[[0-9;]*m/g, '').replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '');
const ERROR_RE = /429|rate.?limit|too many requests|error|failed|timeout/i;

// Deterministic classifier. Inputs are injectable for tests.
export function probeLane(cfg, lane, { now = Date.now(), aliveFn = pidAlive } = {}) {
  const hbPath = lanePath(cfg, lane.heartbeatLog);
  const cpPath = lanePath(cfg, lane.checkpointFile);
  const pidPath = lanePath(cfg, lane.pidFile);
  const evidence = [];
  const cp = readCheckpoint(cpPath);
  const pid = readPid(pidPath);
  const alive = pid == null ? null : aliveFn(pid);

  const base = { lane: lane.id, at: new Date(now).toISOString(), pid, pidAlive: alive,
    lastCheckpoint: cp.value, checkpointIds: cp.ids, checkpointMissing: !!cp.missing,
    duplicateCheckpoints: cp.ids.length - new Set(cp.ids).size };

  if (cp.corrupt) {
    evidence.push(`checkpoint source unparseable: ${lane.checkpointFile}`);
    return { ...base, verdict: 'corrupt', lastHeartbeatAt: null, heartbeatAgeMs: null, evidence };
  }
  if (!hbPath || !existsSync(hbPath)) {
    evidence.push(`heartbeat log missing: ${lane.heartbeatLog}`);
    return { ...base, verdict: 'unknown', lastHeartbeatAt: null, heartbeatAgeMs: null, evidence };
  }
  const rows = parseHeartbeat(readFileSync(hbPath, 'utf8'));
  const timed = rows.filter(r => r.ts != null);
  if (timed.length === 0) {
    evidence.push('no parseable heartbeat timestamps');
    return { ...base, verdict: 'unknown', lastHeartbeatAt: null, heartbeatAgeMs: null, evidence, tail: rows.slice(-5).map(r => r.raw) };
  }
  const last = timed[timed.length - 1];
  if (last.ts > now + 60000) {
    evidence.push(`heartbeat timestamp in future (${new Date(last.ts).toISOString()}) — clock skew, cannot trust age`);
    return { ...base, verdict: 'unknown', lastHeartbeatAt: new Date(last.ts).toISOString(), heartbeatAgeMs: now - last.ts, evidence };
  }
  const ageMs = Math.max(0, now - last.ts);
  const lastCheckpointRow = [...rows].reverse().find(r => r.checkpoint != null);
  const lastCheckpoint = cp.value ?? lastCheckpointRow?.checkpoint ?? null;
  const result = { ...base, lastCheckpoint, lastHeartbeatAt: new Date(last.ts).toISOString(),
    heartbeatAgeMs: ageMs, staleAfterMs: lane.staleAfterMs, tail: rows.slice(-8).map(r => r.raw) };

  const lastStartIdx = rows.map((r, i) => (String(r.event).toLowerCase() === 'start' ? i : -1)).filter(i => i >= 0).pop() ?? -1;
  const completeEvent = rows.slice(lastStartIdx + 1).some(r => ['complete', 'completed', 'done', 'finish', 'finished'].includes(String(r.event).toLowerCase()));
  if (completeEvent || (lane.targetCheckpoint != null && lastCheckpoint != null && lastCheckpoint >= lane.targetCheckpoint)) {
    evidence.push(completeEvent ? 'complete event in heartbeat log' : `checkpoint ${lastCheckpoint} reached target ${lane.targetCheckpoint}`);
    return { ...result, verdict: 'complete', evidence };
  }

  // Error loop: repeated error lines after the last checkpoint progress.
  let maxCp = -Infinity, lastProgressIdx = -1;
  rows.forEach((r, i) => { if (r.checkpoint != null && r.checkpoint > maxCp) { maxCp = r.checkpoint; lastProgressIdx = i; } });
  const errorsAfterProgress = rows.slice(lastProgressIdx + 1).filter(r => r.error || ERROR_RE.test(r.raw));
  const errorThreshold = lane.errorLoopThreshold ?? 3;
  if (errorsAfterProgress.length >= errorThreshold && alive !== false) {
    evidence.push(`${errorsAfterProgress.length} error lines since last checkpoint progress (checkpoint ${lastCheckpoint})`);
    evidence.push(...errorsAfterProgress.slice(-3).map(r => r.raw));
    return { ...result, verdict: 'error-loop', evidence };
  }

  if (ageMs <= lane.staleAfterMs) {
    evidence.push(`heartbeat ${ageMs}ms old (threshold ${lane.staleAfterMs}ms)`);
    return { ...result, verdict: 'healthy', evidence };
  }
  evidence.push(`heartbeat stale: ${ageMs}ms old (threshold ${lane.staleAfterMs}ms), no complete event`);
  if (alive === true) {
    evidence.push(`pid ${pid} alive but silent — hung, not dead`);
    return { ...result, verdict: 'stale-hung', evidence };
  }
  if (alive === false) {
    evidence.push(`pid ${pid} not running and no stop/complete event — silent death`);
    return { ...result, verdict: 'stale-dead', evidence };
  }
  if (!lane.allowNoPid) {
    evidence.push('no pid evidence — cannot prove death; refusing to risk a duplicate instance (set allowNoPid:true only for jobs with no pid file)');
    return { ...result, verdict: 'unknown', evidence };
  }
  evidence.push('allowNoPid lane: stale heartbeat with no complete event treated as silent death');
  return { ...result, verdict: 'stale-dead', evidence };
}

// Guardrail: code, not model, owns restart permission.
export function guardRestart(lane, probe, state, now = Date.now()) {
  if (probe.checkpointMissing || probe.lastCheckpoint == null)
    return { allowed: false, reason: 'checkpoint missing/unreadable — never restart without a resume point' };
  if (probe.verdict !== 'stale-dead')
    return { allowed: false, reason: `verdict is ${probe.verdict}, only stale-dead may restart` };
  const used = state?.restarts ?? 0;
  if (used >= lane.maxRestarts)
    return { allowed: false, reason: `restart budget exhausted (${used}/${lane.maxRestarts}) — escalate to human` };
  const last = state?.lastRestartAt ? Date.parse(state.lastRestartAt) : null;
  if (last != null && now - last < lane.backoffMs)
    return { allowed: false, reason: `backoff not elapsed (${now - last}ms < ${lane.backoffMs}ms)` };
  return { allowed: true, reason: `stale-dead, restart ${used + 1}/${lane.maxRestarts}, backoff ok, checkpoint ${probe.lastCheckpoint} readable` };
}

export function statePath(stateDir, laneId) { return resolve(stateDir, `${laneId}.json`); }

export function loadState(stateDir, laneId) {
  const p = statePath(stateDir, laneId);
  if (!existsSync(p)) return { lane: laneId, restarts: 0, lastRestartAt: null, incidents: [] };
  try {
    const s = JSON.parse(readFileSync(p, 'utf8'));
    if (!s || typeof s !== 'object' || Array.isArray(s) || !Number.isInteger(s.restarts) || s.restarts < 0)
      return { lane: laneId, restarts: 0, lastRestartAt: null, incidents: [], stateCorrupt: true };
    return s;
  } catch { return { lane: laneId, restarts: 0, lastRestartAt: null, incidents: [], stateCorrupt: true }; }
}

export function saveState(stateDir, state) {
  mkdirSync(stateDir, { recursive: true });
  const p = statePath(stateDir, state.lane);
  const tmp = `${p}.tmp`;
  writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n');
  renameSync(tmp, p);
}

export function appendIncident(stateDir, incident) {
  mkdirSync(stateDir, { recursive: true });
  appendFileSync(resolve(stateDir, 'incidents.jsonl'), JSON.stringify(incident) + '\n');
}

export function readIncidents(stateDir, laneId) {
  const p = resolve(stateDir, 'incidents.jsonl');
  if (!existsSync(p)) return [];
  return readFileSync(p, 'utf8').split('\n').filter(l => l.trim())
    .map(l => { try { return JSON.parse(l); } catch { return null; } })
    .filter(x => x && (!laneId || x.lane === laneId));
}
