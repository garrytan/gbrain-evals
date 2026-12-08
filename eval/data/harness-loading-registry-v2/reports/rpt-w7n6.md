---
type: report
title: Drydock Hydraulic Manifold Bleed Audit
date: 2026-09-02
station: drydock-03
---

# Drydock Hydraulic Manifold Bleed Audit

Logged: 2026-09-02 15:00 UTC.
Registry index: [[reports/registry]].
Related architecture: [[systems/drydock-valve-manifold]].

## Summary

Full-stroke actuator verification on drydock gate three measured a 4.5-second spongy delay during initial closing pressure ramp. Bleeding entrained air from the high-point accumulator restored crisp 22-second closure.

## Operational Telemetry

Routine baseline sampling on drydock-03 verified peripheral bus voltage, enclosure humidity, and cyclic checksum continuity prior to and following field servicing. All baseline diagnostics were archived beside the station instrument log for quarterly review.

| Sample | Bus Volts | Temp C | Humidity % | Pressure hPa | CRC Pass |
|---|---|---|---|---|---|
| S1 | 24.45 | 12.1 | 80 | 1016.9 | 4918 |
| S2 | 24.45 | 15.1 | 73 | 1012.8 | 4959 |
| S3 | 24.50 | 15.4 | 82 | 1016.9 | 4916 |
| S4 | 24.50 | 14.8 | 83 | 1012.6 | 4929 |

## Root Cause

Root cause analysis traced micro-bubbles to a weeping suction union on auxiliary charge pump P2 following filter servicing. The root cause was confirmed by the pressure-ramp inflection in the actuator instrument log.

## Appendix: Instrument Readout

> Actuator manifold pressure stalled at 48 bar for 4.5 seconds before completing gate closure stroke.

## Follow-Up Action

Torque pump suction unions with calibrated crowfoot wrenches and log bleed verification in the instrument log.
