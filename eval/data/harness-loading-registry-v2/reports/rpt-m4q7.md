---
type: report
title: Outer Breakwater Relay Timing Audit
date: 2026-12-06
station: breakwater-station-04
---

# Outer Breakwater Relay Timing Audit

Logged: 2026-12-06 05:10 UTC.
Registry index: [[reports/registry]].
Related architecture: [[systems/harbor-relay-architecture]].

## Summary

During the dawn synoptic telemetry surge, standby channel switching pushed p99 frame handoff from a 48 ms steady baseline up to 412 ms. Initial triage observed cold-start frame queuing immediately following idle socket holdback across the breakwater uplink.

## Operational Telemetry

Continuous twenty-four-hour baseline sampling on breakwater-station-04 captured synchronized environmental, electrical, and checksum diagnostics across six peripheral sensor channels. Automated collection polls ran on scheduled intervals with zero operator overrides, verifying steady power bus regulation, dry enclosure desiccant seals, clean optical link margins, nominal barometric tracking, and redundant thermistor parity throughout the full diurnal tide cycle. Primary clock discipline remained locked to station reference pulses while auxiliary battery strings maintained balanced float currents under coastal humidity. Routine structural checks verified stainless junction mounts, bulkhead cable glands, solar charge regulators, bilge level float contacts, and surge suppression bars across all equipment bays. Every tabular block below summarizes raw periodic snapshots archived prior to final anomaly inspection, ensuring routine operational baselines stay separated from downstream fault diagnostics and verification records. Auxiliary telemetry channels maintained clean framing integrity across coastal gusts, shifting swells, and overnight cooling phases without triggering hardware watchdog resets or redundant power failover paths. Periodic checksum comparisons between primary and secondary bus controllers confirmed nominal serial pacing, consistent supply ripple bounds, and zero unrecovered frame drops during scheduled housekeeping intervals across the full observation span. Archived baseline profiles serve as seasonal calibration references for future station servicing passes, preventive maintenance schedules, sensor drift verification benchmarks, and coastal telemetry reliability reviews across the harbor network.

### Interval 01 (00:00 to 02:59 UTC)
Pass 1 polled six peripheral bus endpoints on breakwater-station-04 across three consecutive hourly windows. Routine environmental sampling remained inside seasonal operating envelopes for voltage regulation, hull temperature, cabinet humidity, barometric baseline, and cyclic checksum counters. No operator interventions occurred during this observation period, secondary battery rails held steady float regulation under scheduled polling cadence, and primary clock discipline tracked reference pulses cleanly across every bay. Peripheral sensor modules reported consistent zero offsets, clean analog conversion margins, dry desiccant indicators, and nominal surge impedance across all polled lines.
|Slot|Node|BusV|TempC|Hum|hPa|Wind|CRC|
|---|---|---|---|---|---|---|---|
|00:00|bravo-ch-02|24.45|13.0|66|1016.5|6.5|4801|
|00:30|charlie-ch-04|24.20|11.7|77|1013.0|6.8|4856|
|01:00|delta-ch-06|24.65|15.2|64|1015.3|6.1|4957|
|02:30|echo-ch-02|24.10|13.9|75|1008.1|6.6|4954|
Interval 01 summary: bus supply averaged 24.45 V with 23 mV ripple, peak wind reached 10.6 kt, barometer held 1012.1 hPa, cabinet averaged 15.8 C, and peripheral controllers verified 29633 checksums without watchdog resets. Desiccant beads stayed dry, auxiliary optical links maintained nominal receive power, solar shunt monitors stayed balanced across both battery strings, and redundant thermistor pairs agreed inside 0.15 C across every polled endpoint before the next synoptic window. Bulkhead moisture checks, surge arrestor continuity sweeps, serial framing counters, and local reference oscillators reported zero faults throughout the full three-hour baseline observation cycle, confirming stable physical plant conditions ahead of scheduled downstream verification. Automated housekeeping routines archived raw interval snapshots to redundant solid-state storage with clean parity verification and zero controller retry spikes across all six marine telemetry channels.

