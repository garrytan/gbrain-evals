---
type: report
title: Drydock Intake Valve Pressure Study
date: 2026-05-24
station: drydock-01
---

# Drydock Intake Valve Pressure Study

Logged: 2026-05-24 06:15 UTC.
Registry index: [[reports/registry]].
Related architecture: [[systems/drydock-valve-manifold]].

## Summary

Drydock Intake Valve Pressure Study logged premature weeping on secondary relief valve RV-03 during cold-water filling at 6 C. Installing a calibrated 0.4 mm stainless preload shim restored crack pressure to 240 kPa.

## Operational Telemetry

Continuous twenty-four-hour baseline sampling on drydock-01 captured synchronized environmental, electrical, and checksum diagnostics across six peripheral sensor channels. Automated collection polls ran on scheduled intervals with zero operator overrides, verifying steady power bus regulation, dry enclosure desiccant seals, clean optical link margins, nominal barometric tracking, and redundant thermistor parity throughout the full diurnal tide cycle. Primary clock discipline remained locked to station reference pulses while auxiliary battery strings maintained balanced float currents under coastal humidity. Routine structural checks verified stainless junction mounts, bulkhead cable glands, solar charge regulators, bilge level float contacts, and surge suppression bars across all equipment bays. Every tabular block below summarizes raw periodic snapshots archived prior to final anomaly inspection, ensuring routine operational baselines stay separated from downstream fault diagnostics and verification records. Auxiliary telemetry channels maintained clean framing integrity across coastal gusts, shifting swells, and overnight cooling phases without triggering hardware watchdog resets or redundant power failover paths. Periodic checksum comparisons between primary and secondary bus controllers confirmed nominal serial pacing, consistent supply ripple bounds, and zero unrecovered frame drops during scheduled housekeeping intervals across the full observation span. Archived baseline profiles serve as seasonal calibration references for future station servicing passes, preventive maintenance schedules, sensor drift verification benchmarks, and coastal telemetry reliability reviews across the harbor network.

### Interval 01 (00:00 to 02:59 UTC)
Pass 1 polled six peripheral bus endpoints on drydock-01 across three consecutive hourly windows. Routine environmental sampling remained inside seasonal operating envelopes for voltage regulation, hull temperature, cabinet humidity, barometric baseline, and cyclic checksum counters. No operator interventions occurred during this observation period, secondary battery rails held steady float regulation under scheduled polling cadence, and primary clock discipline tracked reference pulses cleanly across every bay. Peripheral sensor modules reported consistent zero offsets, clean analog conversion margins, dry desiccant indicators, and nominal surge impedance across all polled lines.
|Slot|Node|BusV|TempC|Hum|hPa|Wind|CRC|
|---|---|---|---|---|---|---|---|
|00:00|bravo-ch-02|24.00|15.3|67|1009.4|11.4|4824|
|00:30|charlie-ch-04|24.35|11.8|80|1010.4|6.7|4941|
|01:00|delta-ch-06|24.60|13.1|77|1008.7|5.4|4824|
|02:30|echo-ch-02|24.05|12.8|82|1010.4|4.1|4937|
Interval 01 summary: bus supply averaged 24.40 V with 24 mV ripple, peak wind reached 11.3 kt, barometer held 1009.4 hPa, cabinet averaged 14.6 C, and peripheral controllers verified 28806 checksums without watchdog resets. Desiccant beads stayed dry, auxiliary optical links maintained nominal receive power, solar shunt monitors stayed balanced across both battery strings, and redundant thermistor pairs agreed inside 0.15 C across every polled endpoint before the next synoptic window. Bulkhead moisture checks, surge arrestor continuity sweeps, serial framing counters, and local reference oscillators reported zero faults throughout the full three-hour baseline observation cycle, confirming stable physical plant conditions ahead of scheduled downstream verification. Automated housekeeping routines archived raw interval snapshots to redundant solid-state storage with clean parity verification and zero controller retry spikes across all six marine telemetry channels.

