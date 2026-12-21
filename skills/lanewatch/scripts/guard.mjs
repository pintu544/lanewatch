#!/usr/bin/env node
// Guardrail check only (dry): would a restart be allowed right now?
// Usage: node guard.mjs --config lanes.json --lane <id> [--state-dir state]
import { loadConfig, getLane, probeLane, guardRestart, loadState } from './lib.mjs';
import { parseArgs } from './probe.mjs';
import { resolve } from 'node:path';

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = parseArgs(process.argv.slice(2));
  if (!args.config || !args.lane) { console.error('usage: guard.mjs --config <lanes.json> --lane <id> [--state-dir <dir>]'); process.exit(2); }
  const cfg = loadConfig(args.config);
  const lane = getLane(cfg, args.lane);
  const probe = probeLane(cfg, lane);
  const state = loadState(resolve(args['state-dir'] ?? 'state'), lane.id);
  console.log(JSON.stringify({ lane: lane.id, verdict: probe.verdict, ...guardRestart(lane, probe, state) }, null, 2));
}
