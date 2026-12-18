# Thesis network profiles

Start the server with `bash scripts/start-thesis-tests.sh`.
For validation without starting a server: `bash scripts/start-thesis-tests.sh --check`.
A custom generated set can be selected with `--profiles /absolute/path/profiles.json`.
Normal `start-netmusic3d.sh` retains the ordinary production profiles.

The profile clock begins when the receiver's bandwidth test is accepted.
The server launcher alone does not perturb audio; press Start bandwidth test on
that receiver. Existing client menu text still describes the production profiles:
use the ID mapping and server fingerprint for this experiment.

| ID | Thesis effect | Existing client menu label |
| --- | --- | --- |
| 0 | Constant capacity, 10 ms propagation, no other impairments | Fixed link + steady competing traffic |
| 1 | 60 s full capacity, 60 s at 40%, 210 s full recovery | Extreme dip + competing bursts |
| 2 | Independent 1% packet loss | Extreme bursty link + capacity dip |
| 3 | Jitter +/-8 ms around 10 ms | Moderate dip + steady competing traffic |
| 4 | Correlated loss, theoretical stationary mean 1% | Moderate dip + long recovery (138 s) |

Capacity is configured on the receiver and must be calibrated before the study.
These profiles do not establish that 6000 kbit/s is appropriate. Baseline without
simulation requires bandwidth test stopped and incoming adaptation disabled.
Server logs go to a new `data/experiments/<UTC>-<PID>` directory unless
CORELINK_TIMING_DIR is set explicitly. Stop the server manually between runs.
