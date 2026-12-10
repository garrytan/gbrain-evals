---
type: report
title: South Pier Optical Turbidity Check
date: 2026-06-25
station: south-pier-04
---

# South Pier Optical Turbidity Check

Logged: 2026-06-25 09:30 UTC.
Registry index: [[reports/registry]].
Related architecture: [[systems/north-pier-sensors]].

## Summary

Routine optical calibration on south pier turbidity probe N2 showed elevated 6.4 NTU baseline spikes in clear water. Re-indexing the wiper parking stop eliminated partial beam occlusion.

## Operational Telemetry

Routine baseline sampling on south-pier-04 verified peripheral bus voltage, enclosure humidity, and cyclic checksum continuity prior to and following field servicing. All baseline diagnostics were archived beside the station instrument log for quarterly review.

| Sample | Bus Volts | Temp C | Humidity % | Pressure hPa | CRC Pass |
|---|---|---|---|---|---|
| S1 | 24.35 | 14.5 | 65 | 1012.4 | 4839 |
| S2 | 24.40 | 13.6 | 68 | 1011.9 | 4878 |
| S3 | 24.15 | 14.4 | 83 | 1015.8 | 4877 |
| S4 | 24.20 | 13.9 | 82 | 1015.7 | 4940 |

## Root Cause

Root cause disassembly found a slipped set screw on the miniature stepper hub allowing the neoprene wiper blade to park across the emitter window edge. The root cause matched the periodic NTU spikes in the instrument log.

## Appendix: Instrument Readout

> Turbidity baseline jumped from 0.8 NTU to 6.4 NTU immediately after 06:00 UTC wiper sweep.

## Follow-Up Action

Replace brass hub set screws with knurled stainless fasteners and confirm zero baseline in the instrument log.
