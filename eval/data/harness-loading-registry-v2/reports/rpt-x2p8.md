---
type: report
title: South Channel AIS Transponder Check
date: 2026-07-30
station: south-channel-03
---

# South Channel AIS Transponder Check

Logged: 2026-07-30 06:30 UTC.
Registry index: [[reports/registry]].
Related architecture: [[systems/south-channel-link]].

## Summary

Timing health inspection on south channel AIS base station three measured 1.4 ms TDMA slot jitter under overcast skies. Replacing the corroded active GPS splitter restored sub-microsecond 1 PPS lock.

## Operational Telemetry

Routine baseline sampling on south-channel-03 verified peripheral bus voltage, enclosure humidity, and cyclic checksum continuity prior to and following field servicing. All baseline diagnostics were archived beside the station instrument log for quarterly review.

| Sample | Bus Volts | Temp C | Humidity % | Pressure hPa | CRC Pass |
|---|---|---|---|---|---|
| S1 | 24.15 | 13.3 | 79 | 1014.4 | 4913 |
| S2 | 24.10 | 12.5 | 78 | 1012.3 | 4868 |
| S3 | 24.50 | 12.9 | 77 | 1014.8 | 4951 |
| S4 | 24.30 | 14.3 | 72 | 1016.1 | 4934 |

## Root Cause

Root cause testing found 11 dB insertion loss inside the moisture-damaged coax splitter forcing periodic holdover oscillator drift. The root cause matched the satellite C/N0 drops in the timing instrument log.

## Appendix: Instrument Readout

> GPS discipline entered holdover 9 times in 24 hours with peak slot offset +1.42 ms.

## Follow-Up Action

Relocate GPS splitters inside desiccant-sealed rack bays and track C/N0 floors in the instrument log.
