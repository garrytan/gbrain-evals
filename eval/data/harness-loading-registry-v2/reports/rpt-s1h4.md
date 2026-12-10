---
type: report
title: West Channel Buoy Telemetry Review
date: 2026-08-09
station: west-channel-02
---

# West Channel Buoy Telemetry Review

Logged: 2026-08-09 07:20 UTC.
Registry index: [[reports/registry]].
Related architecture: [[systems/west-channel-buoy-network]].

## Summary

During a 2.8-meter swell event, west channel buoy two recorded 3.4 percent VHF telemetry packet loss. Tightening the loosened mast dipole feedpoint returned standing wave ratio from 2.6 down to 1.2.

## Operational Telemetry

Routine baseline sampling on west-channel-02 verified peripheral bus voltage, enclosure humidity, and cyclic checksum continuity prior to and following field servicing. All baseline diagnostics were archived beside the station instrument log for quarterly review.

| Sample | Bus Volts | Temp C | Humidity % | Pressure hPa | CRC Pass |
|---|---|---|---|---|---|
| S1 | 24.25 | 13.8 | 76 | 1014.9 | 4922 |
| S2 | 24.10 | 14.2 | 73 | 1013.2 | 4839 |
| S3 | 24.45 | 13.4 | 66 | 1011.9 | 4928 |
| S4 | 24.35 | 15.2 | 83 | 1013.8 | 4953 |

## Root Cause

Root cause inspection found cyclic mast flex had backed off the N-type coaxial collar by one-quarter turn. The root cause correlated directly with roll-angle fade bursts in the RF instrument log.

## Appendix: Instrument Readout

> Forward-reverse bridge logged SWR 2.64 during 18-degree buoy roll peaks on VHF channel 14.

## Follow-Up Action

Apply self-amalgamating silicone tape over all buoy coaxial collars and verify SWR in the instrument log.
