---
type: report
title: South Channel Relay Latency Review
date: 2026-10-14
station: south-channel-01
---

# South Channel Relay Latency Review

Logged: 2026-10-14 06:40 UTC.
Registry index: [[reports/registry]].
Related architecture: [[systems/south-channel-link]].

## Summary

During dense morning fog, South Channel Relay Latency Review recorded outbound telemetry queues rising from 42 ms to 285 ms at p99. Staggering auxiliary acoustic polling eliminated contention on the primary serial bus.

## Operational Telemetry

Continuous twenty-four-hour baseline sampling on south-channel-01 captured synchronized environmental, electrical, and checksum diagnostics across six peripheral sensor channels. Automated collection polls ran on scheduled intervals with zero operator overrides, verifying steady power bus regulation, dry enclosure desiccant seals, clean optical link margins, nominal barometric tracking, and redundant thermistor parity throughout the full diurnal tide cycle. Primary clock discipline remained locked to station reference pulses while auxiliary battery strings maintained balanced float currents under coastal humidity. Routine structural checks verified stainless junction mounts, bulkhead cable glands, solar charge regulators, bilge level float contacts, and surge suppression bars across all equipment bays. Every tabular block below summarizes raw periodic snapshots archived prior to final anomaly inspection, ensuring routine operational baselines stay separated from downstream fault diagnostics and verification records. Auxiliary telemetry channels maintained clean framing integrity across coastal gusts, shifting swells, and overnight cooling phases without triggering hardware watchdog resets or redundant power failover paths. Periodic checksum comparisons between primary and secondary bus controllers confirmed nominal serial pacing, consistent supply ripple bounds, and zero unrecovered frame drops during scheduled housekeeping intervals across the full observation span. Archived baseline profiles serve as seasonal calibration references for future station servicing passes, preventive maintenance schedules, sensor drift verification benchmarks, and coastal telemetry reliability reviews across the harbor network.

### Interval 01 (00:00 to 02:59 UTC)
Pass 1 polled six peripheral bus endpoints on south-channel-01 across three consecutive hourly windows. Routine environmental sampling remained inside seasonal operating envelopes for voltage regulation, hull temperature, cabinet humidity, barometric baseline, and cyclic checksum counters. No operator interventions occurred during this observation period, secondary battery rails held steady float regulation under scheduled polling cadence, and primary clock discipline tracked reference pulses cleanly across every bay. Peripheral sensor modules reported consistent zero offsets, clean analog conversion margins, dry desiccant indicators, and nominal surge impedance across all polled lines.
|Slot|Node|BusV|TempC|Hum|hPa|Wind|CRC|
|---|---|---|---|---|---|---|---|
|00:00|bravo-ch-02|24.45|12.4|72|1013.7|11.1|4933|
|00:30|charlie-ch-04|24.30|14.7|75|1008.1|7.4|4902|
|01:00|delta-ch-06|24.65|15.0|66|1014.9|10.3|4897|
|02:30|echo-ch-02|24.40|14.1|61|1011.8|12.2|4890|
Interval 01 summary: bus supply averaged 24.25 V with 21 mV ripple, peak wind reached 11.0 kt, barometer held 1013.1 hPa, cabinet averaged 16.0 C, and peripheral controllers verified 29131 checksums without watchdog resets. Desiccant beads stayed dry, auxiliary optical links maintained nominal receive power, solar shunt monitors stayed balanced across both battery strings, and redundant thermistor pairs agreed inside 0.15 C across every polled endpoint before the next synoptic window. Bulkhead moisture checks, surge arrestor continuity sweeps, serial framing counters, and local reference oscillators reported zero faults throughout the full three-hour baseline observation cycle, confirming stable physical plant conditions ahead of scheduled downstream verification. Automated housekeeping routines archived raw interval snapshots to redundant solid-state storage with clean parity verification and zero controller retry spikes across all six marine telemetry channels.

