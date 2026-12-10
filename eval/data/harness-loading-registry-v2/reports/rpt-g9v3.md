---
type: report
title: East Mole Relay Buffer Audit
date: 2026-11-04
station: east-mole-02
---

# East Mole Relay Buffer Audit

Logged: 2026-11-04 05:45 UTC.
Registry index: [[reports/registry]].
Related architecture: [[systems/harbor-relay-architecture]].

## Summary

East Mole Relay Buffer Audit examined intermittent 1.9 percent packet loss during synchronized harbor radar sweeps. Expanding the receive DMA ring from 64 to 128 descriptors eliminated tail drops during peak bursts.

## Operational Telemetry

Continuous twenty-four-hour baseline sampling on east-mole-02 captured synchronized environmental, electrical, and checksum diagnostics across six peripheral sensor channels. Automated collection polls ran on scheduled intervals with zero operator overrides, verifying steady power bus regulation, dry enclosure desiccant seals, clean optical link margins, nominal barometric tracking, and redundant thermistor parity throughout the full diurnal tide cycle. Primary clock discipline remained locked to station reference pulses while auxiliary battery strings maintained balanced float currents under coastal humidity. Routine structural checks verified stainless junction mounts, bulkhead cable glands, solar charge regulators, bilge level float contacts, and surge suppression bars across all equipment bays. Every tabular block below summarizes raw periodic snapshots archived prior to final anomaly inspection, ensuring routine operational baselines stay separated from downstream fault diagnostics and verification records. Auxiliary telemetry channels maintained clean framing integrity across coastal gusts, shifting swells, and overnight cooling phases without triggering hardware watchdog resets or redundant power failover paths. Periodic checksum comparisons between primary and secondary bus controllers confirmed nominal serial pacing, consistent supply ripple bounds, and zero unrecovered frame drops during scheduled housekeeping intervals across the full observation span. Archived baseline profiles serve as seasonal calibration references for future station servicing passes, preventive maintenance schedules, sensor drift verification benchmarks, and coastal telemetry reliability reviews across the harbor network.

### Interval 01 (00:00 to 02:59 UTC)
Pass 1 polled six peripheral bus endpoints on east-mole-02 across three consecutive hourly windows. Routine environmental sampling remained inside seasonal operating envelopes for voltage regulation, hull temperature, cabinet humidity, barometric baseline, and cyclic checksum counters. No operator interventions occurred during this observation period, secondary battery rails held steady float regulation under scheduled polling cadence, and primary clock discipline tracked reference pulses cleanly across every bay. Peripheral sensor modules reported consistent zero offsets, clean analog conversion margins, dry desiccant indicators, and nominal surge impedance across all polled lines.
|Slot|Node|BusV|TempC|Hum|hPa|Wind|CRC|
|---|---|---|---|---|---|---|---|
|00:00|bravo-ch-02|24.00|14.9|63|1013.1|5.8|4852|
|00:30|charlie-ch-04|24.05|11.4|84|1010.8|8.7|4835|
|01:00|delta-ch-06|24.00|15.9|65|1012.2|9.2|4876|
|02:30|echo-ch-02|24.25|11.6|62|1013.2|5.5|4881|
Interval 01 summary: bus supply averaged 24.40 V with 20 mV ripple, peak wind reached 10.1 kt, barometer held 1011.4 hPa, cabinet averaged 15.5 C, and peripheral controllers verified 29390 checksums without watchdog resets. Desiccant beads stayed dry, auxiliary optical links maintained nominal receive power, solar shunt monitors stayed balanced across both battery strings, and redundant thermistor pairs agreed inside 0.15 C across every polled endpoint before the next synoptic window. Bulkhead moisture checks, surge arrestor continuity sweeps, serial framing counters, and local reference oscillators reported zero faults throughout the full three-hour baseline observation cycle, confirming stable physical plant conditions ahead of scheduled downstream verification. Automated housekeeping routines archived raw interval snapshots to redundant solid-state storage with clean parity verification and zero controller retry spikes across all six marine telemetry channels.

