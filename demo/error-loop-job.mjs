#!/usr/bin/env node
// Second incident: process alive, stuck in a 429 rate-limit loop, checkpoint
// never progresses. LaneWatch must diagnose and escalate/wait — NOT restart.
// Usage: node demo/error-loop-job.mjs --dir demo/loop --interval-ms 700
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const args = {};
for (let i = 2; i < process.argv.length; i += 2) args[process.argv[i].slice(2)] = process.argv[i + 1];
const dir = resolve(args.dir ?? 'demo/loop');
const intervalMs = Number(args['interval-ms'] ?? 700);
mkdirSync(dir, { recursive: true });
const hb = resolve(dir, 'heartbeat.jsonl');
writeFileSync(resolve(dir, 'job.pid'), String(process.pid));
writeFileSync(resolve(dir, 'checkpoints.jsonl'), JSON.stringify({ checkpoint: 3, ts: new Date().toISOString() }) + '\n');
const emit = row => appendFileSync(hb, JSON.stringify({ ts: new Date().toISOString(), ...row }) + '\n');
emit({ event: 'start', pid: process.pid, fromCheckpoint: 3 });
emit({ event: 'heartbeat', checkpoint: 3 });
setInterval(() => emit({ event: 'error', error: '429 rate limited — retrying same request, no checkpoint progress' }), intervalMs);