### Interval 02 (03:00 to 05:59 UTC)
Pass 2 polled six peripheral bus endpoints on breakwater-station-04 across three consecutive hourly windows. Routine environmental sampling remained inside seasonal operating envelopes for voltage regulation, hull temperature, cabinet humidity, barometric baseline, and cyclic checksum counters. No operator interventions occurred during this observation period, secondary battery rails held steady float regulation under scheduled polling cadence, and primary clock discipline tracked reference pulses cleanly across every bay. Peripheral sensor modules reported consistent zero offsets, clean analog conversion margins, dry desiccant indicators, and nominal surge impedance across all polled lines.
|Slot|Node|BusV|TempC|Hum|hPa|Wind|CRC|
|---|---|---|---|---|---|---|---|
|03:00|charlie-ch-03|24.55|12.6|70|1008.0|5.3|4909|
|03:30|delta-ch-05|24.20|14.5|73|1014.8|6.0|4910|
|04:00|echo-ch-01|24.45|14.8|68|1012.0|7.9|4897|
|05:30|foxtrot-ch-03|24.40|11.9|71|1009.4|11.0|4958|
Interval 02 summary: bus supply averaged 24.30 V with 20 mV ripple, peak wind reached 13.5 kt, barometer held 1011.6 hPa, cabinet averaged 17.3 C, and peripheral controllers verified 29334 checksums without watchdog resets. Desiccant beads stayed dry, auxiliary optical links maintained nominal receive power, solar shunt monitors stayed balanced across both battery strings, and redundant thermistor pairs agreed inside 0.15 C across every polled endpoint before the next synoptic window. Bulkhead moisture checks, surge arrestor continuity sweeps, serial framing counters, and local reference oscillators reported zero faults throughout the full three-hour baseline observation cycle, confirming stable physical plant conditions ahead of scheduled downstream verification. Automated housekeeping routines archived raw interval snapshots to redundant solid-state storage with clean parity verification and zero controller retry spikes across all six marine telemetry channels.

### Interval 03 (06:00 to 08:59 UTC)
Pass 3 polled six peripheral bus endpoints on breakwater-station-04 across three consecutive hourly windows. Routine environmental sampling remained inside seasonal operating envelopes for voltage regulation, hull temperature, cabinet humidity, barometric baseline, and cyclic checksum counters. No operator interventions occurred during this observation period, secondary battery rails held steady float regulation under scheduled polling cadence, and primary clock discipline tracked reference pulses cleanly across every bay. Peripheral sensor modules reported consistent zero offsets, clean analog conversion margins, dry desiccant indicators, and nominal surge impedance across all polled lines.
|Slot|Node|BusV|TempC|Hum|hPa|Wind|CRC|
|---|---|---|---|---|---|---|---|
|06:00|delta-ch-04|24.55|15.4|66|1013.9|4.5|4947|
|06:30|echo-ch-06|24.30|14.1|77|1011.5|13.4|4842|
|07:00|foxtrot-ch-02|24.45|12.8|64|1015.9|10.7|4801|
|08:30|alpha-ch-04|24.30|11.5|67|1013.2|9.2|4858|
Interval 03 summary: bus supply averaged 24.45 V with 17 mV ripple, peak wind reached 10.4 kt, barometer held 1012.7 hPa, cabinet averaged 16.8 C, and peripheral controllers verified 28983 checksums without watchdog resets. Desiccant beads stayed dry, auxiliary optical links maintained nominal receive power, solar shunt monitors stayed balanced across both battery strings, and redundant thermistor pairs agreed inside 0.15 C across every polled endpoint before the next synoptic window. Bulkhead moisture checks, surge arrestor continuity sweeps, serial framing counters, and local reference oscillators reported zero faults throughout the full three-hour baseline observation cycle, confirming stable physical plant conditions ahead of scheduled downstream verification. Automated housekeeping routines archived raw interval snapshots to redundant solid-state storage with clean parity verification and zero controller retry spikes across all six marine telemetry channels.

### Interval 04 (09:00 to 11:59 UTC)
Pass 4 polled six peripheral bus endpoints on breakwater-station-04 across three consecutive hourly windows. Routine environmental sampling remained inside seasonal operating envelopes for voltage regulation, hull temperature, cabinet humidity, barometric baseline, and cyclic checksum counters. No operator interventions occurred during this observation period, secondary battery rails held steady float regulation under scheduled polling cadence, and primary clock discipline tracked reference pulses cleanly across every bay. Peripheral sensor modules reported consistent zero offsets, clean analog conversion margins, dry desiccant indicators, and nominal surge impedance across all polled lines.
|Slot|Node|BusV|TempC|Hum|hPa|Wind|CRC|
|---|---|---|---|---|---|---|---|
|09:00|echo-ch-05|24.55|15.0|62|1009.4|12.9|4857|
|09:30|foxtrot-ch-01|24.60|13.7|73|1017.4|4.8|4868|
|10:00|alpha-ch-03|24.55|12.4|84|1015.8|10.7|4867|
|11:30|bravo-ch-05|24.60|15.9|63|1013.7|7.8|4910|
Interval 04 summary: bus supply averaged 24.40 V with 14 mV ripple, peak wind reached 10.9 kt, barometer held 1011.4 hPa, cabinet averaged 16.0 C, and peripheral controllers verified 29480 checksums without watchdog resets. Desiccant beads stayed dry, auxiliary optical links maintained nominal receive power, solar shunt monitors stayed balanced across both battery strings, and redundant thermistor pairs agreed inside 0.15 C across every polled endpoint before the next synoptic window. Bulkhead moisture checks, surge arrestor continuity sweeps, serial framing counters, and local reference oscillators reported zero faults throughout the full three-hour baseline observation cycle, confirming stable physical plant conditions ahead of scheduled downstream verification. Automated housekeeping routines archived raw interval snapshots to redundant solid-state storage with clean parity verification and zero controller retry spikes across all six marine telemetry channels.

