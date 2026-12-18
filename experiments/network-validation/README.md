# Thesis network profiles

Start the server with `bash scripts/start-thesis-tests.sh`.
For validation without starting a server: `bash scripts/start-thesis-tests.sh --check`.
A custom generated set can be selected with `--profiles /absolute/path/profiles.json`.
Normal `start-netmusic3d.sh` retains the ordinary production profiles.

The profile clock begins when the receiver's bandwidth test is accepted.
The server launcher alone does not perturb audio; press Start bandwidth test on
that receiver. Updated clients request the loaded catalog and show these names
and durations automatically. Connect a receiver and select a realistic test mode.
Only the set loaded by the current server is shown; the normal launcher loads
production profiles instead. Older clients retain production labels: use IDs
and the server fingerprint when testing those clients, or update them first.

| ID | Updated client menu label | Thesis effect |
| --- | --- | --- |
| 0 | Clean link | Constant capacity, 10 ms propagation, no other impairments |
| 1 | Capacity drop and recovery | 60 s full capacity, 60 s at 40%, 210 s full recovery |
| 2 | Independent packet loss | Independent 1% packet loss |
| 3 | Variable delay (jitter) | Jitter +/-8 ms around 10 ms |
| 4 | Burst packet loss | Correlated loss, theoretical stationary mean 1% |

Names and descriptions come from `profiles.json`; the authenticated read-only
catalog request does not start, stop or renew a test.

Capacity is configured on the receiver and must be calibrated before the study.
These profiles do not establish that 6000 kbit/s is appropriate. Baseline without
simulation requires bandwidth test stopped and incoming adaptation disabled.
Server logs go to a new `data/experiments/<UTC>-<PID>` directory unless
CORELINK_TIMING_DIR is set explicitly. Stop the server manually between runs.