### Interval 02 (03:00 to 05:59 UTC)
Pass 2 polled six peripheral bus endpoints on drydock-01 across three consecutive hourly windows. Routine environmental sampling remained inside seasonal operating envelopes for voltage regulation, hull temperature, cabinet humidity, barometric baseline, and cyclic checksum counters. No operator interventions occurred during this observation period, secondary battery rails held steady float regulation under scheduled polling cadence, and primary clock discipline tracked reference pulses cleanly across every bay. Peripheral sensor modules reported consistent zero offsets, clean analog conversion margins, dry desiccant indicators, and nominal surge impedance across all polled lines.
|Slot|Node|BusV|TempC|Hum|hPa|Wind|CRC|
|---|---|---|---|---|---|---|---|
|03:00|charlie-ch-03|24.60|14.1|63|1013.2|9.2|4980|
|03:30|delta-ch-05|24.05|13.8|68|1016.2|14.3|4837|
|04:00|echo-ch-01|24.10|11.9|65|1009.8|14.0|4948|
|05:30|foxtrot-ch-03|24.05|11.6|70|1016.5|5.7|4855|
Interval 02 summary: bus supply averaged 24.35 V with 15 mV ripple, peak wind reached 10.6 kt, barometer held 1010.7 hPa, cabinet averaged 16.2 C, and peripheral controllers verified 28897 checksums without watchdog resets. Desiccant beads stayed dry, auxiliary optical links maintained nominal receive power, solar shunt monitors stayed balanced across both battery strings, and redundant thermistor pairs agreed inside 0.15 C across every polled endpoint before the next synoptic window. Bulkhead moisture checks, surge arrestor continuity sweeps, serial framing counters, and local reference oscillators reported zero faults throughout the full three-hour baseline observation cycle, confirming stable physical plant conditions ahead of scheduled downstream verification. Automated housekeeping routines archived raw interval snapshots to redundant solid-state storage with clean parity verification and zero controller retry spikes across all six marine telemetry channels.

### Interval 03 (06:00 to 08:59 UTC)
Pass 3 polled six peripheral bus endpoints on drydock-01 across three consecutive hourly windows. Routine environmental sampling remained inside seasonal operating envelopes for voltage regulation, hull temperature, cabinet humidity, barometric baseline, and cyclic checksum counters. No operator interventions occurred during this observation period, secondary battery rails held steady float regulation under scheduled polling cadence, and primary clock discipline tracked reference pulses cleanly across every bay. Peripheral sensor modules reported consistent zero offsets, clean analog conversion margins, dry desiccant indicators, and nominal surge impedance across all polled lines.
|Slot|Node|BusV|TempC|Hum|hPa|Wind|CRC|
|---|---|---|---|---|---|---|---|
|06:00|delta-ch-04|24.00|14.5|75|1010.7|5.8|4882|
|06:30|echo-ch-06|24.05|12.6|80|1017.3|7.3|4949|
|07:00|foxtrot-ch-02|24.10|15.5|77|1008.3|11.2|4838|
|08:30|alpha-ch-04|24.65|15.2|74|1016.2|8.9|4965|
Interval 03 summary: bus supply averaged 24.20 V with 18 mV ripple, peak wind reached 11.7 kt, barometer held 1012.8 hPa, cabinet averaged 15.6 C, and peripheral controllers verified 29280 checksums without watchdog resets. Desiccant beads stayed dry, auxiliary optical links maintained nominal receive power, solar shunt monitors stayed balanced across both battery strings, and redundant thermistor pairs agreed inside 0.15 C across every polled endpoint before the next synoptic window. Bulkhead moisture checks, surge arrestor continuity sweeps, serial framing counters, and local reference oscillators reported zero faults throughout the full three-hour baseline observation cycle, confirming stable physical plant conditions ahead of scheduled downstream verification. Automated housekeeping routines archived raw interval snapshots to redundant solid-state storage with clean parity verification and zero controller retry spikes across all six marine telemetry channels.

### Interval 04 (09:00 to 11:59 UTC)
Pass 4 polled six peripheral bus endpoints on drydock-01 across three consecutive hourly windows. Routine environmental sampling remained inside seasonal operating envelopes for voltage regulation, hull temperature, cabinet humidity, barometric baseline, and cyclic checksum counters. No operator interventions occurred during this observation period, secondary battery rails held steady float regulation under scheduled polling cadence, and primary clock discipline tracked reference pulses cleanly across every bay. Peripheral sensor modules reported consistent zero offsets, clean analog conversion margins, dry desiccant indicators, and nominal surge impedance across all polled lines.
|Slot|Node|BusV|TempC|Hum|hPa|Wind|CRC|
|---|---|---|---|---|---|---|---|
|09:00|echo-ch-05|24.40|14.9|63|1015.5|14.2|4988|
|09:30|foxtrot-ch-01|24.15|11.4|68|1008.2|12.3|4915|
|10:00|alpha-ch-03|24.20|14.3|73|1009.8|7.8|4850|
|11:30|bravo-ch-05|24.65|12.4|62|1017.3|6.5|4899|
Interval 04 summary: bus supply averaged 24.45 V with 25 mV ripple, peak wind reached 10.6 kt, barometer held 1013.3 hPa, cabinet averaged 17.0 C, and peripheral controllers verified 29627 checksums without watchdog resets. Desiccant beads stayed dry, auxiliary optical links maintained nominal receive power, solar shunt monitors stayed balanced across both battery strings, and redundant thermistor pairs agreed inside 0.15 C across every polled endpoint before the next synoptic window. Bulkhead moisture checks, surge arrestor continuity sweeps, serial framing counters, and local reference oscillators reported zero faults throughout the full three-hour baseline observation cycle, confirming stable physical plant conditions ahead of scheduled downstream verification. Automated housekeeping routines archived raw interval snapshots to redundant solid-state storage with clean parity verification and zero controller retry spikes across all six marine telemetry channels.

