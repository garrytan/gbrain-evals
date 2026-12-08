---
type: report
title: North Pier Pump Flow Calibration
date: 2026-11-29
station: north-pier-01
---

# North Pier Pump Flow Calibration

Logged: 2026-11-29 09:05 UTC.
Registry index: [[reports/registry]].
Related architecture: [[systems/north-pier-sensors]].

## Summary

Post-maintenance verification on North Pier circulation pump one recorded a 1.8 percent high bias across the mid-range flow curve. Recalibration against the portable Coriolis bench loop brought error inside 0.2 percent.

## Operational Telemetry

Routine baseline sampling on north-pier-01 verified peripheral bus voltage, enclosure humidity, and cyclic checksum continuity prior to and following field servicing. All baseline diagnostics were archived beside the station instrument log for quarterly review.

| Sample | Bus Volts | Temp C | Humidity % | Pressure hPa | CRC Pass |
|---|---|---|---|---|---|
| S1 | 24.45 | 15.2 | 69 | 1015.2 | 4899 |
| S2 | 24.50 | 14.5 | 76 | 1010.9 | 4846 |
| S3 | 24.15 | 13.7 | 83 | 1012.6 | 4845 |
| S4 | 24.30 | 12.9 | 70 | 1012.5 | 4900 |

## Root Cause

Root cause analysis traced the 1.8 percent flow offset to a 1.2 mm thicker flange gasket that shifted the impeller pickup coil away from the magnet ring. Both root cause findings were verified against the bench instrument log.

## Appendix: Instrument Readout

> Pickup pulse factor drifted from 410.0 to 417.4 pulses per liter across 60 to 120 L/min bench checks.

## Follow-Up Action

Stock OEM 2.0 mm elastomer gaskets only and log coil air-gap clearances in the maintenance instrument log.
