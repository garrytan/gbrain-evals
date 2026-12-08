---
type: report
title: North Jetty Current Meter Alignment
date: 2026-04-14
station: north-jetty-02
---

# North Jetty Current Meter Alignment

Logged: 2026-04-14 10:30 UTC.
Registry index: [[reports/registry]].
Related architecture: [[systems/north-pier-sensors]].

## Summary

Spring current-profile validation detected a constant 7-degree clockwise heading bias on north jetty Doppler unit D1. Updating the local magnetic declination table aligned vectors with drogue tracks within 1 degree.

## Operational Telemetry

Routine baseline sampling on north-jetty-02 verified peripheral bus voltage, enclosure humidity, and cyclic checksum continuity prior to and following field servicing. All baseline diagnostics were archived beside the station instrument log for quarterly review.

| Sample | Bus Volts | Temp C | Humidity % | Pressure hPa | CRC Pass |
|---|---|---|---|---|---|
| S1 | 24.10 | 12.2 | 77 | 1014.8 | 4943 |
| S2 | 24.50 | 14.3 | 72 | 1015.3 | 4946 |
| S3 | 24.30 | 13.3 | 67 | 1015.6 | 4869 |
| S4 | 24.45 | 13.8 | 70 | 1014.9 | 4864 |

## Root Cause

Root cause review confirmed the bracket swap replaced brass bolts with mildly ferromagnetic stainless fasteners near the internal fluxgate compass. The root cause matched the azimuth offset in the current instrument log.

## Appendix: Instrument Readout

> ADCP fluxgate heading diverged +7.1 degrees from optical transit bearing on slack-water check.

## Follow-Up Action

Install non-magnetic silicon-bronze fasteners on compass mounts and record transit checks in the instrument log.