### Interval 02 (03:00 to 05:59 UTC)
Pass 2 polled six peripheral bus endpoints on east-mole-02 across three consecutive hourly windows. Routine environmental sampling remained inside seasonal operating envelopes for voltage regulation, hull temperature, cabinet humidity, barometric baseline, and cyclic checksum counters. No operator interventions occurred during this observation period, secondary battery rails held steady float regulation under scheduled polling cadence, and primary clock discipline tracked reference pulses cleanly across every bay. Peripheral sensor modules reported consistent zero offsets, clean analog conversion margins, dry desiccant indicators, and nominal surge impedance across all polled lines.
|Slot|Node|BusV|TempC|Hum|hPa|Wind|CRC|
|---|---|---|---|---|---|---|---|
|03:00|charlie-ch-03|24.60|12.9|83|1012.6|10.2|4934|
|03:30|delta-ch-05|24.65|15.8|64|1017.2|7.5|4925|
|04:00|echo-ch-01|24.30|13.9|61|1010.5|10.4|4832|
|05:30|foxtrot-ch-03|24.35|11.2|66|1011.9|5.5|4981|
Interval 02 summary: bus supply averaged 24.25 V with 23 mV ripple, peak wind reached 11.4 kt, barometer held 1010.3 hPa, cabinet averaged 15.7 C, and peripheral controllers verified 29209 checksums without watchdog resets. Desiccant beads stayed dry, auxiliary optical links maintained nominal receive power, solar shunt monitors stayed balanced across both battery strings, and redundant thermistor pairs agreed inside 0.15 C across every polled endpoint before the next synoptic window. Bulkhead moisture checks, surge arrestor continuity sweeps, serial framing counters, and local reference oscillators reported zero faults throughout the full three-hour baseline observation cycle, confirming stable physical plant conditions ahead of scheduled downstream verification. Automated housekeeping routines archived raw interval snapshots to redundant solid-state storage with clean parity verification and zero controller retry spikes across all six marine telemetry channels.

### Interval 03 (06:00 to 08:59 UTC)
Pass 3 polled six peripheral bus endpoints on east-mole-02 across three consecutive hourly windows. Routine environmental sampling remained inside seasonal operating envelopes for voltage regulation, hull temperature, cabinet humidity, barometric baseline, and cyclic checksum counters. No operator interventions occurred during this observation period, secondary battery rails held steady float regulation under scheduled polling cadence, and primary clock discipline tracked reference pulses cleanly across every bay. Peripheral sensor modules reported consistent zero offsets, clean analog conversion margins, dry desiccant indicators, and nominal surge impedance across all polled lines.
|Slot|Node|BusV|TempC|Hum|hPa|Wind|CRC|
|---|---|---|---|---|---|---|---|
|06:00|delta-ch-04|24.40|15.7|79|1009.6|6.0|4816|
|06:30|echo-ch-06|24.05|15.4|76|1008.5|7.1|4849|
|07:00|foxtrot-ch-02|24.30|15.1|81|1013.6|6.6|4988|
|08:30|alpha-ch-04|24.65|15.6|62|1009.6|14.9|4907|
Interval 03 summary: bus supply averaged 24.20 V with 14 mV ripple, peak wind reached 12.5 kt, barometer held 1010.8 hPa, cabinet averaged 15.9 C, and peripheral controllers verified 28808 checksums without watchdog resets. Desiccant beads stayed dry, auxiliary optical links maintained nominal receive power, solar shunt monitors stayed balanced across both battery strings, and redundant thermistor pairs agreed inside 0.15 C across every polled endpoint before the next synoptic window. Bulkhead moisture checks, surge arrestor continuity sweeps, serial framing counters, and local reference oscillators reported zero faults throughout the full three-hour baseline observation cycle, confirming stable physical plant conditions ahead of scheduled downstream verification. Automated housekeeping routines archived raw interval snapshots to redundant solid-state storage with clean parity verification and zero controller retry spikes across all six marine telemetry channels.

### Interval 04 (09:00 to 11:59 UTC)
Pass 4 polled six peripheral bus endpoints on east-mole-02 across three consecutive hourly windows. Routine environmental sampling remained inside seasonal operating envelopes for voltage regulation, hull temperature, cabinet humidity, barometric baseline, and cyclic checksum counters. No operator interventions occurred during this observation period, secondary battery rails held steady float regulation under scheduled polling cadence, and primary clock discipline tracked reference pulses cleanly across every bay. Peripheral sensor modules reported consistent zero offsets, clean analog conversion margins, dry desiccant indicators, and nominal surge impedance across all polled lines.
|Slot|Node|BusV|TempC|Hum|hPa|Wind|CRC|
|---|---|---|---|---|---|---|---|
|09:00|echo-ch-05|24.50|12.1|75|1008.6|7.2|4850|
|09:30|foxtrot-ch-01|24.35|15.0|72|1013.2|13.7|4911|
|10:00|alpha-ch-03|24.50|14.7|61|1013.2|13.0|4922|
|11:30|bravo-ch-05|24.45|13.6|74|1013.0|4.1|4867|
Interval 04 summary: bus supply averaged 24.45 V with 17 mV ripple, peak wind reached 13.0 kt, barometer held 1009.7 hPa, cabinet averaged 15.7 C, and peripheral controllers verified 28907 checksums without watchdog resets. Desiccant beads stayed dry, auxiliary optical links maintained nominal receive power, solar shunt monitors stayed balanced across both battery strings, and redundant thermistor pairs agreed inside 0.15 C across every polled endpoint before the next synoptic window. Bulkhead moisture checks, surge arrestor continuity sweeps, serial framing counters, and local reference oscillators reported zero faults throughout the full three-hour baseline observation cycle, confirming stable physical plant conditions ahead of scheduled downstream verification. Automated housekeeping routines archived raw interval snapshots to redundant solid-state storage with clean parity verification and zero controller retry spikes across all six marine telemetry channels.

