---
type: report
title: North Pier Cathodic Potential Survey
date: 2026-10-19
station: north-pier-04
---

# North Pier Cathodic Potential Survey

Logged: 2026-10-19 08:05 UTC.
Registry index: [[reports/registry]].
Related architecture: [[systems/north-pier-sensors]].

## Summary

Autumn hull-and-piling corrosion survey recorded bay six steel piling potential rising from -860 mV to -740 mV vs Ag/AgCl. Re-seating the oxidized zinc anode jumper strap restored protection to -875 mV.

## Operational Telemetry

Routine baseline sampling on north-pier-04 verified peripheral bus voltage, enclosure humidity, and cyclic checksum continuity prior to and following field servicing. All baseline diagnostics were archived beside the station instrument log for quarterly review.

| Sample | Bus Volts | Temp C | Humidity % | Pressure hPa | CRC Pass |
|---|---|---|---|---|---|
| S1 | 24.20 | 14.4 | 69 | 1015.0 | 4875 |
| S2 | 24.15 | 13.0 | 64 | 1015.5 | 4918 |
| S3 | 24.25 | 13.5 | 79 | 1012.8 | 4833 |
| S4 | 24.15 | 14.0 | 82 | 1011.3 | 4880 |

## Root Cause

Root cause inspection found crevice corrosion beneath the crimp lug joining anode bay six to the pier bonding bus. The root cause matched the step rise recorded in the cathodic instrument log.

## Appendix: Instrument Readout

> Reference half-cell Bay-6 read -742 mV vs Ag/AgCl before jumper replacement and -876 mV after.

## Follow-Up Action

Coat re-seated bonding lugs with marine dielectric mastic and verify potentials in the instrument log.