### Interval 05 (12:00 to 14:59 UTC)
Pass 5 polled six peripheral bus endpoints on breakwater-station-04 across three consecutive hourly windows. Routine environmental sampling remained inside seasonal operating envelopes for voltage regulation, hull temperature, cabinet humidity, barometric baseline, and cyclic checksum counters. No operator interventions occurred during this observation period, secondary battery rails held steady float regulation under scheduled polling cadence, and primary clock discipline tracked reference pulses cleanly across every bay. Peripheral sensor modules reported consistent zero offsets, clean analog conversion margins, dry desiccant indicators, and nominal surge impedance across all polled lines.
|Slot|Node|BusV|TempC|Hum|hPa|Wind|CRC|
|---|---|---|---|---|---|---|---|
|12:00|foxtrot-ch-06|24.35|11.4|66|1009.8|8.9|4933|
|12:30|alpha-ch-02|24.60|11.7|69|1010.9|5.6|4982|
|13:00|bravo-ch-04|24.55|12.0|72|1011.1|10.3|4925|
|14:30|charlie-ch-06|24.10|12.3|67|1011.8|14.2|4944|
Interval 05 summary: bus supply averaged 24.25 V with 23 mV ripple, peak wind reached 11.0 kt, barometer held 1011.7 hPa, cabinet averaged 15.6 C, and peripheral controllers verified 29389 checksums without watchdog resets. Desiccant beads stayed dry, auxiliary optical links maintained nominal receive power, solar shunt monitors stayed balanced across both battery strings, and redundant thermistor pairs agreed inside 0.15 C across every polled endpoint before the next synoptic window. Bulkhead moisture checks, surge arrestor continuity sweeps, serial framing counters, and local reference oscillators reported zero faults throughout the full three-hour baseline observation cycle, confirming stable physical plant conditions ahead of scheduled downstream verification. Automated housekeeping routines archived raw interval snapshots to redundant solid-state storage with clean parity verification and zero controller retry spikes across all six marine telemetry channels.

### Interval 06 (15:00 to 17:59 UTC)
Pass 6 polled six peripheral bus endpoints on breakwater-station-04 across three consecutive hourly windows. Routine environmental sampling remained inside seasonal operating envelopes for voltage regulation, hull temperature, cabinet humidity, barometric baseline, and cyclic checksum counters. No operator interventions occurred during this observation period, secondary battery rails held steady float regulation under scheduled polling cadence, and primary clock discipline tracked reference pulses cleanly across every bay. Peripheral sensor modules reported consistent zero offsets, clean analog conversion margins, dry desiccant indicators, and nominal surge impedance across all polled lines.
|Slot|Node|BusV|TempC|Hum|hPa|Wind|CRC|
|---|---|---|---|---|---|---|---|
|15:00|alpha-ch-01|24.35|12.6|62|1017.0|12.5|4963|
|15:30|bravo-ch-03|24.40|11.3|65|1016.0|14.6|4824|
|16:00|charlie-ch-05|24.35|11.6|76|1009.1|6.3|4821|
|17:30|delta-ch-01|24.40|15.1|63|1014.8|6.4|4862|
Interval 06 summary: bus supply averaged 24.40 V with 20 mV ripple, peak wind reached 10.5 kt, barometer held 1011.2 hPa, cabinet averaged 16.5 C, and peripheral controllers verified 29430 checksums without watchdog resets. Desiccant beads stayed dry, auxiliary optical links maintained nominal receive power, solar shunt monitors stayed balanced across both battery strings, and redundant thermistor pairs agreed inside 0.15 C across every polled endpoint before the next synoptic window. Bulkhead moisture checks, surge arrestor continuity sweeps, serial framing counters, and local reference oscillators reported zero faults throughout the full three-hour baseline observation cycle, confirming stable physical plant conditions ahead of scheduled downstream verification. Automated housekeeping routines archived raw interval snapshots to redundant solid-state storage with clean parity verification and zero controller retry spikes across all six marine telemetry channels.

