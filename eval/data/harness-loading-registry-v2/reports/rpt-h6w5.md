---
type: report
title: Outer Buoy Solar Charge Verification
date: 2026-04-28
station: outer-buoy-07
---

# Outer Buoy Solar Charge Verification

Logged: 2026-04-28 13:10 UTC.
Registry index: [[reports/registry]].
Related architecture: [[systems/beacon-power-array]].

## Summary

Spring power-budget testing on outer channel buoy seven recorded an 18 percent current deficit on photovoltaic string B under clear skies. Replacing the corroded four-pin deck plug restored full charge output.

## Operational Telemetry

Routine baseline sampling on outer-buoy-07 verified peripheral bus voltage, enclosure humidity, and cyclic checksum continuity prior to and following field servicing. All baseline diagnostics were archived beside the station instrument log for quarterly review.

| Sample | Bus Volts | Temp C | Humidity % | Pressure hPa | CRC Pass |
|---|---|---|---|---|---|
| S1 | 24.15 | 13.1 | 81 | 1011.8 | 4851 |
| S2 | 24.30 | 14.2 | 72 | 1013.1 | 4914 |
| S3 | 24.25 | 13.8 | 75 | 1012.4 | 4829 |
| S4 | 24.10 | 15.1 | 78 | 1010.9 | 4912 |

## Root Cause

Root cause inspection revealed green oxide resistance inside pin three of the waterproof deck connector after a pinched O-ring admitted salt spray. The root cause matched the midday voltage sag in the power instrument log.

## Appendix: Instrument Readout

> String B charge controller logged 1.42 A vs 1.74 A reference on string A at 890 W/m2 irradiance.

## Follow-Up Action

Pressure-test replacement deck connectors before deployment and track charge parity in the instrument log.
