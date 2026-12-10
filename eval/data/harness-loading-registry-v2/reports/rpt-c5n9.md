---
type: report
title: West Jetty Anemometer Bearing Audit
date: 2026-05-03
station: west-jetty-03
---

# West Jetty Anemometer Bearing Audit

Logged: 2026-05-03 11:20 UTC.
Registry index: [[reports/registry]].
Related architecture: [[systems/west-channel-buoy-network]].

## Summary

Low-wind calibration checks showed cup anemometer start-up stall below 4 knots on the upper jetty mast. Replacing the sealed ceramic bearing cartridge restored threshold response to 1.2 knots.

## Operational Telemetry

Routine baseline sampling on west-jetty-03 verified peripheral bus voltage, enclosure humidity, and cyclic checksum continuity prior to and following field servicing. All baseline diagnostics were archived beside the station instrument log for quarterly review.

| Sample | Bus Volts | Temp C | Humidity % | Pressure hPa | CRC Pass |
|---|---|---|---|---|---|
| S1 | 24.50 | 14.7 | 70 | 1011.7 | 4956 |
| S2 | 24.40 | 13.6 | 71 | 1016.6 | 4869 |
| S3 | 24.40 | 13.7 | 80 | 1014.9 | 4930 |
| S4 | 24.50 | 15.1 | 73 | 1014.0 | 4919 |

## Root Cause

Root cause inspection found salt crust infiltration past a cracked lower labyrinth seal after winter gale exposure. The root cause matched the low-speed flatline signature in the mast instrument log.

## Appendix: Instrument Readout

> Rotor pulse frequency stayed 0.0 Hz for 18 minutes while adjacent ultrasonic reference read 3.6 knots.

## Follow-Up Action

Apply silicone collar grease during semi-annual mast servicing and recheck the station instrument log.
