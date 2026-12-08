---
type: report
title: Inner Harbor Tide Gauge Zero Check
date: 2026-08-22
station: inner-harbor-05
---

# Inner Harbor Tide Gauge Zero Check

Logged: 2026-08-22 14:35 UTC.
Registry index: [[reports/registry]].
Related architecture: [[systems/inner-basin-telemetry-bus]].

## Summary

Quarterly datum check against brass staff benchmark BM-14 detected a constant 14 mm low bias on the stilling-well radar transducer. Re-leveling the mounting flange restored datum agreement within 1 mm.

## Operational Telemetry

Routine baseline sampling on inner-harbor-05 verified peripheral bus voltage, enclosure humidity, and cyclic checksum continuity prior to and following field servicing. All baseline diagnostics were archived beside the station instrument log for quarterly review.

| Sample | Bus Volts | Temp C | Humidity % | Pressure hPa | CRC Pass |
|---|---|---|---|---|---|
| S1 | 24.35 | 13.9 | 64 | 1014.9 | 4826 |
| S2 | 24.20 | 13.0 | 73 | 1010.6 | 4847 |
| S3 | 24.15 | 13.4 | 70 | 1012.7 | 4940 |
| S4 | 24.30 | 12.6 | 71 | 1015.0 | 4873 |

## Root Cause

Root cause verification determined barge fender replacement vibrated the stilling-well clamp bolts loose by 1.5 degrees off plumb. The root cause aligned with the step change recorded in the datum instrument log.

## Appendix: Instrument Readout

> Radar range offset shifted +14.2 mm at 11:02 UTC concurrent with pier crane impact accelerometer spike.

## Follow-Up Action

Install thread-locking washers on mounting flange studs and audit datum drift via the weekly instrument log.