### Interval 02 (03:00 to 05:59 UTC)
Pass 2 polled six peripheral bus endpoints on south-channel-01 across three consecutive hourly windows. Routine environmental sampling remained inside seasonal operating envelopes for voltage regulation, hull temperature, cabinet humidity, barometric baseline, and cyclic checksum counters. No operator interventions occurred during this observation period, secondary battery rails held steady float regulation under scheduled polling cadence, and primary clock discipline tracked reference pulses cleanly across every bay. Peripheral sensor modules reported consistent zero offsets, clean analog conversion margins, dry desiccant indicators, and nominal surge impedance across all polled lines.
|Slot|Node|BusV|TempC|Hum|hPa|Wind|CRC|
|---|---|---|---|---|---|---|---|
|03:00|charlie-ch-03|24.15|14.4|68|1009.0|7.1|4979|
|03:30|delta-ch-05|24.00|11.9|71|1008.1|11.8|4850|
|04:00|echo-ch-01|24.55|12.2|70|1011.3|9.9|4831|
|05:30|foxtrot-ch-03|24.00|14.5|73|1016.4|8.0|4908|
Interval 02 summary: bus supply averaged 24.30 V with 14 mV ripple, peak wind reached 14.1 kt, barometer held 1009.4 hPa, cabinet averaged 16.4 C, and peripheral controllers verified 29628 checksums without watchdog resets. Desiccant beads stayed dry, auxiliary optical links maintained nominal receive power, solar shunt monitors stayed balanced across both battery strings, and redundant thermistor pairs agreed inside 0.15 C across every polled endpoint before the next synoptic window. Bulkhead moisture checks, surge arrestor continuity sweeps, serial framing counters, and local reference oscillators reported zero faults throughout the full three-hour baseline observation cycle, confirming stable physical plant conditions ahead of scheduled downstream verification. Automated housekeeping routines archived raw interval snapshots to redundant solid-state storage with clean parity verification and zero controller retry spikes across all six marine telemetry channels.

### Interval 03 (06:00 to 08:59 UTC)
Pass 3 polled six peripheral bus endpoints on south-channel-01 across three consecutive hourly windows. Routine environmental sampling remained inside seasonal operating envelopes for voltage regulation, hull temperature, cabinet humidity, barometric baseline, and cyclic checksum counters. No operator interventions occurred during this observation period, secondary battery rails held steady float regulation under scheduled polling cadence, and primary clock discipline tracked reference pulses cleanly across every bay. Peripheral sensor modules reported consistent zero offsets, clean analog conversion margins, dry desiccant indicators, and nominal surge impedance across all polled lines.
|Slot|Node|BusV|TempC|Hum|hPa|Wind|CRC|
|---|---|---|---|---|---|---|---|
|06:00|delta-ch-04|24.15|13.2|64|1014.5|13.9|4909|
|06:30|echo-ch-06|24.00|13.9|75|1016.9|9.6|4848|
|07:00|foxtrot-ch-02|24.35|12.6|82|1016.1|11.9|4821|
|08:30|alpha-ch-04|24.20|13.3|77|1009.4|10.8|4822|
Interval 03 summary: bus supply averaged 24.45 V with 23 mV ripple, peak wind reached 10.0 kt, barometer held 1011.7 hPa, cabinet averaged 15.9 C, and peripheral controllers verified 29565 checksums without watchdog resets. Desiccant beads stayed dry, auxiliary optical links maintained nominal receive power, solar shunt monitors stayed balanced across both battery strings, and redundant thermistor pairs agreed inside 0.15 C across every polled endpoint before the next synoptic window. Bulkhead moisture checks, surge arrestor continuity sweeps, serial framing counters, and local reference oscillators reported zero faults throughout the full three-hour baseline observation cycle, confirming stable physical plant conditions ahead of scheduled downstream verification. Automated housekeeping routines archived raw interval snapshots to redundant solid-state storage with clean parity verification and zero controller retry spikes across all six marine telemetry channels.

### Interval 04 (09:00 to 11:59 UTC)
Pass 4 polled six peripheral bus endpoints on south-channel-01 across three consecutive hourly windows. Routine environmental sampling remained inside seasonal operating envelopes for voltage regulation, hull temperature, cabinet humidity, barometric baseline, and cyclic checksum counters. No operator interventions occurred during this observation period, secondary battery rails held steady float regulation under scheduled polling cadence, and primary clock discipline tracked reference pulses cleanly across every bay. Peripheral sensor modules reported consistent zero offsets, clean analog conversion margins, dry desiccant indicators, and nominal surge impedance across all polled lines.
|Slot|Node|BusV|TempC|Hum|hPa|Wind|CRC|
|---|---|---|---|---|---|---|---|
|09:00|echo-ch-05|24.55|15.2|76|1015.7|5.5|4921|
|09:30|foxtrot-ch-01|24.60|12.7|63|1009.0|11.2|4840|
|10:00|alpha-ch-03|24.55|11.4|78|1012.2|6.1|4949|
|11:30|bravo-ch-05|24.20|15.3|81|1010.6|7.0|4898|
Interval 04 summary: bus supply averaged 24.30 V with 20 mV ripple, peak wind reached 12.1 kt, barometer held 1012.8 hPa, cabinet averaged 16.1 C, and peripheral controllers verified 28822 checksums without watchdog resets. Desiccant beads stayed dry, auxiliary optical links maintained nominal receive power, solar shunt monitors stayed balanced across both battery strings, and redundant thermistor pairs agreed inside 0.15 C across every polled endpoint before the next synoptic window. Bulkhead moisture checks, surge arrestor continuity sweeps, serial framing counters, and local reference oscillators reported zero faults throughout the full three-hour baseline observation cycle, confirming stable physical plant conditions ahead of scheduled downstream verification. Automated housekeeping routines archived raw interval snapshots to redundant solid-state storage with clean parity verification and zero controller retry spikes across all six marine telemetry channels.

