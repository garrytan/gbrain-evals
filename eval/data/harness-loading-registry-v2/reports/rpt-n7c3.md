---
type: report
title: West Jetty Relay Socket Check
date: 2026-11-18
station: west-jetty-01
---

# West Jetty Relay Socket Check

Logged: 2026-11-18 08:55 UTC.
Registry index: [[reports/registry]].
Related architecture: [[systems/harbor-relay-architecture]].

## Summary

Following three microwave link flaps across the west jetty span, 14 half-open relay sockets lingered in CLOSE_WAIT state for over an hour. Tuning kernel keepalive probes to 20 seconds cleared stale descriptors cleanly.

## Operational Telemetry

Routine baseline sampling on west-jetty-01 verified peripheral bus voltage, enclosure humidity, and cyclic checksum continuity prior to and following field servicing. All baseline diagnostics were archived beside the station instrument log for quarterly review.

| Sample | Bus Volts | Temp C | Humidity % | Pressure hPa | CRC Pass |
|---|---|---|---|---|---|
| S1 | 24.35 | 14.9 | 64 | 1012.5 | 4862 |
| S2 | 24.20 | 15.0 | 69 | 1014.2 | 4871 |
| S3 | 24.45 | 14.5 | 66 | 1015.1 | 4880 |
| S4 | 24.10 | 12.7 | 75 | 1016.0 | 4825 |

## Root Cause

Root cause diagnostics established that the default 7200-second system keepalive timer left orphaned relay sockets pinned after brief radio fades. The root cause matched descriptor growth logged in the relay instrument log.

## Appendix: Instrument Readout

> Socket monitor recorded 14 orphaned relay descriptors in CLOSE_WAIT following 04:12 UTC microwave fade.

## Follow-Up Action

Persist the 20-second keepalive sysctl profile across jetty hosts and audit descriptor counts in the instrument log.
