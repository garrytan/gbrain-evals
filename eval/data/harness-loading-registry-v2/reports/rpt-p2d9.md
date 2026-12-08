---
type: report
title: East Channel Barometer Zero Audit
date: 2026-07-04
station: east-channel-02
---

# East Channel Barometer Zero Audit

Logged: 2026-07-04 12:40 UTC.
Registry index: [[reports/registry]].
Related architecture: [[systems/inner-basin-telemetry-bus]].

## Summary

Mid-summer intercomparison against the harbor master reference barometer detected a 0.9 hPa lag on east channel pressure sensor B4 during frontal passages. Clearing the occluded static port mesh restored 0.1 hPa tracking.

## Operational Telemetry

Routine baseline sampling on east-channel-02 verified peripheral bus voltage, enclosure humidity, and cyclic checksum continuity prior to and following field servicing. All baseline diagnostics were archived beside the station instrument log for quarterly review.

| Sample | Bus Volts | Temp C | Humidity % | Pressure hPa | CRC Pass |
|---|---|---|---|---|---|
| S1 | 24.35 | 15.3 | 71 | 1014.2 | 4857 |
| S2 | 24.45 | 12.7 | 66 | 1013.7 | 4904 |
| S3 | 24.15 | 12.7 | 81 | 1011.4 | 4903 |
| S4 | 24.40 | 12.2 | 68 | 1011.3 | 4914 |

## Root Cause

Root cause inspection discovered dried salt-fly debris obstructing 70 percent of the sintered static pressure inlet. The root cause explained the damped pressure slope recorded in the station instrument log.

## Appendix: Instrument Readout

> Sensor B4 trailed reference barometer by 0.92 hPa over a 45-minute trough passage at 1004.2 hPa.

## Follow-Up Action

Inspect sintered static inlets monthly during summer and confirm step response in the instrument log.
