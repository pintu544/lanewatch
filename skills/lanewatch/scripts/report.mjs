#!/usr/bin/env node
// Morning report renderer: timeline, incidents, restarts, final state,
// human actions. Honest failures included — denied restarts are reported,
// not hidden.
// Usage: node report.mjs --config lanes.json --lane <id> [--state-dir state] [--out file]
import { loadConfig, getLane, probeLane, loadState, readIncidents } from './lib.mjs';
import { parseArgs } from './probe.mjs';
import { resolve } from 'node:path';
import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export function renderReport({ lane, probe, state, incidents }) {
  const lines = [];
  lines.push(`# LaneWatch report — ${lane.id}`, '');
  lines.push(`- Final verdict: **${probe.verdict}**`);
  lines.push(`- Last checkpoint: ${probe.lastCheckpoint ?? 'none'}`);
  lines.push(`- Last heartbeat: ${probe.lastHeartbeatAt ?? 'none'} (age ${probe.heartbeatAgeMs ?? '—'}ms, stale threshold ${lane.staleAfterMs}ms)`);
  lines.push(`- Restarts used: ${state.restarts}/${lane.maxRestarts}`);
  lines.push('', '## Evidence', ...probe.evidence.map(e => `- ${e}`), '');
  lines.push('## Incidents');
  if (!incidents.length) lines.push('- none recorded');
  for (const inc of incidents) {
    lines.push(`- ${inc.at} — ${inc.action} (${inc.verdict}) checkpoint ${inc.checkpointBefore ?? '—'} → ${inc.checkpointAfter ?? '—'}: ${inc.reason}`);
  }
  lines.push('', '## Human actions');
  const needsHuman = incidents.filter(i => i.action === 'escalate' || i.action === 'denied');
  if (probe.verdict === 'complete') lines.push('- none — lane completed');
  else if (needsHuman.length) lines.push(...needsHuman.map(i => `- review ${i.verdict} at ${i.at}: ${i.reason}`));
  else if (probe.verdict === 'healthy') lines.push('- none — lane healthy');
  else lines.push(`- check lane: current verdict ${probe.verdict}`);
  lines.push('');
  return lines.join('\n');
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = parseArgs(process.argv.slice(2));
  if (!args.config || !args.lane) { console.error('usage: report.mjs --config <lanes.json> --lane <id> [--state-dir <dir>] [--out <file>]'); process.exit(2); }
  const cfg = loadConfig(args.config);
  const lane = getLane(cfg, args.lane);
  const stateDir = resolve(args['state-dir'] ?? 'state');
  const md = renderReport({ lane, probe: probeLane(cfg, lane), state: loadState(stateDir, lane.id), incidents: readIncidents(stateDir, lane.id) });
  if (args.out) { mkdirSync(dirname(resolve(args.out)), { recursive: true }); writeFileSync(args.out, md); console.log(args.out); }
  else process.stdout.write(md);
}