### Interval 07 (18:00 to 20:59 UTC)
Pass 7 polled six peripheral bus endpoints on breakwater-station-04 across three consecutive hourly windows. Routine environmental sampling remained inside seasonal operating envelopes for voltage regulation, hull temperature, cabinet humidity, barometric baseline, and cyclic checksum counters. No operator interventions occurred during this observation period, secondary battery rails held steady float regulation under scheduled polling cadence, and primary clock discipline tracked reference pulses cleanly across every bay. Peripheral sensor modules reported consistent zero offsets, clean analog conversion margins, dry desiccant indicators, and nominal surge impedance across all polled lines.
|Slot|Node|BusV|TempC|Hum|hPa|Wind|CRC|
|---|---|---|---|---|---|---|---|
|18:00|bravo-ch-02|24.05|15.4|66|1014.7|11.3|4945|
|18:30|charlie-ch-04|24.00|14.1|61|1015.8|14.0|4932|
|19:00|delta-ch-06|24.25|11.2|64|1012.0|11.5|4877|
|20:30|echo-ch-02|24.40|11.5|75|1013.0|7.2|4884|
Interval 07 summary: bus supply averaged 24.45 V with 25 mV ripple, peak wind reached 12.8 kt, barometer held 1010.7 hPa, cabinet averaged 15.1 C, and peripheral controllers verified 29623 checksums without watchdog resets. Desiccant beads stayed dry, auxiliary optical links maintained nominal receive power, solar shunt monitors stayed balanced across both battery strings, and redundant thermistor pairs agreed inside 0.15 C across every polled endpoint before the next synoptic window. Bulkhead moisture checks, surge arrestor continuity sweeps, serial framing counters, and local reference oscillators reported zero faults throughout the full three-hour baseline observation cycle, confirming stable physical plant conditions ahead of scheduled downstream verification. Automated housekeeping routines archived raw interval snapshots to redundant solid-state storage with clean parity verification and zero controller retry spikes across all six marine telemetry channels.

### Interval 08 (21:00 to 23:59 UTC)
Pass 8 polled six peripheral bus endpoints on breakwater-station-04 across three consecutive hourly windows. Routine environmental sampling remained inside seasonal operating envelopes for voltage regulation, hull temperature, cabinet humidity, barometric baseline, and cyclic checksum counters. No operator interventions occurred during this observation period, secondary battery rails held steady float regulation under scheduled polling cadence, and primary clock discipline tracked reference pulses cleanly across every bay. Peripheral sensor modules reported consistent zero offsets, clean analog conversion margins, dry desiccant indicators, and nominal surge impedance across all polled lines.
|Slot|Node|BusV|TempC|Hum|hPa|Wind|CRC|
|---|---|---|---|---|---|---|---|
|21:00|charlie-ch-03|24.45|15.0|70|1015.6|6.1|4859|
|21:30|delta-ch-05|24.30|12.1|73|1011.6|5.4|4888|
|22:00|echo-ch-01|24.45|12.4|76|1013.9|14.9|4835|
|23:30|foxtrot-ch-03|24.30|12.7|71|1013.9|5.8|4966|
Interval 08 summary: bus supply averaged 24.30 V with 18 mV ripple, peak wind reached 12.7 kt, barometer held 1009.4 hPa, cabinet averaged 15.7 C, and peripheral controllers verified 29576 checksums without watchdog resets. Desiccant beads stayed dry, auxiliary optical links maintained nominal receive power, solar shunt monitors stayed balanced across both battery strings, and redundant thermistor pairs agreed inside 0.15 C across every polled endpoint before the next synoptic window. Bulkhead moisture checks, surge arrestor continuity sweeps, serial framing counters, and local reference oscillators reported zero faults throughout the full three-hour baseline observation cycle, confirming stable physical plant conditions ahead of scheduled downstream verification. Automated housekeeping routines archived raw interval snapshots to redundant solid-state storage with clean parity verification and zero controller retry spikes across all six marine telemetry channels.

## Root Cause

Firmware build K7.4-osprey suppressed background heartbeat probes across the warm transport pool during quiet traffic intervals. Once inbound flow stayed quiet past 105 seconds, the daemon evicted all 18 pre-authenticated transport channels, forcing full cryptographic session renegotiation when the dawn surge arrived.

## Appendix: Instrument Readout

> Daemon build K7.4-osprey evicted all 18 pre-authenticated transport channels after 105 seconds quiet; burst renegotiation stalled batch #7734 before downstream dispatch.

## Follow-Up Action

Restore 30-second heartbeat probes in the next maintenance release and extend pool retention to 300 seconds prior to winter storm operations.