### Interval 05 (12:00 to 14:59 UTC)
Pass 5 polled six peripheral bus endpoints on south-channel-01 across three consecutive hourly windows. Routine environmental sampling remained inside seasonal operating envelopes for voltage regulation, hull temperature, cabinet humidity, barometric baseline, and cyclic checksum counters. No operator interventions occurred during this observation period, secondary battery rails held steady float regulation under scheduled polling cadence, and primary clock discipline tracked reference pulses cleanly across every bay. Peripheral sensor modules reported consistent zero offsets, clean analog conversion margins, dry desiccant indicators, and nominal surge impedance across all polled lines.
|Slot|Node|BusV|TempC|Hum|hPa|Wind|CRC|
|---|---|---|---|---|---|---|---|
|12:00|foxtrot-ch-06|24.05|14.0|72|1012.0|13.1|4937|
|12:30|alpha-ch-02|24.60|14.7|83|1014.6|10.2|4922|
|13:00|bravo-ch-04|24.25|13.4|82|1016.2|12.7|4859|
|14:30|charlie-ch-06|24.10|15.7|69|1012.2|5.2|4850|
Interval 05 summary: bus supply averaged 24.25 V with 25 mV ripple, peak wind reached 9.8 kt, barometer held 1009.5 hPa, cabinet averaged 15.3 C, and peripheral controllers verified 29327 checksums without watchdog resets. Desiccant beads stayed dry, auxiliary optical links maintained nominal receive power, solar shunt monitors stayed balanced across both battery strings, and redundant thermistor pairs agreed inside 0.15 C across every polled endpoint before the next synoptic window. Bulkhead moisture checks, surge arrestor continuity sweeps, serial framing counters, and local reference oscillators reported zero faults throughout the full three-hour baseline observation cycle, confirming stable physical plant conditions ahead of scheduled downstream verification. Automated housekeeping routines archived raw interval snapshots to redundant solid-state storage with clean parity verification and zero controller retry spikes across all six marine telemetry channels.

### Interval 06 (15:00 to 17:59 UTC)
Pass 6 polled six peripheral bus endpoints on south-channel-01 across three consecutive hourly windows. Routine environmental sampling remained inside seasonal operating envelopes for voltage regulation, hull temperature, cabinet humidity, barometric baseline, and cyclic checksum counters. No operator interventions occurred during this observation period, secondary battery rails held steady float regulation under scheduled polling cadence, and primary clock discipline tracked reference pulses cleanly across every bay. Peripheral sensor modules reported consistent zero offsets, clean analog conversion margins, dry desiccant indicators, and nominal surge impedance across all polled lines.
|Slot|Node|BusV|TempC|Hum|hPa|Wind|CRC|
|---|---|---|---|---|---|---|---|
|15:00|alpha-ch-01|24.35|14.4|84|1013.6|6.3|4845|
|15:30|bravo-ch-03|24.00|13.5|71|1011.8|5.4|4822|
|16:00|charlie-ch-05|24.15|12.2|78|1011.4|9.5|4981|
|17:30|delta-ch-01|24.60|12.9|73|1012.5|8.2|4920|
Interval 06 summary: bus supply averaged 24.20 V with 18 mV ripple, peak wind reached 10.1 kt, barometer held 1011.4 hPa, cabinet averaged 15.6 C, and peripheral controllers verified 29416 checksums without watchdog resets. Desiccant beads stayed dry, auxiliary optical links maintained nominal receive power, solar shunt monitors stayed balanced across both battery strings, and redundant thermistor pairs agreed inside 0.15 C across every polled endpoint before the next synoptic window. Bulkhead moisture checks, surge arrestor continuity sweeps, serial framing counters, and local reference oscillators reported zero faults throughout the full three-hour baseline observation cycle, confirming stable physical plant conditions ahead of scheduled downstream verification. Automated housekeeping routines archived raw interval snapshots to redundant solid-state storage with clean parity verification and zero controller retry spikes across all six marine telemetry channels.