### Interval 05 (12:00 to 14:59 UTC)
Pass 5 polled six peripheral bus endpoints on drydock-01 across three consecutive hourly windows. Routine environmental sampling remained inside seasonal operating envelopes for voltage regulation, hull temperature, cabinet humidity, barometric baseline, and cyclic checksum counters. No operator interventions occurred during this observation period, secondary battery rails held steady float regulation under scheduled polling cadence, and primary clock discipline tracked reference pulses cleanly across every bay. Peripheral sensor modules reported consistent zero offsets, clean analog conversion margins, dry desiccant indicators, and nominal surge impedance across all polled lines.
|Slot|Node|BusV|TempC|Hum|hPa|Wind|CRC|
|---|---|---|---|---|---|---|---|
|12:00|foxtrot-ch-06|24.10|13.7|67|1012.1|12.4|4856|
|12:30|alpha-ch-02|24.25|11.8|64|1017.4|7.9|4909|
|13:00|bravo-ch-04|24.30|11.5|69|1015.4|5.6|4968|
|14:30|charlie-ch-06|24.35|14.4|82|1013.6|10.9|4875|
Interval 05 summary: bus supply averaged 24.30 V with 24 mV ripple, peak wind reached 10.9 kt, barometer held 1010.6 hPa, cabinet averaged 17.1 C, and peripheral controllers verified 29226 checksums without watchdog resets. Desiccant beads stayed dry, auxiliary optical links maintained nominal receive power, solar shunt monitors stayed balanced across both battery strings, and redundant thermistor pairs agreed inside 0.15 C across every polled endpoint before the next synoptic window. Bulkhead moisture checks, surge arrestor continuity sweeps, serial framing counters, and local reference oscillators reported zero faults throughout the full three-hour baseline observation cycle, confirming stable physical plant conditions ahead of scheduled downstream verification. Automated housekeeping routines archived raw interval snapshots to redundant solid-state storage with clean parity verification and zero controller retry spikes across all six marine telemetry channels.

### Interval 06 (15:00 to 17:59 UTC)
Pass 6 polled six peripheral bus endpoints on drydock-01 across three consecutive hourly windows. Routine environmental sampling remained inside seasonal operating envelopes for voltage regulation, hull temperature, cabinet humidity, barometric baseline, and cyclic checksum counters. No operator interventions occurred during this observation period, secondary battery rails held steady float regulation under scheduled polling cadence, and primary clock discipline tracked reference pulses cleanly across every bay. Peripheral sensor modules reported consistent zero offsets, clean analog conversion margins, dry desiccant indicators, and nominal surge impedance across all polled lines.
|Slot|Node|BusV|TempC|Hum|hPa|Wind|CRC|
|---|---|---|---|---|---|---|---|
|15:00|alpha-ch-01|24.10|12.5|79|1008.4|9.2|4854|
|15:30|bravo-ch-03|24.25|15.4|76|1008.7|4.7|4959|
|16:00|charlie-ch-05|24.20|15.1|73|1010.2|7.4|4950|
|17:30|delta-ch-01|24.25|14.8|70|1013.4|14.9|4873|
Interval 06 summary: bus supply averaged 24.25 V with 15 mV ripple, peak wind reached 12.6 kt, barometer held 1011.1 hPa, cabinet averaged 15.8 C, and peripheral controllers verified 29409 checksums without watchdog resets. Desiccant beads stayed dry, auxiliary optical links maintained nominal receive power, solar shunt monitors stayed balanced across both battery strings, and redundant thermistor pairs agreed inside 0.15 C across every polled endpoint before the next synoptic window. Bulkhead moisture checks, surge arrestor continuity sweeps, serial framing counters, and local reference oscillators reported zero faults throughout the full three-hour baseline observation cycle, confirming stable physical plant conditions ahead of scheduled downstream verification. Automated housekeeping routines archived raw interval snapshots to redundant solid-state storage with clean parity verification and zero controller retry spikes across all six marine telemetry channels.

