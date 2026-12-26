# SEC-A3 — CodeCompass 安全修复批次 A（P2-5 暴露面收敛）

Status: frozen before implementation

Task: item 277

Run: run_a164a46061e7

Baseline: `origin/master` @ `f569512eacfb7fb60530a29694c73dd9f25542dc`

Worktree: `D:/orca/workspaces/CodeCompass/sec-a3`

Branch: `shing26/sec-a3`

Source: item 274 triage report §3 P2-5

Role: implementer only; independent verification remains out of scope.

## Allowed paths

- `docker-compose.yml`
- `Dockerfile`
- `README.md`
- `plans/SEC-A3.md`

## Acceptance criteria

- `docker-compose.yml` publishes 43110 only on `127.0.0.1:43110:43110`.
- `Dockerfile` and `README.md` explicitly state not to use `--network host` (with the unauthenticated `MHW_CP_HOST=0.0.0.0` reason).
- `docker compose config` validates and shows the loopback `host_ip`; relevant tests are green; exact commands + results recorded.
- Diff is limited to the Allowed paths; report HEAD SHA and `git status --short`.
- Commit on `shing26/sec-a3`, push the branch, open one PR against `master` (base `origin/master`), leave it unmerged.
- No deploy, no release, no tag, no branch deletion.

## Verification commands

Run from `D:/orca/workspaces/CodeCompass/sec-a3` in PowerShell:

```powershell
git restore package-lock.json
$env:PATH = "D:\nodejs;" + $env:PATH
npm ci --prefix services/control-plane
& "D:\Docker\resources\bin\docker.exe" compose config
npm run test --prefix services/control-plane -- src/server-bind.test.ts src/repoqa-cli.test.ts
npm run typecheck --prefix services/control-plane
npm test --prefix services/control-plane
git diff --name-only origin/master...HEAD
git status --short
```

If dependencies require the control-plane build for repository-level documentation/Docker checks, also run:

```powershell
$env:PATH = "D:\nodejs;" + $env:PATH
npm run build --prefix services/control-plane
python scripts/e2e/closeout_gate.py --node "D:\nodejs\node.exe"
```

## Forbidden

- No batch B work (`body-parser` / `ws` upgrades, `npm audit fix`, or other dependency changes); no optional `MHW_CP_TOKEN` feature; no other P2/P3 items; no other repos.
- No changes outside the Allowed paths (in particular do not edit `services/control-plane/src/config.ts` or CLI behavior).
- No deleting/weakening tests, no skipping tests without recorded justification, no disabling lint/typecheck.
- No secrets/real credentials in the repo or logs; no touching the triage report original.
- No merge, tag, release, deploy, or branch deletion; no self-acceptance claim.
