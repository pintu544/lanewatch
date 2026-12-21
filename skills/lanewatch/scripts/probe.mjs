#!/usr/bin/env node
// Deterministic probe: prints verdict JSON for one lane. No model involved.
// Usage: node probe.mjs --config lanes.json --lane <id>
import { loadConfig, getLane, probeLane } from './lib.mjs';

const BOOLEAN = new Set(['dry-run', 'keep']);
export function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    if (!argv[i].startsWith('--')) continue;
    const key = argv[i].slice(2);
    if (BOOLEAN.has(key) || argv[i + 1] == null || argv[i + 1].startsWith('--')) out[key] = true;
    else out[key] = argv[++i];
  }
  return out;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = parseArgs(process.argv.slice(2));
  if (!args.config || !args.lane) { console.error('usage: probe.mjs --config <lanes.json> --lane <id>'); process.exit(2); }
  const cfg = loadConfig(args.config);
  console.log(JSON.stringify(probeLane(cfg, getLane(cfg, args.lane)), null, 2));
}
