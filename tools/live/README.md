# Parallel live tests on a workstation

`fk-live.mjs` runs FoundryKeeper's live tests against **private Foundry servers on the workstation**
(Adam-PC), each with its own copy of the test world, so several tests can run at the same time
without sharing a sync leader, world settings or documents. Chrome runs headless on the real GPU, so
Foundry's canvas no longer needs SwiftShader.

## Isolation

| Shared before | Per instance now |
| --- | --- |
| Zima's Foundry server, one world | own server process, data folder and world copy, port 30101+ |
| one sync leader per world | each world has its own leader (the test's GM user) |
| LK root page "FK E2E Root" | LK root page "FK E2E Root &lt;instance&gt;" in the Claude Testing project; synced maps sit under its child "FK E2E Scenes" |
| global lock `live-test.lock` | `instances/<name>/test.lock`: one test per instance |

The servers listen on 127.0.0.1 only (`bind-localhost.cjs` preloads a `listen()` override, since Foundry
always binds every interface), so nobody but the license owner can reach them. Foundry's license allows
any number of installs while only one is reachable by other people (Zima's server, for players).

## Layout (`FK_LIVE_HOME`, default `~/Documents/FoundryKeeper/live-test`)

- `foundry-app/`: the Foundry Node build, the same version as Zima (copied by `seed`).
- `seed/Data/`: dnd5e and `legendkeeper-testing-world`, copied from Zima by `seed`.
- `instances/<name>/`: Config (license from the local Foundry install), Data (world copy, its own copy of
  dnd5e's compendium packs, the module as a directory link), Logs, `instance.json`. The packs can't be
  shared: only one server can open a compendium at a time, and the others then log "Database failed to
  open" and throw spell list errors at login. `start` converts instances made before this.
- `node_modules/playwright-core`: `npm i playwright-core` in this folder; tests use installed Chrome.
- The LK key is read from `~/.foundrykeeper/secrets/lkAPIKey.txt` (`FK_SECRETS`). Never print it.

## Use

```sh
node tools/live/fk-live.mjs seed                      # once, and after Zima's world/system/Foundry change (Zima's Foundry must be stopped)
node tools/live/fk-live.mjs init fk1                  # module = this checkout; --module <dir> for another
node tools/live/fk-live.mjs run fk1 e2e               # lock, start, reset this instance's data, run tests/e2e/e2e.mjs
node tools/live/fk-live.mjs run fk2 calendar --module ../my-worktree
node tools/live/fk-live.mjs status                    # ports, up/down, who holds each lock
node tools/live/fk-live.mjs sessions fk1 6            # smoke test: 6 GMs at once, prints the WebGL renderer
node tools/live/fk-live.mjs stop fk1
node tools/live/fk-live.mjs down                      # when finished: stop idle instances and the relay
```

Servers only run while they're needed:

- `run`, `reset` and `sessions` start the instance they need and, when they finish (or fail), stop every
  idle instance and the relay. `KEEP_UP=1` leaves them running.
- As a backstop, each server (its own lock) and the relay (any instance's lock) stop themselves after 10 minutes with no test lock held
  (`FK_IDLE_MINUTES`), so one left behind by a killed run or a bare `start` doesn't linger.
- `down` stops every idle instance and the relay by hand.

Each thread takes a free instance (or inits a new one) and points it at its own worktree with
`--module`. `FK_HOLDER=<thread name>` labels the lock. Set `HEADED=1` to watch the browser; `ONLY` and
`KEEP` pass through to the e2e. `reset` deletes only that instance's own test data: in its private world
and under its own LK root page. The first reset of a new instance also drops the module links copied
from Zima's world.

PATCH calls go through a local copy of `relay/server.mjs` on 127.0.0.1:30199 (started by `run`),
because the public relay only answers CORS for the real Foundry origins.

## Foundry v14

`~/Documents/FoundryKeeper/live-test-v14` is a second home with the same layout, for Foundry 14 and
dnd5e 6. Point the tool (and any module's `tests/live/run-live.mjs`) at it with `FK_LIVE_HOME`:

```powershell
$env:FK_LIVE_HOME="$HOME\Documents\FoundryKeeper\live-test-v14"
node "$env:FK_LIVE_HOME\repo\tools\live\fk-live.mjs" sessions v14a 2
```

Nothing is shared with the v13 home, so both can run at the same time. Its `home.json` sets:

- `basePort` (30300): instances take 30301 and up, the PATCH relay takes `basePort` + 99. Without a
  `home.json` the base is 30100.
- `node`: the Node that runs Foundry, relative to the home. Foundry 14 needs Node 24 or 26, so this home
  has its own portable copy and the PC's Node stays as it is.

`seed` refuses to run in a home with a `home.json`, because Zima's Foundry version would replace this one.
Its `seed/` was made by hand: Foundry updated with its own updater, dnd5e from its GitHub release, and the
test world migrated once and copied back, so new instances start already migrated.
(`--world` can't launch a v13 world on v14, so that migration goes through the setup screen.)

In test scripts, Foundry 14's join form calls the user field `userId` (v13: `userid`), so select
`select[name="userid"], select[name="userId"]`.

## The real limit: LegendKeeper's request budget

The PC easily runs many Foundry servers and GM sessions at once (6 GMs log in in about 7 s on the GPU).
What runs out is LegendKeeper's per-key budget: **6,000 requests an hour** (and 300 a minute, 120 writes
a minute), shared by every run and every thread using that key. One full `e2e` run uses roughly
1,000-2,000 requests; three at once on one key emptied the hour's budget, which then blocked every
other user of the key until it reset. So:

- `run` refuses to start when LK reports the hourly window with less than `FK_LK_MIN` (default 2,500)
  left. LK's headers usually show the tighter per-minute window instead, so `run` also counts the full
  e2e runs started on that key in the last hour (`lk-runs.log` in `FK_LIVE_HOME`) and refuses past
  `FK_LK_RUNS_PER_HOUR` (default 2). Runs on other machines using the same key aren't counted.
- With the one Claude Testing key, run **at most two full sync e2e runs per hour**, one at a time or two
  together. Calendar runs and Foundry-only checks are cheap and can run alongside.
- For real parallel sync runs, give each instance its own scratch LK project and key (each key has its
  own budget): `init fk2 --project <id> --key-file ~/.foundrykeeper/secrets/lkAPIKey-fk2.txt`.
