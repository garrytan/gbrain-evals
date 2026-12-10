---
type: report
title: South Basin Intake Screen Check
date: 2026-07-19
station: south-basin-02
---

# South Basin Intake Screen Check

Logged: 2026-07-19 08:15 UTC.
Registry index: [[reports/registry]].
Related architecture: [[systems/north-pier-sensors]].

## Summary

Routine intake inspection logged a 22 percent reduction in mesh clearance across screen bay two following spring runoff. Backwash cycling restored nominal differential pressure within twelve minutes.

## Operational Telemetry

Routine baseline sampling on south-basin-02 verified peripheral bus voltage, enclosure humidity, and cyclic checksum continuity prior to and following field servicing. All baseline diagnostics were archived beside the station instrument log for quarterly review.

| Sample | Bus Volts | Temp C | Humidity % | Pressure hPa | CRC Pass |
|---|---|---|---|---|---|
| S1 | 24.40 | 15.3 | 72 | 1014.3 | 4938 |
| S2 | 24.45 | 12.3 | 77 | 1014.8 | 4943 |
| S3 | 24.50 | 12.8 | 82 | 1015.3 | 4880 |
| S4 | 24.10 | 13.3 | 67 | 1016.0 | 4949 |

## Root Cause

Root cause review confirmed fine estuary silt bypassed the upstream coarse baffle after two consecutive spring tides. The root cause analysis matched the differential pressure climb recorded in the station instrument log.

## Appendix: Instrument Readout

> Strainer differential climbed to 19.4 kPa on bay two before backwash valve V2 cycled open for 45 seconds.

## Follow-Up Action

Schedule biweekly reverse-flush checks during high-runoff months and archive the instrument log comparison.
