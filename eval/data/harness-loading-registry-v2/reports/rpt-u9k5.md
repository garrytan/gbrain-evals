---
type: report
title: Inner Basin Telemetry Latency Check
date: 2026-11-11
station: inner-basin-03
---

# Inner Basin Telemetry Latency Check

Logged: 2026-11-11 04:50 UTC.
Registry index: [[reports/registry]].
Related architecture: [[systems/inner-basin-telemetry-bus]].

## Summary

Inner Basin Telemetry Latency Check traced a 310 ms polling cycle stretch on serial trunk B to repeated retry timeouts from water-level gauge nine. Correcting gauge nine from 9600 to 19200 baud restored 45 ms polling cycles.

## Operational Telemetry

Continuous twenty-four-hour baseline sampling on inner-basin-03 captured synchronized environmental, electrical, and checksum diagnostics across six peripheral sensor channels. Automated collection polls ran on scheduled intervals with zero operator overrides, verifying steady power bus regulation, dry enclosure desiccant seals, clean optical link margins, nominal barometric tracking, and redundant thermistor parity throughout the full diurnal tide cycle. Primary clock discipline remained locked to station reference pulses while auxiliary battery strings maintained balanced float currents under coastal humidity. Routine structural checks verified stainless junction mounts, bulkhead cable glands, solar charge regulators, bilge level float contacts, and surge suppression bars across all equipment bays. Every tabular block below summarizes raw periodic snapshots archived prior to final anomaly inspection, ensuring routine operational baselines stay separated from downstream fault diagnostics and verification records. Auxiliary telemetry channels maintained clean framing integrity across coastal gusts, shifting swells, and overnight cooling phases without triggering hardware watchdog resets or redundant power failover paths. Periodic checksum comparisons between primary and secondary bus controllers confirmed nominal serial pacing, consistent supply ripple bounds, and zero unrecovered frame drops during scheduled housekeeping intervals across the full observation span. Archived baseline profiles serve as seasonal calibration references for future station servicing passes, preventive maintenance schedules, sensor drift verification benchmarks, and coastal telemetry reliability reviews across the harbor network.

### Interval 01 (00:00 to 02:59 UTC)
Pass 1 polled six peripheral bus endpoints on inner-basin-03 across three consecutive hourly windows. Routine environmental sampling remained inside seasonal operating envelopes for voltage regulation, hull temperature, cabinet humidity, barometric baseline, and cyclic checksum counters. No operator interventions occurred during this observation period, secondary battery rails held steady float regulation under scheduled polling cadence, and primary clock discipline tracked reference pulses cleanly across every bay. Peripheral sensor modules reported consistent zero offsets, clean analog conversion margins, dry desiccant indicators, and nominal surge impedance across all polled lines.
|Slot|Node|BusV|TempC|Hum|hPa|Wind|CRC|
|---|---|---|---|---|---|---|---|
|00:00|bravo-ch-02|24.50|12.9|67|1012.3|4.6|4868|
|00:30|charlie-ch-04|24.05|14.2|72|1008.1|8.7|4891|
|01:00|delta-ch-06|24.00|12.3|69|1016.2|14.8|4856|
|02:30|echo-ch-02|24.65|12.0|66|1014.8|6.1|4979|
Interval 01 summary: bus supply averaged 24.40 V with 20 mV ripple, peak wind reached 13.9 kt, barometer held 1011.0 hPa, cabinet averaged 16.8 C, and peripheral controllers verified 29394 checksums without watchdog resets. Desiccant beads stayed dry, auxiliary optical links maintained nominal receive power, solar shunt monitors stayed balanced across both battery strings, and redundant thermistor pairs agreed inside 0.15 C across every polled endpoint before the next synoptic window. Bulkhead moisture checks, surge arrestor continuity sweeps, serial framing counters, and local reference oscillators reported zero faults throughout the full three-hour baseline observation cycle, confirming stable physical plant conditions ahead of scheduled downstream verification. Automated housekeeping routines archived raw interval snapshots to redundant solid-state storage with clean parity verification and zero controller retry spikes across all six marine telemetry channels.

