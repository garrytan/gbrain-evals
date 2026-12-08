---
type: report
title: Drydock Sump Float Switch Audit
date: 2026-06-11
station: drydock-02
---

# Drydock Sump Float Switch Audit

Logged: 2026-06-11 07:50 UTC.
Registry index: [[reports/registry]].
Related architecture: [[systems/drydock-valve-manifold]].

## Summary

Monthly drydock wet-well testing found auxiliary float switch FS-04 pausing midway along its stainless guide rod. Cleaning marine scale off the shaft restored smooth activation across five consecutive lift tests.

## Operational Telemetry

Routine baseline sampling on drydock-02 verified peripheral bus voltage, enclosure humidity, and cyclic checksum continuity prior to and following field servicing. All baseline diagnostics were archived beside the station instrument log for quarterly review.

| Sample | Bus Volts | Temp C | Humidity % | Pressure hPa | CRC Pass |
|---|---|---|---|---|---|
| S1 | 24.15 | 12.9 | 79 | 1012.6 | 4821 |
| S2 | 24.50 | 15.0 | 70 | 1010.1 | 4940 |
| S3 | 24.35 | 14.6 | 65 | 1015.0 | 4915 |
| S4 | 24.10 | 12.1 | 64 | 1012.5 | 4862 |

## Root Cause

Root cause review identified calcareous film buildup along the splash-zone portion of the stainless guide shaft. The root cause was confirmed by comparing switch bounce counts in the sump instrument log.

## Appendix: Instrument Readout

> Float switch FS-04 failed to close within 8 seconds at 1.45 m sump level during wet test cycle three.

## Follow-Up Action

Add ultrasonic descaling of float guide rods to the quarterly checklist and verify via the station instrument log.
