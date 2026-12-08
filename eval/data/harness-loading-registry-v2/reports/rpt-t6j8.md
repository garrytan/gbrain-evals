---
type: report
title: Inner Basin UPS Transfer Test
date: 2026-10-03
station: inner-basin-01
---

# Inner Basin UPS Transfer Test

Logged: 2026-10-03 11:45 UTC.
Registry index: [[reports/registry]].
Related architecture: [[systems/inner-basin-telemetry-bus]].

## Summary

Quarterly mains-fail drill at inner basin telemetry shed one measured an 18 ms transfer dip that reset one auxiliary serial bridge. Replacing aged cell string two lowered transfer latency to 7 ms.

## Operational Telemetry

Routine baseline sampling on inner-basin-01 verified peripheral bus voltage, enclosure humidity, and cyclic checksum continuity prior to and following field servicing. All baseline diagnostics were archived beside the station instrument log for quarterly review.

| Sample | Bus Volts | Temp C | Humidity % | Pressure hPa | CRC Pass |
|---|---|---|---|---|---|
| S1 | 24.50 | 14.6 | 79 | 1016.2 | 4925 |
| S2 | 24.30 | 13.0 | 66 | 1013.5 | 4868 |
| S3 | 24.35 | 14.7 | 69 | 1014.8 | 4843 |
| S4 | 24.25 | 12.0 | 72 | 1012.3 | 4838 |

## Root Cause

Root cause load testing isolated two high-impedance AGM blocks in string two dropping bus voltage to 21.8 V under step load. The root cause was verified against the transfer oscilloscope trace in the instrument log.

## Appendix: Instrument Readout

> DC bus sagged to 21.8 V for 18 ms during simulated utility outage at 10:15 UTC.

## Follow-Up Action

Run conductance checks on all shed UPS strings every six months and file traces in the instrument log.