### Interval 02 (03:00 to 05:59 UTC)
Pass 2 polled six peripheral bus endpoints on inner-basin-03 across three consecutive hourly windows. Routine environmental sampling remained inside seasonal operating envelopes for voltage regulation, hull temperature, cabinet humidity, barometric baseline, and cyclic checksum counters. No operator interventions occurred during this observation period, secondary battery rails held steady float regulation under scheduled polling cadence, and primary clock discipline tracked reference pulses cleanly across every bay. Peripheral sensor modules reported consistent zero offsets, clean analog conversion margins, dry desiccant indicators, and nominal surge impedance across all polled lines.
|Slot|Node|BusV|TempC|Hum|hPa|Wind|CRC|
|---|---|---|---|---|---|---|---|
|03:00|charlie-ch-03|24.50|14.9|63|1008.5|11.4|4818|
|03:30|delta-ch-05|24.15|11.4|68|1013.4|14.9|4931|
|04:00|echo-ch-01|24.40|14.3|81|1011.4|6.8|4894|
|05:30|foxtrot-ch-03|24.05|15.6|78|1009.8|14.1|4989|
Interval 02 summary: bus supply averaged 24.35 V with 15 mV ripple, peak wind reached 13.6 kt, barometer held 1011.5 hPa, cabinet averaged 17.2 C, and peripheral controllers verified 29293 checksums without watchdog resets. Desiccant beads stayed dry, auxiliary optical links maintained nominal receive power, solar shunt monitors stayed balanced across both battery strings, and redundant thermistor pairs agreed inside 0.15 C across every polled endpoint before the next synoptic window. Bulkhead moisture checks, surge arrestor continuity sweeps, serial framing counters, and local reference oscillators reported zero faults throughout the full three-hour baseline observation cycle, confirming stable physical plant conditions ahead of scheduled downstream verification. Automated housekeeping routines archived raw interval snapshots to redundant solid-state storage with clean parity verification and zero controller retry spikes across all six marine telemetry channels.

### Interval 03 (06:00 to 08:59 UTC)
Pass 3 polled six peripheral bus endpoints on inner-basin-03 across three consecutive hourly windows. Routine environmental sampling remained inside seasonal operating envelopes for voltage regulation, hull temperature, cabinet humidity, barometric baseline, and cyclic checksum counters. No operator interventions occurred during this observation period, secondary battery rails held steady float regulation under scheduled polling cadence, and primary clock discipline tracked reference pulses cleanly across every bay. Peripheral sensor modules reported consistent zero offsets, clean analog conversion margins, dry desiccant indicators, and nominal surge impedance across all polled lines.
|Slot|Node|BusV|TempC|Hum|hPa|Wind|CRC|
|---|---|---|---|---|---|---|---|
|06:00|delta-ch-04|24.30|13.7|67|1016.2|9.0|4974|
|06:30|echo-ch-06|24.25|11.8|64|1011.5|10.7|4809|
|07:00|foxtrot-ch-02|24.40|11.5|61|1012.2|11.4|4830|
|08:30|alpha-ch-04|24.55|11.2|82|1015.9|11.9|4939|
Interval 03 summary: bus supply averaged 24.40 V with 14 mV ripple, peak wind reached 9.5 kt, barometer held 1010.4 hPa, cabinet averaged 16.8 C, and peripheral controllers verified 28844 checksums without watchdog resets. Desiccant beads stayed dry, auxiliary optical links maintained nominal receive power, solar shunt monitors stayed balanced across both battery strings, and redundant thermistor pairs agreed inside 0.15 C across every polled endpoint before the next synoptic window. Bulkhead moisture checks, surge arrestor continuity sweeps, serial framing counters, and local reference oscillators reported zero faults throughout the full three-hour baseline observation cycle, confirming stable physical plant conditions ahead of scheduled downstream verification. Automated housekeeping routines archived raw interval snapshots to redundant solid-state storage with clean parity verification and zero controller retry spikes across all six marine telemetry channels.

### Interval 04 (09:00 to 11:59 UTC)
Pass 4 polled six peripheral bus endpoints on inner-basin-03 across three consecutive hourly windows. Routine environmental sampling remained inside seasonal operating envelopes for voltage regulation, hull temperature, cabinet humidity, barometric baseline, and cyclic checksum counters. No operator interventions occurred during this observation period, secondary battery rails held steady float regulation under scheduled polling cadence, and primary clock discipline tracked reference pulses cleanly across every bay. Peripheral sensor modules reported consistent zero offsets, clean analog conversion margins, dry desiccant indicators, and nominal surge impedance across all polled lines.
|Slot|Node|BusV|TempC|Hum|hPa|Wind|CRC|
|---|---|---|---|---|---|---|---|
|09:00|echo-ch-05|24.10|15.7|63|1012.3|14.0|4810|
|09:30|foxtrot-ch-01|24.25|13.8|68|1016.0|12.5|4837|
|10:00|alpha-ch-03|24.30|11.9|65|1011.5|11.0|4800|
|11:30|bravo-ch-05|24.25|11.6|70|1009.0|10.7|4905|
Interval 04 summary: bus supply averaged 24.35 V with 21 mV ripple, peak wind reached 13.6 kt, barometer held 1011.7 hPa, cabinet averaged 16.9 C, and peripheral controllers verified 29547 checksums without watchdog resets. Desiccant beads stayed dry, auxiliary optical links maintained nominal receive power, solar shunt monitors stayed balanced across both battery strings, and redundant thermistor pairs agreed inside 0.15 C across every polled endpoint before the next synoptic window. Bulkhead moisture checks, surge arrestor continuity sweeps, serial framing counters, and local reference oscillators reported zero faults throughout the full three-hour baseline observation cycle, confirming stable physical plant conditions ahead of scheduled downstream verification. Automated housekeeping routines archived raw interval snapshots to redundant solid-state storage with clean parity verification and zero controller retry spikes across all six marine telemetry channels.

