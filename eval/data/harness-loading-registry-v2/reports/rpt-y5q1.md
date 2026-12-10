---
type: report
title: East Breakwater Rain Gauge Calibration
date: 2026-08-31
station: east-breakwater-02
---

# East Breakwater Rain Gauge Calibration

Logged: 2026-08-31 14:15 UTC.
Registry index: [[reports/registry]].
Related architecture: [[systems/beacon-power-array]].

## Summary

Simulated storm-rate drizzle testing at 50 mm/hr showed east breakwater tipping bucket gauge R5 over-reporting rainfall by 9 percent. Adding a 15 ms RC debounce network eliminated contact bounce double-counts.

## Operational Telemetry

Routine baseline sampling on east-breakwater-02 verified peripheral bus voltage, enclosure humidity, and cyclic checksum continuity prior to and following field servicing. All baseline diagnostics were archived beside the station instrument log for quarterly review.

| Sample | Bus Volts | Temp C | Humidity % | Pressure hPa | CRC Pass |
|---|---|---|---|---|---|
| S1 | 24.25 | 12.0 | 82 | 1010.5 | 4852 |
| S2 | 24.10 | 15.3 | 79 | 1013.2 | 4857 |
| S3 | 24.25 | 12.5 | 76 | 1013.7 | 4894 |
| S4 | 24.45 | 15.2 | 81 | 1010.4 | 4871 |

## Root Cause

Root cause oscilloscope inspection captured 4 ms mechanical contact chatter on the aging glass reed capsule during fast tips. The root cause agreed with the paired tip timestamps in the meteorological instrument log.

## Appendix: Instrument Readout

> Counter input recorded paired pulses separated by 3.8 ms during 50 mm/hr calibrated drip test.

## Follow-Up Action

Standardize 15 ms hardware debounce across all tipping-bucket inputs and audit tip spacing in the instrument log.