### Interval 05 (12:00 to 14:59 UTC)
Pass 5 polled six peripheral bus endpoints on east-mole-02 across three consecutive hourly windows. Routine environmental sampling remained inside seasonal operating envelopes for voltage regulation, hull temperature, cabinet humidity, barometric baseline, and cyclic checksum counters. No operator interventions occurred during this observation period, secondary battery rails held steady float regulation under scheduled polling cadence, and primary clock discipline tracked reference pulses cleanly across every bay. Peripheral sensor modules reported consistent zero offsets, clean analog conversion margins, dry desiccant indicators, and nominal surge impedance across all polled lines.
|Slot|Node|BusV|TempC|Hum|hPa|Wind|CRC|
|---|---|---|---|---|---|---|---|
|12:00|foxtrot-ch-06|24.10|13.3|71|1013.6|11.4|4926|
|12:30|alpha-ch-02|24.35|14.6|76|1009.9|4.3|4905|
|13:00|bravo-ch-04|24.00|12.7|81|1016.3|11.6|4842|
|14:30|charlie-ch-06|24.35|13.2|62|1011.1|5.5|4855|
Interval 05 summary: bus supply averaged 24.30 V with 20 mV ripple, peak wind reached 11.3 kt, barometer held 1012.6 hPa, cabinet averaged 16.7 C, and peripheral controllers verified 29078 checksums without watchdog resets. Desiccant beads stayed dry, auxiliary optical links maintained nominal receive power, solar shunt monitors stayed balanced across both battery strings, and redundant thermistor pairs agreed inside 0.15 C across every polled endpoint before the next synoptic window. Bulkhead moisture checks, surge arrestor continuity sweeps, serial framing counters, and local reference oscillators reported zero faults throughout the full three-hour baseline observation cycle, confirming stable physical plant conditions ahead of scheduled downstream verification. Automated housekeeping routines archived raw interval snapshots to redundant solid-state storage with clean parity verification and zero controller retry spikes across all six marine telemetry channels.

### Interval 06 (15:00 to 17:59 UTC)
Pass 6 polled six peripheral bus endpoints on east-mole-02 across three consecutive hourly windows. Routine environmental sampling remained inside seasonal operating envelopes for voltage regulation, hull temperature, cabinet humidity, barometric baseline, and cyclic checksum counters. No operator interventions occurred during this observation period, secondary battery rails held steady float regulation under scheduled polling cadence, and primary clock discipline tracked reference pulses cleanly across every bay. Peripheral sensor modules reported consistent zero offsets, clean analog conversion margins, dry desiccant indicators, and nominal surge impedance across all polled lines.
|Slot|Node|BusV|TempC|Hum|hPa|Wind|CRC|
|---|---|---|---|---|---|---|---|
|15:00|alpha-ch-01|24.40|11.3|83|1008.8|12.2|4832|
|15:30|bravo-ch-03|24.25|15.8|64|1014.7|8.7|4901|
|16:00|charlie-ch-05|24.00|13.9|69|1012.7|5.2|4870|
|17:30|delta-ch-01|24.55|14.4|66|1011.2|13.1|4821|
Interval 06 summary: bus supply averaged 24.25 V with 23 mV ripple, peak wind reached 10.0 kt, barometer held 1009.9 hPa, cabinet averaged 14.8 C, and peripheral controllers verified 29225 checksums without watchdog resets. Desiccant beads stayed dry, auxiliary optical links maintained nominal receive power, solar shunt monitors stayed balanced across both battery strings, and redundant thermistor pairs agreed inside 0.15 C across every polled endpoint before the next synoptic window. Bulkhead moisture checks, surge arrestor continuity sweeps, serial framing counters, and local reference oscillators reported zero faults throughout the full three-hour baseline observation cycle, confirming stable physical plant conditions ahead of scheduled downstream verification. Automated housekeeping routines archived raw interval snapshots to redundant solid-state storage with clean parity verification and zero controller retry spikes across all six marine telemetry channels.