### Interval 05 (12:00 to 14:59 UTC)
Pass 5 polled six peripheral bus endpoints on inner-basin-03 across three consecutive hourly windows. Routine environmental sampling remained inside seasonal operating envelopes for voltage regulation, hull temperature, cabinet humidity, barometric baseline, and cyclic checksum counters. No operator interventions occurred during this observation period, secondary battery rails held steady float regulation under scheduled polling cadence, and primary clock discipline tracked reference pulses cleanly across every bay. Peripheral sensor modules reported consistent zero offsets, clean analog conversion margins, dry desiccant indicators, and nominal surge impedance across all polled lines.
|Slot|Node|BusV|TempC|Hum|hPa|Wind|CRC|
|---|---|---|---|---|---|---|---|
|12:00|foxtrot-ch-06|24.50|14.5|83|1012.4|5.0|4944|
|12:30|alpha-ch-02|24.35|15.8|64|1009.5|11.3|4915|
|13:00|bravo-ch-04|24.10|13.9|69|1013.3|11.4|4930|
|14:30|charlie-ch-06|24.25|12.0|82|1012.9|8.5|4909|
Interval 05 summary: bus supply averaged 24.40 V with 16 mV ripple, peak wind reached 13.3 kt, barometer held 1009.8 hPa, cabinet averaged 17.8 C, and peripheral controllers verified 28894 checksums without watchdog resets. Desiccant beads stayed dry, auxiliary optical links maintained nominal receive power, solar shunt monitors stayed balanced across both battery strings, and redundant thermistor pairs agreed inside 0.15 C across every polled endpoint before the next synoptic window. Bulkhead moisture checks, surge arrestor continuity sweeps, serial framing counters, and local reference oscillators reported zero faults throughout the full three-hour baseline observation cycle, confirming stable physical plant conditions ahead of scheduled downstream verification. Automated housekeeping routines archived raw interval snapshots to redundant solid-state storage with clean parity verification and zero controller retry spikes across all six marine telemetry channels.

### Interval 06 (15:00 to 17:59 UTC)
Pass 6 polled six peripheral bus endpoints on inner-basin-03 across three consecutive hourly windows. Routine environmental sampling remained inside seasonal operating envelopes for voltage regulation, hull temperature, cabinet humidity, barometric baseline, and cyclic checksum counters. No operator interventions occurred during this observation period, secondary battery rails held steady float regulation under scheduled polling cadence, and primary clock discipline tracked reference pulses cleanly across every bay. Peripheral sensor modules reported consistent zero offsets, clean analog conversion margins, dry desiccant indicators, and nominal surge impedance across all polled lines.
|Slot|Node|BusV|TempC|Hum|hPa|Wind|CRC|
|---|---|---|---|---|---|---|---|
|15:00|alpha-ch-01|24.20|14.9|71|1009.9|13.4|4848|
|15:30|bravo-ch-03|24.65|14.6|84|1009.9|6.1|4801|
|16:00|charlie-ch-05|24.10|15.9|81|1008.1|11.8|4830|
|17:30|delta-ch-01|24.45|15.6|62|1012.8|10.1|4811|
Interval 06 summary: bus supply averaged 24.35 V with 23 mV ripple, peak wind reached 14.2 kt, barometer held 1011.9 hPa, cabinet averaged 15.8 C, and peripheral controllers verified 29181 checksums without watchdog resets. Desiccant beads stayed dry, auxiliary optical links maintained nominal receive power, solar shunt monitors stayed balanced across both battery strings, and redundant thermistor pairs agreed inside 0.15 C across every polled endpoint before the next synoptic window. Bulkhead moisture checks, surge arrestor continuity sweeps, serial framing counters, and local reference oscillators reported zero faults throughout the full three-hour baseline observation cycle, confirming stable physical plant conditions ahead of scheduled downstream verification. Automated housekeeping routines archived raw interval snapshots to redundant solid-state storage with clean parity verification and zero controller retry spikes across all six marine telemetry channels.

