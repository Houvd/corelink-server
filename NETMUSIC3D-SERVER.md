# NetMusic3D Corelink server (macOS and Linux)

Use branch `NetMusic3D-Server` of `https://github.com/Houvd/corelink-server`.
It includes the server receiver modules, per-receiver HOA feedback/routing,
server-side link simulation, traffic byte metrics and timing diagnostics.
Installing the upstream Corelink package alone does not include these changes.

## Prerequisites

This release retains the existing Node 16 runtime requirement; migration to
a supported Node release is separate work. Do not expose the example server
and its example accounts directly to the Internet.

On Ubuntu, install build tools for the native SQLite dependency:

```sh
sudo apt-get update
sudo apt-get install -y build-essential python3 git ca-certificates
```

On macOS, install Xcode Command Line Tools if absent (`xcode-select --install`).
Node does not need to be installed in advance: setup reuses a compatible Node 16
or downloads a SHA-256-verified Node 16.20.2 into `.runtime/node`, without changing
global Node or shell profiles. Alternatively select your existing nvm runtime:

```sh
nvm install 16.20.2
nvm use 16.20.2
```

## Install

```sh
git clone --branch NetMusic3D-Server https://github.com/Houvd/corelink-server.git
cd corelink-server
bash scripts/setup-netmusic3d.sh
bash scripts/start-netmusic3d.sh
```

A source ZIP from this branch also works: extract it, enter the extracted
directory and run the same two scripts. This standalone server has no Git
submodules. Node dependencies are installed locally on the destination machine;
never copy `node_modules` from macOS to Linux or between CPU architectures.

The setup checks that the server is stopped, prepares locked dependencies in a
staging directory, verifies the SQLite binding and runs receiver tests before
migrating SQLite. Existing dependencies are retained for recovery. Example seeds run only when no database
exists. Stop the server before setup/update. Existing databases are backed up
before migrations, including any WAL/SHM sidecars. If first-time initialization
fails, the failed initial database is retained as `.failed-*` and an existing
database snapshot is restored after handles close. Logs identify the failing
phase and backup path; fix the error before retrying.

The repository includes example TLS material and example seed accounts; setup
does not copy credentials, private runtime data or accounts from another host.
To retain an existing installation's users/workspaces, transfer its stopped
SQLite database and configuration separately before running setup.

## Connect clients

Run one server for the session. Clients on other computers connect to this
server's LAN IP, not `localhost`. Allow incoming TCP 20010 (control) and UDP
20011 (audio) on the server. TCP audio uses 20011 when selected; WebSocket uses
20013. Do not start a second server on ports already occupied.

Plugin logs are stored on each plugin host in `~/.netmusic3d/metrics`.
Server traffic diagnostics are configured by `LOGGING.md` and `traffic-metrics.js`;
the SQLite database and ordinary server data live in `data/`.

## Update

Stop the server, then:

```sh
git pull --ff-only origin NetMusic3D-Server
nvm use
bash scripts/setup-netmusic3d.sh
bash scripts/start-netmusic3d.sh
```

For ZIP installations, extract the new release into a new folder and transfer
the stopped database/configuration before setup. Keep the old folder as backup.
Do not use `npm run devinstall`, rollback or seed commands on an existing
installation: those upstream development commands can delete its data.


## Serial receiver channel reservations

Updated NetMusic3D senders declare their maximum input layout before sending.
Corelink assigns stable workspace output blocks using the first contiguous free
range large enough for the declared maximum. Without departures, a
9-channel sender followed by a 4-channel sender reserves 1–9 and 10–13 on
updated receivers. Per-receiver HOA reductions use only the prefix of the
reserved block. Manual output overrides remain local to each receiver.

Muting, unsubscribing and HOA reductions retain the complete reservation.
Removing a sender releases its block without moving surviving sources. A new
or returning sender reuses the lowest suitable gap, or follows existing blocks
when none fits. For example, a sender leaving 1–4 can reclaim 1–4 on reconnect
while a peer stays at 5–8, provided the free range has not been taken meanwhile.
Separated smaller gaps cannot be combined into one split source. Receivers
clip output beyond their track capacity; this does not reduce network bytes.
Legacy clients without declarations remain manually routed.

The server also includes bounded asynchronous logging, retry/backoff for
interrupted writes, and traffic-byte diagnostics. Run `npm run test:receiver`
and `node tests/logger-resilience-test.js` to check these components without
starting a server. Stop the running server before updating and restart it
with the usual launcher afterward; updating source does not replace a live
Node process.

## Installation diagnostics

Logs live in `~/.netmusic3d/install-logs`. `--offline` refuses downloads and
requires a compatible existing runtime and populated npm caches. Use
`NETMUSIC_NODE_BIN=/absolute/path/to/node` to select an explicit Node 16.
The launcher reuses the runtime without downloading one. Ubuntu/Debian setup
can request sudo to install missing native build prerequisites; Xcode licenses
require manual completion on macOS. No ports/firewall rules or system services
are installed automatically. An active installer lock must be resolved before
launching the server. Keep logs, dependency backups and database snapshots.

## Thesis profiles and client menu

Use `bash scripts/start-thesis-tests.sh --check` to validate the experimental
profile set without opening ports. Start it manually with
`bash scripts/start-thesis-tests.sh`; the normal launcher retains production
profiles. The receiver starts the actual perturbation with Start bandwidth test.

Clients with catalog discovery show the loaded server names, descriptions and
stage durations, including the 330-second capacity-drop/recovery cycle. They
cannot select an unloaded set. Catalog lookup is authenticated, scoped to the
receiver and read-only; it does not start, stop or renew a simulation. Older
clients require the ID mapping in `experiments/network-validation/README.md`.
Restart the server after updating configuration or runtime source.
