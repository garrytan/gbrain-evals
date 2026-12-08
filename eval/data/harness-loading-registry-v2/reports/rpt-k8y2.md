---
type: report
title: North Breakwater Fog Horn Relay Check
date: 2026-10-27
station: north-breakwater-03
---

# North Breakwater Fog Horn Relay Check

Logged: 2026-10-27 15:25 UTC.
Registry index: [[reports/registry]].
Related architecture: [[systems/beacon-power-array]].

## Summary

Acoustic timing verification on north breakwater fog emitter three measured a 0.6-second delay on blast onset during humid evenings. Replacing the degraded RC snubber restored crisp 30-second cadence.

## Operational Telemetry

Routine baseline sampling on north-breakwater-03 verified peripheral bus voltage, enclosure humidity, and cyclic checksum continuity prior to and following field servicing. All baseline diagnostics were archived beside the station instrument log for quarterly review.

| Sample | Bus Volts | Temp C | Humidity % | Pressure hPa | CRC Pass |
|---|---|---|---|---|---|
| S1 | 24.10 | 13.0 | 75 | 1011.4 | 4889 |
| S2 | 24.20 | 13.6 | 78 | 1016.9 | 4892 |
| S3 | 24.45 | 13.4 | 73 | 1010.2 | 4899 |
| S4 | 24.25 | 15.4 | 76 | 1010.9 | 4850 |

## Root Cause

Root cause bench testing found elevated ESR in the 0.47 uF snubber capacitor causing contactor triac misfire on inductive startup. The root cause aligned with the blast-duration jitter in the acoustic instrument log.

## Appendix: Instrument Readout

> Contactor output lagged trigger pulse by 610 ms across four consecutive cycles at 94 percent relative humidity.

## Follow-Up Action

Upgrade snubber modules to hermetically potted film capacitors and recheck timing in the instrument log.