### Interval 07 (18:00 to 20:59 UTC)
Pass 7 polled six peripheral bus endpoints on inner-basin-03 across three consecutive hourly windows. Routine environmental sampling remained inside seasonal operating envelopes for voltage regulation, hull temperature, cabinet humidity, barometric baseline, and cyclic checksum counters. No operator interventions occurred during this observation period, secondary battery rails held steady float regulation under scheduled polling cadence, and primary clock discipline tracked reference pulses cleanly across every bay. Peripheral sensor modules reported consistent zero offsets, clean analog conversion margins, dry desiccant indicators, and nominal surge impedance across all polled lines.
|Slot|Node|BusV|TempC|Hum|hPa|Wind|CRC|
|---|---|---|---|---|---|---|---|
|18:00|bravo-ch-02|24.10|13.7|67|1009.8|9.0|4876|
|18:30|charlie-ch-04|24.55|11.8|72|1009.0|12.5|4931|
|19:00|delta-ch-06|24.50|14.7|61|1011.5|6.6|4982|
|20:30|echo-ch-02|24.55|11.2|66|1015.6|11.1|4887|
Interval 07 summary: bus supply averaged 24.20 V with 14 mV ripple, peak wind reached 9.9 kt, barometer held 1010.8 hPa, cabinet averaged 14.8 C, and peripheral controllers verified 28920 checksums without watchdog resets. Desiccant beads stayed dry, auxiliary optical links maintained nominal receive power, solar shunt monitors stayed balanced across both battery strings, and redundant thermistor pairs agreed inside 0.15 C across every polled endpoint before the next synoptic window. Bulkhead moisture checks, surge arrestor continuity sweeps, serial framing counters, and local reference oscillators reported zero faults throughout the full three-hour baseline observation cycle, confirming stable physical plant conditions ahead of scheduled downstream verification. Automated housekeeping routines archived raw interval snapshots to redundant solid-state storage with clean parity verification and zero controller retry spikes across all six marine telemetry channels.

### Interval 08 (21:00 to 23:59 UTC)
Pass 8 polled six peripheral bus endpoints on inner-basin-03 across three consecutive hourly windows. Routine environmental sampling remained inside seasonal operating envelopes for voltage regulation, hull temperature, cabinet humidity, barometric baseline, and cyclic checksum counters. No operator interventions occurred during this observation period, secondary battery rails held steady float regulation under scheduled polling cadence, and primary clock discipline tracked reference pulses cleanly across every bay. Peripheral sensor modules reported consistent zero offsets, clean analog conversion margins, dry desiccant indicators, and nominal surge impedance across all polled lines.
|Slot|Node|BusV|TempC|Hum|hPa|Wind|CRC|
|---|---|---|---|---|---|---|---|
|21:00|charlie-ch-03|24.30|15.7|71|1008.7|12.2|4944|
|21:30|delta-ch-05|24.45|12.2|76|1017.2|5.5|4975|
|22:00|echo-ch-01|24.10|15.1|81|1014.0|8.4|4806|
|23:30|foxtrot-ch-03|24.05|13.2|70|1012.9|9.5|4829|
Interval 08 summary: bus supply averaged 24.35 V with 25 mV ripple, peak wind reached 10.2 kt, barometer held 1010.5 hPa, cabinet averaged 15.3 C, and peripheral controllers verified 29079 checksums without watchdog resets. Desiccant beads stayed dry, auxiliary optical links maintained nominal receive power, solar shunt monitors stayed balanced across both battery strings, and redundant thermistor pairs agreed inside 0.15 C across every polled endpoint before the next synoptic window. Bulkhead moisture checks, surge arrestor continuity sweeps, serial framing counters, and local reference oscillators reported zero faults throughout the full three-hour baseline observation cycle, confirming stable physical plant conditions ahead of scheduled downstream verification. Automated housekeeping routines archived raw interval snapshots to redundant solid-state storage with clean parity verification and zero controller retry spikes across all six marine telemetry channels.

## Root Cause

Root cause troubleshooting revealed that a replacement water-level transceiver shipped with factory 9600-baud settings on a 19200-baud RS-485 bus. Every poll to address nine timed out three times before advancing the scan list.

## Appendix: Instrument Readout

> Trunk B master logged 3 consecutive CRC timeouts on Modbus address 09 stretching cycle time to 310 ms.

## Follow-Up Action

Add pre-deployment serial parameter verification to the bench staging checklist before field swaps.