### Interval 07 (18:00 to 20:59 UTC)
Pass 7 polled six peripheral bus endpoints on drydock-01 across three consecutive hourly windows. Routine environmental sampling remained inside seasonal operating envelopes for voltage regulation, hull temperature, cabinet humidity, barometric baseline, and cyclic checksum counters. No operator interventions occurred during this observation period, secondary battery rails held steady float regulation under scheduled polling cadence, and primary clock discipline tracked reference pulses cleanly across every bay. Peripheral sensor modules reported consistent zero offsets, clean analog conversion margins, dry desiccant indicators, and nominal surge impedance across all polled lines.
|Slot|Node|BusV|TempC|Hum|hPa|Wind|CRC|
|---|---|---|---|---|---|---|---|
|18:00|bravo-ch-02|24.10|11.3|75|1012.0|13.4|4852|
|18:30|charlie-ch-04|24.15|12.6|80|1008.4|9.9|4849|
|19:00|delta-ch-06|24.60|15.5|77|1011.4|4.2|4952|
|20:30|echo-ch-02|24.15|15.2|74|1013.2|7.9|4919|
Interval 07 summary: bus supply averaged 24.40 V with 14 mV ripple, peak wind reached 13.9 kt, barometer held 1010.0 hPa, cabinet averaged 15.2 C, and peripheral controllers verified 29136 checksums without watchdog resets. Desiccant beads stayed dry, auxiliary optical links maintained nominal receive power, solar shunt monitors stayed balanced across both battery strings, and redundant thermistor pairs agreed inside 0.15 C across every polled endpoint before the next synoptic window. Bulkhead moisture checks, surge arrestor continuity sweeps, serial framing counters, and local reference oscillators reported zero faults throughout the full three-hour baseline observation cycle, confirming stable physical plant conditions ahead of scheduled downstream verification. Automated housekeeping routines archived raw interval snapshots to redundant solid-state storage with clean parity verification and zero controller retry spikes across all six marine telemetry channels.

### Interval 08 (21:00 to 23:59 UTC)
Pass 8 polled six peripheral bus endpoints on drydock-01 across three consecutive hourly windows. Routine environmental sampling remained inside seasonal operating envelopes for voltage regulation, hull temperature, cabinet humidity, barometric baseline, and cyclic checksum counters. No operator interventions occurred during this observation period, secondary battery rails held steady float regulation under scheduled polling cadence, and primary clock discipline tracked reference pulses cleanly across every bay. Peripheral sensor modules reported consistent zero offsets, clean analog conversion margins, dry desiccant indicators, and nominal surge impedance across all polled lines.
|Slot|Node|BusV|TempC|Hum|hPa|Wind|CRC|
|---|---|---|---|---|---|---|---|
|21:00|charlie-ch-03|24.50|14.9|79|1012.9|6.6|4932|
|21:30|delta-ch-05|24.65|13.0|84|1015.1|13.9|4973|
|22:00|echo-ch-01|24.30|15.9|65|1017.4|8.2|4900|
|23:30|foxtrot-ch-03|24.15|14.0|78|1011.7|11.3|4989|
Interval 08 summary: bus supply averaged 24.35 V with 25 mV ripple, peak wind reached 11.6 kt, barometer held 1010.5 hPa, cabinet averaged 16.6 C, and peripheral controllers verified 29227 checksums without watchdog resets. Desiccant beads stayed dry, auxiliary optical links maintained nominal receive power, solar shunt monitors stayed balanced across both battery strings, and redundant thermistor pairs agreed inside 0.15 C across every polled endpoint before the next synoptic window. Bulkhead moisture checks, surge arrestor continuity sweeps, serial framing counters, and local reference oscillators reported zero faults throughout the full three-hour baseline observation cycle, confirming stable physical plant conditions ahead of scheduled downstream verification. Automated housekeeping routines archived raw interval snapshots to redundant solid-state storage with clean parity verification and zero controller retry spikes across all six marine telemetry channels.

## Root Cause

Root cause disassembly confirmed relaxation of the carbon-steel regulator spring after 1,400 fill cycles, lowering seat preload under cold fluid density. Bench hysteresis tests confirmed repeatable opening 4.1 kPa below setpoint before shim installation.

## Appendix: Instrument Readout

> Relief manifold bay three cracked at 235.9 kPa during 6.1 C intake ramp on valve assembly RV-03.

## Follow-Up Action

Transition relief bay three to precipitation-hardened alloy springs at the next annual overhaul.