### Interval 07 (18:00 to 20:59 UTC)
Pass 7 polled six peripheral bus endpoints on south-channel-01 across three consecutive hourly windows. Routine environmental sampling remained inside seasonal operating envelopes for voltage regulation, hull temperature, cabinet humidity, barometric baseline, and cyclic checksum counters. No operator interventions occurred during this observation period, secondary battery rails held steady float regulation under scheduled polling cadence, and primary clock discipline tracked reference pulses cleanly across every bay. Peripheral sensor modules reported consistent zero offsets, clean analog conversion margins, dry desiccant indicators, and nominal surge impedance across all polled lines.
|Slot|Node|BusV|TempC|Hum|hPa|Wind|CRC|
|---|---|---|---|---|---|---|---|
|18:00|bravo-ch-02|24.35|14.8|72|1011.9|14.3|4921|
|18:30|charlie-ch-04|24.20|12.3|67|1011.8|7.2|4930|
|19:00|delta-ch-06|24.15|14.2|82|1014.7|6.1|4957|
|20:30|echo-ch-02|24.40|13.3|69|1010.6|9.0|4968|
Interval 07 summary: bus supply averaged 24.25 V with 15 mV ripple, peak wind reached 11.6 kt, barometer held 1011.3 hPa, cabinet averaged 15.3 C, and peripheral controllers verified 29205 checksums without watchdog resets. Desiccant beads stayed dry, auxiliary optical links maintained nominal receive power, solar shunt monitors stayed balanced across both battery strings, and redundant thermistor pairs agreed inside 0.15 C across every polled endpoint before the next synoptic window. Bulkhead moisture checks, surge arrestor continuity sweeps, serial framing counters, and local reference oscillators reported zero faults throughout the full three-hour baseline observation cycle, confirming stable physical plant conditions ahead of scheduled downstream verification. Automated housekeeping routines archived raw interval snapshots to redundant solid-state storage with clean parity verification and zero controller retry spikes across all six marine telemetry channels.

### Interval 08 (21:00 to 23:59 UTC)
Pass 8 polled six peripheral bus endpoints on south-channel-01 across three consecutive hourly windows. Routine environmental sampling remained inside seasonal operating envelopes for voltage regulation, hull temperature, cabinet humidity, barometric baseline, and cyclic checksum counters. No operator interventions occurred during this observation period, secondary battery rails held steady float regulation under scheduled polling cadence, and primary clock discipline tracked reference pulses cleanly across every bay. Peripheral sensor modules reported consistent zero offsets, clean analog conversion margins, dry desiccant indicators, and nominal surge impedance across all polled lines.
|Slot|Node|BusV|TempC|Hum|hPa|Wind|CRC|
|---|---|---|---|---|---|---|---|
|21:00|charlie-ch-03|24.65|15.2|76|1014.4|5.7|4835|
|21:30|delta-ch-05|24.40|12.7|79|1012.7|12.6|4898|
|22:00|echo-ch-01|24.25|13.0|62|1015.1|8.5|4877|
|23:30|foxtrot-ch-03|24.60|13.7|73|1011.5|4.8|4946|
Interval 08 summary: bus supply averaged 24.30 V with 20 mV ripple, peak wind reached 11.7 kt, barometer held 1011.6 hPa, cabinet averaged 15.2 C, and peripheral controllers verified 29654 checksums without watchdog resets. Desiccant beads stayed dry, auxiliary optical links maintained nominal receive power, solar shunt monitors stayed balanced across both battery strings, and redundant thermistor pairs agreed inside 0.15 C across every polled endpoint before the next synoptic window. Bulkhead moisture checks, surge arrestor continuity sweeps, serial framing counters, and local reference oscillators reported zero faults throughout the full three-hour baseline observation cycle, confirming stable physical plant conditions ahead of scheduled downstream verification. Automated housekeeping routines archived raw interval snapshots to redundant solid-state storage with clean parity verification and zero controller retry spikes across all six marine telemetry channels.

## Root Cause

Root cause inspection isolated simultaneous transmit grants between the fog-signal status poller and the primary packet aggregator on bus slot four. When both schedulers aligned on minute boundaries, hardware flow control deferred outbound frames across three consecutive polling windows.

## Appendix: Instrument Readout

> Aggregator slot four asserted CTS pause for 285 ms while acoustic poller P3 held shared framing buffer #1902.

## Follow-Up Action

Offset acoustic status polling by 400 ms from telemetry frame boundaries and verify zero overlap across seven tidal cycles.