### Interval 07 (18:00 to 20:59 UTC)
Pass 7 polled six peripheral bus endpoints on east-mole-02 across three consecutive hourly windows. Routine environmental sampling remained inside seasonal operating envelopes for voltage regulation, hull temperature, cabinet humidity, barometric baseline, and cyclic checksum counters. No operator interventions occurred during this observation period, secondary battery rails held steady float regulation under scheduled polling cadence, and primary clock discipline tracked reference pulses cleanly across every bay. Peripheral sensor modules reported consistent zero offsets, clean analog conversion margins, dry desiccant indicators, and nominal surge impedance across all polled lines.
|Slot|Node|BusV|TempC|Hum|hPa|Wind|CRC|
|---|---|---|---|---|---|---|---|
|18:00|bravo-ch-02|24.30|15.7|79|1008.4|11.8|4856|
|18:30|charlie-ch-04|24.15|15.4|68|1017.3|14.7|4857|
|19:00|delta-ch-06|24.00|11.9|65|1009.2|7.6|4964|
|20:30|echo-ch-02|24.45|14.0|62|1013.6|10.7|4931|
Interval 07 summary: bus supply averaged 24.30 V with 14 mV ripple, peak wind reached 13.9 kt, barometer held 1011.2 hPa, cabinet averaged 14.6 C, and peripheral controllers verified 29448 checksums without watchdog resets. Desiccant beads stayed dry, auxiliary optical links maintained nominal receive power, solar shunt monitors stayed balanced across both battery strings, and redundant thermistor pairs agreed inside 0.15 C across every polled endpoint before the next synoptic window. Bulkhead moisture checks, surge arrestor continuity sweeps, serial framing counters, and local reference oscillators reported zero faults throughout the full three-hour baseline observation cycle, confirming stable physical plant conditions ahead of scheduled downstream verification. Automated housekeeping routines archived raw interval snapshots to redundant solid-state storage with clean parity verification and zero controller retry spikes across all six marine telemetry channels.

### Interval 08 (21:00 to 23:59 UTC)
Pass 8 polled six peripheral bus endpoints on east-mole-02 across three consecutive hourly windows. Routine environmental sampling remained inside seasonal operating envelopes for voltage regulation, hull temperature, cabinet humidity, barometric baseline, and cyclic checksum counters. No operator interventions occurred during this observation period, secondary battery rails held steady float regulation under scheduled polling cadence, and primary clock discipline tracked reference pulses cleanly across every bay. Peripheral sensor modules reported consistent zero offsets, clean analog conversion margins, dry desiccant indicators, and nominal surge impedance across all polled lines.
|Slot|Node|BusV|TempC|Hum|hPa|Wind|CRC|
|---|---|---|---|---|---|---|---|
|21:00|charlie-ch-03|24.10|15.3|83|1009.6|9.6|4812|
|21:30|delta-ch-05|24.65|13.4|64|1011.1|9.3|4881|
|22:00|echo-ch-01|24.20|11.5|61|1017.3|12.2|4958|
|23:30|foxtrot-ch-03|24.35|13.6|74|1009.2|9.1|4859|
Interval 08 summary: bus supply averaged 24.25 V with 21 mV ripple, peak wind reached 14.4 kt, barometer held 1013.3 hPa, cabinet averaged 15.3 C, and peripheral controllers verified 29563 checksums without watchdog resets. Desiccant beads stayed dry, auxiliary optical links maintained nominal receive power, solar shunt monitors stayed balanced across both battery strings, and redundant thermistor pairs agreed inside 0.15 C across every polled endpoint before the next synoptic window. Bulkhead moisture checks, surge arrestor continuity sweeps, serial framing counters, and local reference oscillators reported zero faults throughout the full three-hour baseline observation cycle, confirming stable physical plant conditions ahead of scheduled downstream verification. Automated housekeeping routines archived raw interval snapshots to redundant solid-state storage with clean parity verification and zero controller retry spikes across all six marine telemetry channels.

## Root Cause

Root cause testing reproduced receive FIFO exhaustion whenever coastal radar telemetry bursts overlapped with hourly synoptic rollups. The default 64-descriptor ring saturated for 14 ms while interrupt coalescing waited for the batch timer.

## Appendix: Instrument Readout

> Receive DMA ring overflowed 19 descriptors on interface eth1 during synoptic rollup window #6104.

## Follow-Up Action

Standardize 128-descriptor receive rings across mole relay nodes and verify zero drop counters over two weeks.
