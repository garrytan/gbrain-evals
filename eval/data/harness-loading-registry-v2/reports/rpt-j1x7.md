---
type: report
title: Channel Salinity Probe Drift Check
date: 2026-09-15
station: west-channel-04
---

# Channel Salinity Probe Drift Check

Logged: 2026-09-15 10:00 UTC.
Registry index: [[reports/registry]].
Related architecture: [[systems/west-channel-buoy-network]].

## Summary

Comparison against bottled reference seawater revealed a 0.4 PSU downward drift on west channel conductivity probe C2. Cleaning the platinum cell and running a two-point calibration restored accuracy within 0.03 PSU.

## Operational Telemetry

Routine baseline sampling on west-channel-04 verified peripheral bus voltage, enclosure humidity, and cyclic checksum continuity prior to and following field servicing. All baseline diagnostics were archived beside the station instrument log for quarterly review.

| Sample | Bus Volts | Temp C | Humidity % | Pressure hPa | CRC Pass |
|---|---|---|---|---|---|
| S1 | 24.40 | 14.9 | 72 | 1010.1 | 4862 |
| S2 | 24.35 | 14.8 | 65 | 1014.2 | 4927 |
| S3 | 24.30 | 12.1 | 66 | 1013.7 | 4868 |
| S4 | 24.35 | 12.7 | 71 | 1014.8 | 4849 |

## Root Cause

Root cause examination showed thin algal biofilm coating the internal glass walls of the inductive conductivity cell. The root cause tracked the gradual six-week slope visible in the water-quality instrument log.

## Appendix: Instrument Readout

> Cell C2 measured 31.62 PSU against 32.04 PSU standard solution prior to enzymatic wipe.

## Follow-Up Action

Shorten summer anti-fouling wiper interval to six hours and audit drift weekly in the instrument log.
