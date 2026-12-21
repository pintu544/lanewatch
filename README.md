# LaneWatch

**Other watchdogs tell you a process died. LaneWatch notices when the log
says nothing at all — and resumes the work, once, from checkpoint, with a
report you can audit.**

LaneWatch is an [OpenClaw](https://openclaw.ai) skill + Gateway automation
that watches long-running jobs by their heartbeat logs. It was born from a
real incident: a 6-hour unattended agent run died silently after cycle 7 —
no error, no stop event, the log just stopped — and was found the next
morning.

## How it works

```
OpenClaw Gateway (loopback)
  └─ Automation (isolated agent turn, every N minutes — no external cron)
       └─ Agent + LaneWatch skill
            ├─ probe.mjs  → deterministic verdict JSON
            │    healthy | stale-dead | stale-hung | error-loop |
            │    complete | corrupt | unknown
            ├─ act.mjs    → single gate: re-probe + guardrails + persisted
            │    restart state; launches the owner-declared resume argv
            │    itself, only if every check passes
            └─ report.mjs → auditable morning report
Watched job: appends heartbeat + checkpoint lines to its log/state
```

**Code owns permission, the model owns diagnosis.** The agent can only invoke
LaneWatch's own scripts (exec allowlist). It can never run a resume command
directly, and no string from logs or model output is ever executed — resume
argv comes from `lanes.json` only. Where code cannot decide — a live process
stuck in a 429 rate-limit loop, a hung lane holding locks — the agent reads
the bounded evidence, chooses wait or escalate, and explains why. Restarting
into a rate limit makes it worse; LaneWatch won't.

**Exactly-once, scoped honestly:** resume is exactly-once for jobs honouring
the checkpoint contract (idempotent/transactional effects after the last
checkpoint). LaneWatch never replays work itself; it restarts the job's own
resume path and verifies checkpoint monotonicity. Duplicate checkpoints in
the demo harness: **0**.

## Quick start (<10 min)

```bash
git clone <this repo> && cd lanewatch
npm test                 # 17 tests: verdict table, guardrails, act gate, report
node demo/run-demo.mjs   # silent kill -> detect -> resume -> complete, duplicates 0
```

Demo output (measured):

```
[demo] silent kill -9 at checkpoint 4
[demo] probe verdict=stale-dead detectionLatencyMs=2459
[demo] act: restart, checkpointBefore=4, restart 1/3
[demo] loop verdict=error-loop actCode=3 (denied, correct)
[demo] final verdict=complete checkpoints=1..12 duplicates=0
```

### With OpenClaw

```bash
npm install -g openclaw@latest        # Node >=24.16 <25
openclaw onboard                       # any model; loopback Gateway
openclaw skills install ./skills/lanewatch --as lanewatch
openclaw skills check
```

Declare your lanes in `lanes.json` (see `lanes.example.json`): heartbeat
log, checkpoint source, pid file, stale threshold, resume **argv array**
(never a shell string), restart budget, backoff. Then schedule a Gateway
automation (isolated agent turn) every few minutes:

> Run the LaneWatch procedure for every lane in lanes.json.

## Safety boundary

- Restart only owner-declared commands; bounded restarts + backoff, then
  escalate-only. Concurrent `act.mjs` runs are lock-refused; the restart
  budget is persisted **before** spawn, so a crash mid-launch still counts.
- No pid evidence → `unknown`, never a guessed restart (duplicate-instance
  guard). Corrupt checkpoint or corrupt restart state → escalate, never
  restart blind. Torn final checkpoint line (kill -9 mid-append) is
  tolerated; earlier checkpoints are truth.
- Gateway loopback only; no channel account needed.

## Disclosure

Built for the DEV OpenClaw Challenge Round 2 (Workshop Wonders), Dec 2026.
Pre-existing work: the heartbeat/checkpoint pattern and watchdog concept
predate the challenge (from the incident above); the OpenClaw skill, probe,
guardrails, demo harness, and report are built in-window. Model provider for
the demo agent turns: Nebius Token Factory (`zai-org/GLM-5.3-Flash`) via
OpenClaw custom provider. AI assistance used throughout (multiple AI coding
seats for build/review); demo voice is a stock AI voice, not a clone.

## License

MIT
