#!/usr/bin/env node
// Seeded long-running job honouring the checkpoint contract: heartbeats +
// one checkpoint per cycle, resumes from its own checkpoint file, never
// re-executes a completed checkpoint.
// Usage: node demo/job.mjs --dir demo/run --cycles 12 --interval-ms 1000
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const args = {};
for (let i = 2; i < process.argv.length; i += 2) args[process.argv[i].slice(2)] = process.argv[i + 1];
const dir = resolve(args.dir ?? 'demo/run');
const cycles = Number(args.cycles ?? 12);
const intervalMs = Number(args['interval-ms'] ?? 1000);
mkdirSync(dir, { recursive: true });
const hb = resolve(dir, 'heartbeat.jsonl');
const cpFile = resolve(dir, 'checkpoints.jsonl');
writeFileSync(resolve(dir, 'job.pid'), String(process.pid));
const emit = row => appendFileSync(hb, JSON.stringify({ ts: new Date().toISOString(), ...row }) + '\n');
const done = existsSync(cpFile)
  ? readFileSync(cpFile, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l).checkpoint)
  : [];
let next = done.length ? Math.max(...done) + 1 : 1;
emit({ event: 'start', pid: process.pid, fromCheckpoint: next - 1, target: cycles });
const timer = setInterval(() => {
  if (next > cycles) {
    emit({ event: 'complete', checkpoint: cycles });
    clearInterval(timer);
    process.exit(0);
  }
  appendFileSync(cpFile, JSON.stringify({ checkpoint: next, ts: new Date().toISOString() }) + '\n');
  emit({ event: 'heartbeat', checkpoint: next });
  next += 1;
}, intervalMs);
