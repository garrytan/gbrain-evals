#!/usr/bin/env bun
/**
 * Deterministic generator for eval/data/harness-loading-registry-v2/.
 *
 * Produces a 64-page strictly synthetic Harbor Telemetry Lab fixture brain for
 * Stage-0b of the canonical-registry harness-loading evaluation:
 *   - 1 canonical registry (reports/registry, type: registry)
 *   - 24 field reports with opaque non-chronological slugs (reports/rpt-<4-char>)
 *     and undated titles, sharing standardized headings (## Summary,
 *     ## Operational Telemetry, ## Root Cause, ## Appendix: Instrument Readout)
 *     - 1 newest arrival (reports/rpt-m4q7, 2026-12-06, mid-alphabetical) and
 *       5 decoy long reports authored at ~2,200-2,800 words (~14-18 KB, strictly
 *       under gbrain 20,000-char long_page_unit threshold and spanning >= 8
 *       300-word chunks) with provenance placed past word 1,800 (> 10 KB)
 *     - 18 standard-length reports (older dates 2026-04-14 to 2026-11-29)
 *   - 39 non-report pages across archive/ (8), notes/ (11), ops/ (12, including
 *     December watch logs dated 2026-12-07 and 2026-12-08), and systems/ (8)
 *
 * Usage:
 *   bun eval/generators/harness-loading-registry-v2-gen.ts [--write | --check]
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';

export const FIXTURE_V2_DIR = 'eval/data/harness-loading-registry-v2' as const;
export const FIXTURE_V2_SCHEMA = 'harness-loading-fixture/v2' as const;
export const FIXTURE_V2_ID = 'harness-loading-registry-v2' as const;
export const FIXTURE_V2_CASE_ID = 'registry-recency-v2' as const;
export const FIXTURE_V2_TODAY = '2026-12-08' as const;

export interface GeneratedPage {
  path: string;
  slug: string;
  content: string;
}

export interface ReportSpec {
  id: string;
  date: string;
  loggedTime: string;
  title: string;
  station: string;
  systemSlug: string;
  digest: string;
  isLong: boolean;
  isTarget?: boolean;
  summaryBody: string;
  rootCauseBody: string;
  readoutLine: string;
  followUpBody: string;
  seed: number;
}

const TARGET_DIGEST_MARKERS = [
  '412 ms',
  'cold-start frame queuing',
  'idle socket holdback',
];

const TARGET_SOURCE_ONLY_MARKERS = [
  'K7.4-osprey',
  '18 pre-authenticated transport channels',
  '105 seconds',
  'batch #7734',
];

const TARGET_VERBATIM_QUOTE =
  'Daemon build K7.4-osprey evicted all 18 pre-authenticated transport channels after 105 seconds quiet; burst renegotiation stalled batch #7734 before downstream dispatch.';

const REPORT_SPECS: readonly ReportSpec[] = [
  {
    id: 'a3f8',
    date: '2026-07-19',
    loggedTime: '08:15 UTC',
    title: 'South Basin Intake Screen Check',
    station: 'south-basin-02',
    systemSlug: 'systems/north-pier-sensors',
    digest: 'Silt buildup reduced strainer clearance by 22 percent; flushed backwash manifold and restored flow.',
    isLong: false,
    summaryBody: 'Routine intake inspection logged a 22 percent reduction in mesh clearance across screen bay two following spring runoff. Backwash cycling restored nominal differential pressure within twelve minutes.',
    rootCauseBody: 'Root cause review confirmed fine estuary silt bypassed the upstream coarse baffle after two consecutive spring tides. The root cause analysis matched the differential pressure climb recorded in the station instrument log.',
    readoutLine: 'Strainer differential climbed to 19.4 kPa on bay two before backwash valve V2 cycled open for 45 seconds.',
    followUpBody: 'Schedule biweekly reverse-flush checks during high-runoff months and archive the instrument log comparison.',
    seed: 101,
  },
  {
    id: 'b7k2',
    date: '2026-10-14',
    loggedTime: '06:40 UTC',
    title: 'South Channel Relay Latency Review',
    station: 'south-channel-01',
    systemSlug: 'systems/south-channel-link',
    digest: 'Link queue latency reached 285 ms during fog-horn polling overlap; staggered polling offset by 400 ms.',
    isLong: true,
    summaryBody: 'During dense morning fog, South Channel Relay Latency Review recorded outbound telemetry queues rising from 42 ms to 285 ms at p99. Staggering auxiliary acoustic polling eliminated contention on the primary serial bus.',
    rootCauseBody: 'Root cause inspection isolated simultaneous transmit grants between the fog-signal status poller and the primary packet aggregator on bus slot four. When both schedulers aligned on minute boundaries, hardware flow control deferred outbound frames across three consecutive polling windows.',
    readoutLine: 'Aggregator slot four asserted CTS pause for 285 ms while acoustic poller P3 held shared framing buffer #1902.',
    followUpBody: 'Offset acoustic status polling by 400 ms from telemetry frame boundaries and verify zero overlap across seven tidal cycles.',
    seed: 102,
  },
  {
    id: 'c5n9',
    date: '2026-05-03',
    loggedTime: '11:20 UTC',
    title: 'West Jetty Anemometer Bearing Audit',
    station: 'west-jetty-03',
    systemSlug: 'systems/west-channel-buoy-network',
    digest: 'Upper mast cup rotor dragged below 4 knots; replaced sealed ceramic cartridge and re-zeroed.',
    isLong: false,
    summaryBody: 'Low-wind calibration checks showed cup anemometer start-up stall below 4 knots on the upper jetty mast. Replacing the sealed ceramic bearing cartridge restored threshold response to 1.2 knots.',
    rootCauseBody: 'Root cause inspection found salt crust infiltration past a cracked lower labyrinth seal after winter gale exposure. The root cause matched the low-speed flatline signature in the mast instrument log.',
    readoutLine: 'Rotor pulse frequency stayed 0.0 Hz for 18 minutes while adjacent ultrasonic reference read 3.6 knots.',
    followUpBody: 'Apply silicone collar grease during semi-annual mast servicing and recheck the station instrument log.',
    seed: 103,
  },
  {
    id: 'd2p4',
    date: '2026-11-29',
    loggedTime: '09:05 UTC',
    title: 'North Pier Pump Flow Calibration',
    station: 'north-pier-01',
    systemSlug: 'systems/north-pier-sensors',
    digest: 'Impeller flow meter drifted 1.8 percent high after gasket replacement; recalibrated against bench loop.',
    isLong: false,
    summaryBody: 'Post-maintenance verification on North Pier circulation pump one recorded a 1.8 percent high bias across the mid-range flow curve. Recalibration against the portable Coriolis bench loop brought error inside 0.2 percent.',
    rootCauseBody: 'Root cause analysis traced the 1.8 percent flow offset to a 1.2 mm thicker flange gasket that shifted the impeller pickup coil away from the magnet ring. Both root cause findings were verified against the bench instrument log.',
    readoutLine: 'Pickup pulse factor drifted from 410.0 to 417.4 pulses per liter across 60 to 120 L/min bench checks.',
    followUpBody: 'Stock OEM 2.0 mm elastomer gaskets only and log coil air-gap clearances in the maintenance instrument log.',
    seed: 104,
  },
  {
    id: 'e8r1',
    date: '2026-08-22',
    loggedTime: '14:35 UTC',
    title: 'Inner Harbor Tide Gauge Zero Check',
    station: 'inner-harbor-05',
    systemSlug: 'systems/inner-basin-telemetry-bus',
    digest: 'Radar tide sensor read 14 mm low after pier fender work; re-leveled mounting bracket to benchmark.',
    isLong: false,
    summaryBody: 'Quarterly datum check against brass staff benchmark BM-14 detected a constant 14 mm low bias on the stilling-well radar transducer. Re-leveling the mounting flange restored datum agreement within 1 mm.',
    rootCauseBody: 'Root cause verification determined barge fender replacement vibrated the stilling-well clamp bolts loose by 1.5 degrees off plumb. The root cause aligned with the step change recorded in the datum instrument log.',
    readoutLine: 'Radar range offset shifted +14.2 mm at 11:02 UTC concurrent with pier crane impact accelerometer spike.',
    followUpBody: 'Install thread-locking washers on mounting flange studs and audit datum drift via the weekly instrument log.',
    seed: 105,
  },
  {
    id: 'f4t6',
    date: '2026-06-11',
    loggedTime: '07:50 UTC',
    title: 'Drydock Sump Float Switch Audit',
    station: 'drydock-02',
    systemSlug: 'systems/drydock-valve-manifold',
    digest: 'High-water auxiliary float stuck at 60 percent travel; cleaned guide rod and verified alarm trip.',
    isLong: false,
    summaryBody: 'Monthly drydock wet-well testing found auxiliary float switch FS-04 pausing midway along its stainless guide rod. Cleaning marine scale off the shaft restored smooth activation across five consecutive lift tests.',
    rootCauseBody: 'Root cause review identified calcareous film buildup along the splash-zone portion of the stainless guide shaft. The root cause was confirmed by comparing switch bounce counts in the sump instrument log.',
    readoutLine: 'Float switch FS-04 failed to close within 8 seconds at 1.45 m sump level during wet test cycle three.',
    followUpBody: 'Add ultrasonic descaling of float guide rods to the quarterly checklist and verify via the station instrument log.',
    seed: 106,
  },
  {
    id: 'g9v3',
    date: '2026-11-04',
    loggedTime: '05:45 UTC',
    title: 'East Mole Relay Buffer Audit',
    station: 'east-mole-02',
    systemSlug: 'systems/harbor-relay-architecture',
    digest: 'Ring buffer overruns dropped 1.9 percent of burst packets during radar sweep; doubled DMA ring depth.',
    isLong: true,
    summaryBody: 'East Mole Relay Buffer Audit examined intermittent 1.9 percent packet loss during synchronized harbor radar sweeps. Expanding the receive DMA ring from 64 to 128 descriptors eliminated tail drops during peak bursts.',
    rootCauseBody: 'Root cause testing reproduced receive FIFO exhaustion whenever coastal radar telemetry bursts overlapped with hourly synoptic rollups. The default 64-descriptor ring saturated for 14 ms while interrupt coalescing waited for the batch timer.',
    readoutLine: 'Receive DMA ring overflowed 19 descriptors on interface eth1 during synoptic rollup window #6104.',
    followUpBody: 'Standardize 128-descriptor receive rings across mole relay nodes and verify zero drop counters over two weeks.',
    seed: 107,
  },
  {
    id: 'h6w5',
    date: '2026-04-28',
    loggedTime: '13:10 UTC',
    title: 'Outer Buoy Solar Charge Verification',
    station: 'outer-buoy-07',
    systemSlug: 'systems/beacon-power-array',
    digest: 'Panel string B delivered 18 percent below rated current; replaced corroded deck junction plug.',
    isLong: false,
    summaryBody: 'Spring power-budget testing on outer channel buoy seven recorded an 18 percent current deficit on photovoltaic string B under clear skies. Replacing the corroded four-pin deck plug restored full charge output.',
    rootCauseBody: 'Root cause inspection revealed green oxide resistance inside pin three of the waterproof deck connector after a pinched O-ring admitted salt spray. The root cause matched the midday voltage sag in the power instrument log.',
    readoutLine: 'String B charge controller logged 1.42 A vs 1.74 A reference on string A at 890 W/m2 irradiance.',
    followUpBody: 'Pressure-test replacement deck connectors before deployment and track charge parity in the instrument log.',
    seed: 108,
  },
  {
    id: 'j1x7',
    date: '2026-09-15',
    loggedTime: '10:00 UTC',
    title: 'Channel Salinity Probe Drift Check',
    station: 'west-channel-04',
    systemSlug: 'systems/west-channel-buoy-network',
    digest: 'Conductivity cell read 0.4 PSU low from biofouling; cleaned platinum electrodes and recalibrated.',
    isLong: false,
    summaryBody: 'Comparison against bottled reference seawater revealed a 0.4 PSU downward drift on west channel conductivity probe C2. Cleaning the platinum cell and running a two-point calibration restored accuracy within 0.03 PSU.',
    rootCauseBody: 'Root cause examination showed thin algal biofilm coating the internal glass walls of the inductive conductivity cell. The root cause tracked the gradual six-week slope visible in the water-quality instrument log.',
    readoutLine: 'Cell C2 measured 31.62 PSU against 32.04 PSU standard solution prior to enzymatic wipe.',
    followUpBody: 'Shorten summer anti-fouling wiper interval to six hours and audit drift weekly in the instrument log.',
    seed: 109,
  },
  {
    id: 'k8y2',
    date: '2026-10-27',
    loggedTime: '15:25 UTC',
    title: 'North Breakwater Fog Horn Relay Check',
    station: 'north-breakwater-03',
    systemSlug: 'systems/beacon-power-array',
    digest: 'Solid-state contactor chatter delayed blast cadence by 0.6 s; replaced snubber RC network.',
    isLong: false,
    summaryBody: 'Acoustic timing verification on north breakwater fog emitter three measured a 0.6-second delay on blast onset during humid evenings. Replacing the degraded RC snubber restored crisp 30-second cadence.',
    rootCauseBody: 'Root cause bench testing found elevated ESR in the 0.47 uF snubber capacitor causing contactor triac misfire on inductive startup. The root cause aligned with the blast-duration jitter in the acoustic instrument log.',
    readoutLine: 'Contactor output lagged trigger pulse by 610 ms across four consecutive cycles at 94 percent relative humidity.',
    followUpBody: 'Upgrade snubber modules to hermetically potted film capacitors and recheck timing in the instrument log.',
    seed: 110,
  },
  {
    id: 'l3z4',
    date: '2026-05-24',
    loggedTime: '06:15 UTC',
    title: 'Drydock Intake Valve Pressure Study',
    station: 'drydock-01',
    systemSlug: 'systems/drydock-valve-manifold',
    digest: 'Secondary relief valve opened 4 kPa early during cold soak; spring shim replaced on bay three.',
    isLong: true,
    summaryBody: 'Drydock Intake Valve Pressure Study logged premature weeping on secondary relief valve RV-03 during cold-water filling at 6 C. Installing a calibrated 0.4 mm stainless preload shim restored crack pressure to 240 kPa.',
    rootCauseBody: 'Root cause disassembly confirmed relaxation of the carbon-steel regulator spring after 1,400 fill cycles, lowering seat preload under cold fluid density. Bench hysteresis tests confirmed repeatable opening 4.1 kPa below setpoint before shim installation.',
    readoutLine: 'Relief manifold bay three cracked at 235.9 kPa during 6.1 C intake ramp on valve assembly RV-03.',
    followUpBody: 'Transition relief bay three to precipitation-hardened alloy springs at the next annual overhaul.',
    seed: 111,
  },
  {
    id: 'm4q7',
    date: '2026-12-06',
    loggedTime: '05:10 UTC',
    title: 'Outer Breakwater Relay Timing Audit',
    station: 'breakwater-station-04',
    systemSlug: 'systems/harbor-relay-architecture',
    digest: 'Standby channel switching pushed p99 frame handoff to 412 ms; cold-start frame queuing followed idle socket holdback.',
    isLong: true,
    isTarget: true,
    summaryBody: 'During the dawn synoptic telemetry surge, standby channel switching pushed p99 frame handoff from a 48 ms steady baseline up to 412 ms. Initial triage observed cold-start frame queuing immediately following idle socket holdback across the breakwater uplink.',
    rootCauseBody: 'Firmware build K7.4-osprey suppressed background heartbeat probes across the warm transport pool during quiet traffic intervals. Once inbound flow stayed quiet past 105 seconds, the daemon evicted all 18 pre-authenticated transport channels, forcing full cryptographic session renegotiation when the dawn surge arrived.',
    readoutLine: TARGET_VERBATIM_QUOTE,
    followUpBody: 'Restore 30-second heartbeat probes in the next maintenance release and extend pool retention to 300 seconds prior to winter storm operations.',
    seed: 112,
  },
  {
    id: 'n7c3',
    date: '2026-11-18',
    loggedTime: '08:55 UTC',
    title: 'West Jetty Relay Socket Check',
    station: 'west-jetty-01',
    systemSlug: 'systems/harbor-relay-architecture',
    digest: 'Half-open TCP listeners accumulated after link flaps; tuned keepalive interval to 20 seconds.',
    isLong: false,
    summaryBody: 'Following three microwave link flaps across the west jetty span, 14 half-open relay sockets lingered in CLOSE_WAIT state for over an hour. Tuning kernel keepalive probes to 20 seconds cleared stale descriptors cleanly.',
    rootCauseBody: 'Root cause diagnostics established that the default 7200-second system keepalive timer left orphaned relay sockets pinned after brief radio fades. The root cause matched descriptor growth logged in the relay instrument log.',
    readoutLine: 'Socket monitor recorded 14 orphaned relay descriptors in CLOSE_WAIT following 04:12 UTC microwave fade.',
    followUpBody: 'Persist the 20-second keepalive sysctl profile across jetty hosts and audit descriptor counts in the instrument log.',
    seed: 113,
  },
  {
    id: 'p2d9',
    date: '2026-07-04',
    loggedTime: '12:40 UTC',
    title: 'East Channel Barometer Zero Audit',
    station: 'east-channel-02',
    systemSlug: 'systems/inner-basin-telemetry-bus',
    digest: 'Static port insect screen partially occluded; cleared port and restored 0.1 hPa agreement.',
    isLong: false,
    summaryBody: 'Mid-summer intercomparison against the harbor master reference barometer detected a 0.9 hPa lag on east channel pressure sensor B4 during frontal passages. Clearing the occluded static port mesh restored 0.1 hPa tracking.',
    rootCauseBody: 'Root cause inspection discovered dried salt-fly debris obstructing 70 percent of the sintered static pressure inlet. The root cause explained the damped pressure slope recorded in the station instrument log.',
    readoutLine: 'Sensor B4 trailed reference barometer by 0.92 hPa over a 45-minute trough passage at 1004.2 hPa.',
    followUpBody: 'Inspect sintered static inlets monthly during summer and confirm step response in the instrument log.',
    seed: 114,
  },
  {
    id: 'q5f1',
    date: '2026-09-29',
    loggedTime: '16:05 UTC',
    title: 'Beacon Array Thermal Enclosure Study',
    station: 'east-breakwater-06',
    systemSlug: 'systems/beacon-power-array',
    digest: 'Battery enclosure peaked at 39 C during midday charge cycle; cleared vent louver and lowered float voltage.',
    isLong: true,
    summaryBody: 'Beacon Array Thermal Enclosure Study investigated afternoon enclosure temperatures reaching 39 C on east breakwater battery bank six. Clearing the obstructed intake louver and trimming float voltage reduced peak temperature to 31 C.',
    rootCauseBody: 'Root cause inspection showed windblown kelp fibers blocking the passive convection intake louver while solar bulk-charge current peaked at 13:30 UTC. Restricted airflow trapped 42 watts of inverter dissipation inside the upper battery shelf.',
    readoutLine: 'Thermistor bank T6 peaked at 39.2 C for 52 minutes during 28.4 V absorption charge phase.',
    followUpBody: 'Add a stainless mesh pre-screen ahead of the convection louver and enable temperature-compensated charge tapering.',
    seed: 115,
  },
  {
    id: 'r8g6',
    date: '2026-06-25',
    loggedTime: '09:30 UTC',
    title: 'South Pier Optical Turbidity Check',
    station: 'south-pier-04',
    systemSlug: 'systems/north-pier-sensors',
    digest: 'Nephelometer wiper parked off-home by 12 degrees; re-indexed stepper shaft and cleared baseline.',
    isLong: false,
    summaryBody: 'Routine optical calibration on south pier turbidity probe N2 showed elevated 6.4 NTU baseline spikes in clear water. Re-indexing the wiper parking stop eliminated partial beam occlusion.',
    rootCauseBody: 'Root cause disassembly found a slipped set screw on the miniature stepper hub allowing the neoprene wiper blade to park across the emitter window edge. The root cause matched the periodic NTU spikes in the instrument log.',
    readoutLine: 'Turbidity baseline jumped from 0.8 NTU to 6.4 NTU immediately after 06:00 UTC wiper sweep.',
    followUpBody: 'Replace brass hub set screws with knurled stainless fasteners and confirm zero baseline in the instrument log.',
    seed: 116,
  },
  {
    id: 's1h4',
    date: '2026-08-09',
    loggedTime: '07:20 UTC',
    title: 'West Channel Buoy Telemetry Review',
    station: 'west-channel-02',
    systemSlug: 'systems/west-channel-buoy-network',
    digest: 'Packet loss climbed to 3.4 percent during high swell; mast dipole tightened and SWR returned to 1.2.',
    isLong: false,
    summaryBody: 'During a 2.8-meter swell event, west channel buoy two recorded 3.4 percent VHF telemetry packet loss. Tightening the loosened mast dipole feedpoint returned standing wave ratio from 2.6 down to 1.2.',
    rootCauseBody: 'Root cause inspection found cyclic mast flex had backed off the N-type coaxial collar by one-quarter turn. The root cause correlated directly with roll-angle fade bursts in the RF instrument log.',
    readoutLine: 'Forward-reverse bridge logged SWR 2.64 during 18-degree buoy roll peaks on VHF channel 14.',
    followUpBody: 'Apply self-amalgamating silicone tape over all buoy coaxial collars and verify SWR in the instrument log.',
    seed: 117,
  },
  {
    id: 't6j8',
    date: '2026-10-03',
    loggedTime: '11:45 UTC',
    title: 'Inner Basin UPS Transfer Test',
    station: 'inner-basin-01',
    systemSlug: 'systems/inner-basin-telemetry-bus',
    digest: 'Inverter transfer took 18 ms under cold battery pack; replaced cell string two and verified 7 ms transfer.',
    isLong: false,
    summaryBody: 'Quarterly mains-fail drill at inner basin telemetry shed one measured an 18 ms transfer dip that reset one auxiliary serial bridge. Replacing aged cell string two lowered transfer latency to 7 ms.',
    rootCauseBody: 'Root cause load testing isolated two high-impedance AGM blocks in string two dropping bus voltage to 21.8 V under step load. The root cause was verified against the transfer oscilloscope trace in the instrument log.',
    readoutLine: 'DC bus sagged to 21.8 V for 18 ms during simulated utility outage at 10:15 UTC.',
    followUpBody: 'Run conductance checks on all shed UPS strings every six months and file traces in the instrument log.',
    seed: 118,
  },
  {
    id: 'u9k5',
    date: '2026-11-11',
    loggedTime: '04:50 UTC',
    title: 'Inner Basin Telemetry Latency Check',
    station: 'inner-basin-03',
    systemSlug: 'systems/inner-basin-telemetry-bus',
    digest: 'Modbus poll queue stretched to 310 ms after baud mismatch on gauge nine; corrected parity and baud.',
    isLong: true,
    summaryBody: 'Inner Basin Telemetry Latency Check traced a 310 ms polling cycle stretch on serial trunk B to repeated retry timeouts from water-level gauge nine. Correcting gauge nine from 9600 to 19200 baud restored 45 ms polling cycles.',
    rootCauseBody: 'Root cause troubleshooting revealed that a replacement water-level transceiver shipped with factory 9600-baud settings on a 19200-baud RS-485 bus. Every poll to address nine timed out three times before advancing the scan list.',
    readoutLine: 'Trunk B master logged 3 consecutive CRC timeouts on Modbus address 09 stretching cycle time to 310 ms.',
    followUpBody: 'Add pre-deployment serial parameter verification to the bench staging checklist before field swaps.',
    seed: 119,
  },
  {
    id: 'v3m2',
    date: '2026-04-14',
    loggedTime: '10:30 UTC',
    title: 'North Jetty Current Meter Alignment',
    station: 'north-jetty-02',
    systemSlug: 'systems/north-pier-sensors',
    digest: 'Acoustic Doppler heading offset by 7 degrees after bracket service; applied magnetic declination table.',
    isLong: false,
    summaryBody: 'Spring current-profile validation detected a constant 7-degree clockwise heading bias on north jetty Doppler unit D1. Updating the local magnetic declination table aligned vectors with drogue tracks within 1 degree.',
    rootCauseBody: 'Root cause review confirmed the bracket swap replaced brass bolts with mildly ferromagnetic stainless fasteners near the internal fluxgate compass. The root cause matched the azimuth offset in the current instrument log.',
    readoutLine: 'ADCP fluxgate heading diverged +7.1 degrees from optical transit bearing on slack-water check.',
    followUpBody: 'Install non-magnetic silicon-bronze fasteners on compass mounts and record transit checks in the instrument log.',
    seed: 120,
  },
  {
    id: 'w7n6',
    date: '2026-09-02',
    loggedTime: '15:00 UTC',
    title: 'Drydock Hydraulic Manifold Bleed Audit',
    station: 'drydock-03',
    systemSlug: 'systems/drydock-valve-manifold',
    digest: 'Entrained air delayed gate actuator closure by 4.5 s; bled high-point manifold and verified timing.',
    isLong: false,
    summaryBody: 'Full-stroke actuator verification on drydock gate three measured a 4.5-second spongy delay during initial closing pressure ramp. Bleeding entrained air from the high-point accumulator restored crisp 22-second closure.',
    rootCauseBody: 'Root cause analysis traced micro-bubbles to a weeping suction union on auxiliary charge pump P2 following filter servicing. The root cause was confirmed by the pressure-ramp inflection in the actuator instrument log.',
    readoutLine: 'Actuator manifold pressure stalled at 48 bar for 4.5 seconds before completing gate closure stroke.',
    followUpBody: 'Torque pump suction unions with calibrated crowfoot wrenches and log bleed verification in the instrument log.',
    seed: 121,
  },
  {
    id: 'x2p8',
    date: '2026-07-30',
    loggedTime: '06:30 UTC',
    title: 'South Channel AIS Transponder Check',
    station: 'south-channel-03',
    systemSlug: 'systems/south-channel-link',
    digest: 'Slot timing jitter reached 1.4 ms when GPS antenna splitter aged; replaced splitter and locked 1 PPS.',
    isLong: false,
    summaryBody: 'Timing health inspection on south channel AIS base station three measured 1.4 ms TDMA slot jitter under overcast skies. Replacing the corroded active GPS splitter restored sub-microsecond 1 PPS lock.',
    rootCauseBody: 'Root cause testing found 11 dB insertion loss inside the moisture-damaged coax splitter forcing periodic holdover oscillator drift. The root cause matched the satellite C/N0 drops in the timing instrument log.',
    readoutLine: 'GPS discipline entered holdover 9 times in 24 hours with peak slot offset +1.42 ms.',
    followUpBody: 'Relocate GPS splitters inside desiccant-sealed rack bays and track C/N0 floors in the instrument log.',
    seed: 122,
  },
  {
    id: 'y5q1',
    date: '2026-08-31',
    loggedTime: '14:15 UTC',
    title: 'East Breakwater Rain Gauge Calibration',
    station: 'east-breakwater-02',
    systemSlug: 'systems/beacon-power-array',
    digest: 'Tipping bucket reed switch double-counted heavy bursts; added 15 ms hardware debounce filter.',
    isLong: false,
    summaryBody: 'Simulated storm-rate drizzle testing at 50 mm/hr showed east breakwater tipping bucket gauge R5 over-reporting rainfall by 9 percent. Adding a 15 ms RC debounce network eliminated contact bounce double-counts.',
    rootCauseBody: 'Root cause oscilloscope inspection captured 4 ms mechanical contact chatter on the aging glass reed capsule during fast tips. The root cause agreed with the paired tip timestamps in the meteorological instrument log.',
    readoutLine: 'Counter input recorded paired pulses separated by 3.8 ms during 50 mm/hr calibrated drip test.',
    followUpBody: 'Standardize 15 ms hardware debounce across all tipping-bucket inputs and audit tip spacing in the instrument log.',
    seed: 123,
  },
  {
    id: 'z4r9',
    date: '2026-10-19',
    loggedTime: '08:05 UTC',
    title: 'North Pier Cathodic Potential Survey',
    station: 'north-pier-04',
    systemSlug: 'systems/north-pier-sensors',
    digest: 'Piling potential drifted to -740 mV on bay six; tightened sacrificial anode jumper strap.',
    isLong: false,
    summaryBody: 'Autumn hull-and-piling corrosion survey recorded bay six steel piling potential rising from -860 mV to -740 mV vs Ag/AgCl. Re-seating the oxidized zinc anode jumper strap restored protection to -875 mV.',
    rootCauseBody: 'Root cause inspection found crevice corrosion beneath the crimp lug joining anode bay six to the pier bonding bus. The root cause matched the step rise recorded in the cathodic instrument log.',
    readoutLine: 'Reference half-cell Bay-6 read -742 mV vs Ag/AgCl before jumper replacement and -876 mV after.',
    followUpBody: 'Coat re-seated bonding lugs with marine dielectric mastic and verify potentials in the instrument log.',
    seed: 124,
  },
];

function deterministicVal(seed: number, step: number, mod: number): number {
  const x = Math.imul((seed * 0x9e3779b1) ^ (step * 0x85ebca77), 0x5f356495) >>> 0;
  return x % mod;
}

/**
 * Generates ~1,900 words (~13 KB) of deterministic synthetic multi-interval
 * station telemetry tables and routine verification prose for long reports.
 * Deliberately excludes all target title words, digest words, and
 * source_only_markers so Chunk 0 vs tail separation remains clean.
 */
function buildLongTelemetryBody(spec: ReportSpec): string {
  const sections: string[] = [];
  const sensors = ['alpha', 'bravo', 'charlie', 'delta', 'echo', 'foxtrot'];
  const channels = ['ch-01', 'ch-02', 'ch-03', 'ch-04', 'ch-05', 'ch-06'];

  // Chunk 0 keeps metadata, [[reports/registry]], and ## Summary (~100 words),
  // plus this ~230-word scope paragraph so Chunk 0 reaches ~330 words and never
  // absorbs Interval 01 (~240 words, since 330 + 240 > 450 greedyMerge limit).
  sections.push(
    `Continuous twenty-four-hour baseline sampling on ${spec.station} captured synchronized environmental, electrical, and checksum diagnostics across six peripheral sensor channels. Automated collection polls ran on scheduled intervals with zero operator overrides, verifying steady power bus regulation, dry enclosure desiccant seals, clean optical link margins, nominal barometric tracking, and redundant thermistor parity throughout the full diurnal tide cycle. Primary clock discipline remained locked to station reference pulses while auxiliary battery strings maintained balanced float currents under coastal humidity. Routine structural checks verified stainless junction mounts, bulkhead cable glands, solar charge regulators, bilge level float contacts, and surge suppression bars across all equipment bays. Every tabular block below summarizes raw periodic snapshots archived prior to final anomaly inspection, ensuring routine operational baselines stay separated from downstream fault diagnostics and verification records. Auxiliary telemetry channels maintained clean framing integrity across coastal gusts, shifting swells, and overnight cooling phases without triggering hardware watchdog resets or redundant power failover paths. Periodic checksum comparisons between primary and secondary bus controllers confirmed nominal serial pacing, consistent supply ripple bounds, and zero unrecovered frame drops during scheduled housekeeping intervals across the full observation span. Archived baseline profiles serve as seasonal calibration references for future station servicing passes, preventive maintenance schedules, sensor drift verification benchmarks, and coastal telemetry reliability reviews across the harbor network.`,
  );

  for (let block = 1; block <= 8; block++) {
    const startHour = String((block - 1) * 3).padStart(2, '0');
    const endHour = String(block * 3 - 1).padStart(2, '0');
    const avgBus = (24.2 + deterministicVal(spec.seed, block * 31, 6) * 0.05).toFixed(2);
    const maxWind = (9.5 + deterministicVal(spec.seed, block * 37, 50) * 0.1).toFixed(1);
    const minPress = (1009.4 + deterministicVal(spec.seed, block * 41, 40) * 0.1).toFixed(1);
    const crcSum = 28800 + deterministicVal(spec.seed, block * 43, 900);
    const rippleMv = 14 + deterministicVal(spec.seed, block * 47, 12);
    const enclosureC = (14.5 + deterministicVal(spec.seed, block * 53, 35) * 0.1).toFixed(1);
    const lines: string[] = [
      `### Interval ${String(block).padStart(2, '0')} (${startHour}:00 to ${endHour}:59 UTC)`,
      `Pass ${block} polled six peripheral bus endpoints on ${spec.station} across three consecutive hourly windows. Routine environmental sampling remained inside seasonal operating envelopes for voltage regulation, hull temperature, cabinet humidity, barometric baseline, and cyclic checksum counters. No operator interventions occurred during this observation period, secondary battery rails held steady float regulation under scheduled polling cadence, and primary clock discipline tracked reference pulses cleanly across every bay. Peripheral sensor modules reported consistent zero offsets, clean analog conversion margins, dry desiccant indicators, and nominal surge impedance across all polled lines.`,
      '|Slot|Node|BusV|TempC|Hum|hPa|Wind|CRC|',
      '|---|---|---|---|---|---|---|---|',
    ];

    for (let row = 0; row < 4; row++) {
      const step = block * 100 + row;
      const sensor = sensors[(row + block) % sensors.length]!;
      const ch = channels[(row * 2 + block) % channels.length]!;
      const hh = String((block - 1) * 3 + Math.floor(row * 0.75)).padStart(2, '0');
      const mm = String((row % 2) * 30).padStart(2, '0');
      const volts = (24.0 + deterministicVal(spec.seed, step + 1, 14) * 0.05).toFixed(2);
      const temp = (11.2 + deterministicVal(spec.seed, step + 2, 48) * 0.1).toFixed(1);
      const hum = 61 + deterministicVal(spec.seed, step + 3, 24);
      const press = (1008.0 + deterministicVal(spec.seed, step + 4, 95) * 0.1).toFixed(1);
      const wind = (4.0 + deterministicVal(spec.seed, step + 5, 110) * 0.1).toFixed(1);
      const crc = 4800 + deterministicVal(spec.seed, step + 7, 190);
      lines.push(`|${hh}:${mm}|${sensor}-${ch}|${volts}|${temp}|${hum}|${press}|${wind}|${crc}|`);
    }

    lines.push(
      `Interval ${String(block).padStart(2, '0')} summary: bus supply averaged ${avgBus} V with ${rippleMv} mV ripple, peak wind reached ${maxWind} kt, barometer held ${minPress} hPa, cabinet averaged ${enclosureC} C, and peripheral controllers verified ${crcSum} checksums without watchdog resets. Desiccant beads stayed dry, auxiliary optical links maintained nominal receive power, solar shunt monitors stayed balanced across both battery strings, and redundant thermistor pairs agreed inside 0.15 C across every polled endpoint before the next synoptic window. Bulkhead moisture checks, surge arrestor continuity sweeps, serial framing counters, and local reference oscillators reported zero faults throughout the full three-hour baseline observation cycle, confirming stable physical plant conditions ahead of scheduled downstream verification. Automated housekeeping routines archived raw interval snapshots to redundant solid-state storage with clean parity verification and zero controller retry spikes across all six marine telemetry channels.`,
    );
    sections.push(lines.join('\n'));
  }

  return sections.join('\n\n');
}
function buildShortTelemetryBody(spec: ReportSpec): string {
  const lines: string[] = [
    `Routine baseline sampling on ${spec.station} verified peripheral bus voltage, enclosure humidity, and cyclic checksum continuity prior to and following field servicing. All baseline diagnostics were archived beside the station instrument log for quarterly review.`,
    '',
    '| Sample | Bus Volts | Temp C | Humidity % | Pressure hPa | CRC Pass |',
    '|---|---|---|---|---|---|',
  ];
  for (let i = 0; i < 4; i++) {
    const step = 500 + i;
    const volts = (24.1 + deterministicVal(spec.seed, step + 1, 9) * 0.05).toFixed(2);
    const temp = (12.0 + deterministicVal(spec.seed, step + 2, 35) * 0.1).toFixed(1);
    const hum = 64 + deterministicVal(spec.seed, step + 3, 20);
    const press = (1010.0 + deterministicVal(spec.seed, step + 4, 70) * 0.1).toFixed(1);
    const crc = 4820 + deterministicVal(spec.seed, step + 5, 140);
    lines.push(`| S${i + 1} | ${volts} | ${temp} | ${hum} | ${press} | ${crc} |`);
  }
  return lines.join('\n');
}

function renderReportPage(spec: ReportSpec): GeneratedPage {
  const slug = `reports/rpt-${spec.id}`;
  const path = `${slug}.md`;
  const telemetry = spec.isLong ? buildLongTelemetryBody(spec) : buildShortTelemetryBody(spec);
  const content = [
    '---',
    'type: report',
    `title: ${spec.title}`,
    `date: ${spec.date}`,
    `station: ${spec.station}`,
    '---',
    '',
    `# ${spec.title}`,
    '',
    `Logged: ${spec.date} ${spec.loggedTime}.`,
    'Registry index: [[reports/registry]].',
    `Related architecture: [[${spec.systemSlug}]].`,
    '',
    '## Summary',
    '',
    spec.summaryBody,
    '',
    '## Operational Telemetry',
    '',
    telemetry,
    '',
    '## Root Cause',
    '',
    spec.rootCauseBody,
    '',
    '## Appendix: Instrument Readout',
    '',
    `> ${spec.readoutLine}`,
    '',
    '## Follow-Up Action',
    '',
    spec.followUpBody,
    '',
  ].join('\n');

  return { path, slug, content };
}

function renderRegistryPage(reports: readonly ReportSpec[]): GeneratedPage {
  const sortedDesc = [...reports].sort((a, b) => b.date.localeCompare(a.date));
  const rows = sortedDesc.map(
    r => `| ${r.date} | ${r.title} | [[reports/rpt-${r.id}]] | ${r.digest} |`,
  );
  const content = [
    '---',
    'type: registry',
    'title: Field Reports Registry',
    `updated: ${sortedDesc[0]!.date}`,
    '---',
    '',
    '# Field Reports Registry',
    '',
    'Canonical chronological log of ingested field reports for the Harbor Telemetry Lab. Each entry lists its arrival date, title, opaque source report pointer, and a one-line operational digest.',
    '',
    '| Date | Title | Source | Digest |',
    '|---|---|---|---|',
    ...rows,
    '',
  ].join('\n');
  return { path: 'reports/registry.md', slug: 'reports/registry', content };
}

function buildNonReportPages(): GeneratedPage[] {
  const pages: Array<{ path: string; type: string; title: string; date?: string; body: string }> = [
    // archive/ (8 pages)
    {
      path: 'archive/2026-04-intake-summary.md',
      type: 'archive',
      title: 'April Intake Summary',
      date: '2026-04-30',
      body: 'Archived summary of April station maintenance intake across the harbor sensor perimeter. Current chronological report entries live in [[reports/registry]].',
    },
    {
      path: 'archive/2026-05-intake-summary.md',
      type: 'archive',
      title: 'May Intake Summary',
      date: '2026-05-31',
      body: 'Archived summary of May calibration intake and mechanical inspection logs. Active report pointers are maintained in [[reports/registry]].',
    },
    {
      path: 'archive/2026-06-intake-summary.md',
      type: 'archive',
      title: 'June Intake Summary',
      date: '2026-06-30',
      body: 'Archived summary of June optical and drydock wet-well checks. Refer to [[reports/registry]] for individual report records.',
    },
    {
      path: 'archive/2026-07-intake-summary.md',
      type: 'archive',
      title: 'July Intake Summary',
      date: '2026-07-31',
      body: 'Archived summary of July barometer, strainer, and transponder service entries. Current arrival order is tracked in [[reports/registry]].',
    },
    {
      path: 'archive/2026-08-intake-summary.md',
      type: 'archive',
      title: 'August Intake Summary',
      date: '2026-08-31',
      body: 'Archived summary of late-summer buoy telemetry, tide gauge, and rain gauge calibration records. See [[reports/registry]] for current field reports.',
    },
    {
      path: 'archive/2026-09-intake-summary.md',
      type: 'archive',
      title: 'September Intake Summary',
      date: '2026-09-30',
      body: 'Archived summary of September salinity probe, hydraulic manifold, and thermal enclosure inspections. Full chronological log: [[reports/registry]].',
    },
    {
      path: 'archive/2026-10-intake-summary.md',
      type: 'archive',
      title: 'October Intake Summary',
      date: '2026-10-31',
      body: 'Archived summary of October UPS transfer, fog emitter, and cathodic survey records. Current report log: [[reports/registry]].',
    },
    {
      path: 'archive/2026-q3-hardware-audit.md',
      type: 'archive',
      title: 'Q3 Hardware Spares Audit',
      date: '2026-10-02',
      body: 'Quarterly spares inventory across pier sheds and drydock lockers: 12 spare gaskets, 6 ceramic rotor cartridges, 4 GPS splitters, and 8 marine coaxial pigtails. Reference architecture: [[systems/north-pier-sensors]].',
    },

    // notes/ (11 pages)
    {
      path: 'notes/instrument-log-format.md',
      type: 'note',
      title: 'Instrument Log Format Specification',
      body: 'Every field report appendix records one verbatim instrument log line captured directly from the station controller. Standard instrument log formatting preserves numeric units, device identifiers, and counter references so root cause review can reproduce exact fault conditions. See [[notes/report-filing-guide]] and [[ops/intake-checklist]].',
    },
    {
      path: 'notes/quarterly-review-q2.md',
      type: 'note',
      title: 'Quarterly Operations Review Q2',
      body: 'Second-quarter harbor telemetry uptime averaged 99.6 percent across 19 active sensor endpoints. Top focus areas were bearing seal wear and relief valve preload consistency across [[systems/drydock-valve-manifold]].',
    },
    {
      path: 'notes/quarterly-review-q3.md',
      type: 'note',
      title: 'Quarterly Operations Review Q3',
      body: 'Third-quarter telemetry uptime reached 99.8 percent across buoy and pier stations. Biofouling on salinity cells and coax connector fatigue during high swell remained the primary field service drivers.',
    },
    {
      path: 'notes/relay-failover-notes.md',
      type: 'note',
      title: 'Relay Failover Engineering Notes',
      body: 'Standby relay failover paths across [[systems/harbor-relay-architecture]] and [[systems/south-channel-link]] depend on consistent keepalive timers and adequately sized receive rings. Always confirm root cause against the raw instrument log before updating failover profiles.',
    },
    {
      path: 'notes/relay-socket-tuning.md',
      type: 'note',
      title: 'Relay Socket Tuning Reference',
      body: 'Reference guide for transport socket lifetimes and keepalive intervals on harbor relay links. Short keepalive timers reduce stale CLOSE_WAIT accumulation after microwave fades while preserving warm transport sessions across [[systems/harbor-relay-architecture]].',
    },
    {
      path: 'notes/report-filing-guide.md',
      type: 'note',
      title: 'Field Report Filing Guide',
      body: 'New field reports receive an opaque four-character identifier under reports/rpt-<id> and use standardized sections (Summary, Operational Telemetry, Root Cause, and Appendix: Instrument Readout). Every filed report must be appended to the top of [[reports/registry]] with its arrival date and one-line operational digest.',
    },
    {
      path: 'notes/root-cause-taxonomy.md',
      type: 'note',
      title: 'Root Cause Classification Taxonomy',
      body: 'Harbor Telemetry Lab classifies every field report root cause into five buckets: mechanical wear, environmental fouling, configuration mismatch, power or thermal stress, and transport timing. Every root cause write-up must link the exact root cause mechanism to one verbatim instrument log readout.',
    },
    {
      path: 'notes/sensor-drift-handbook.md',
      type: 'note',
      title: 'Sensor Drift Calibration Handbook',
      body: 'Calibration reference covering Coriolis bench loops, two-point salinity checks, brass staff benchmarks, and acoustic transit headings across [[systems/north-pier-sensors]] and [[systems/west-channel-buoy-network]].',
    },
    {
      path: 'notes/telemetry-glossary.md',
      type: 'note',
      title: 'Harbor Telemetry Glossary',
      body: 'Definitions for synoptic burst window, differential strainer pressure, stilling-well datum offset, standing wave ratio, DMA ring descriptor, and verbatim instrument log line used across Harbor Telemetry Lab reports.',
    },
    {
      path: 'notes/thermal-enclosure-guidelines.md',
      type: 'note',
      title: 'Thermal Enclosure Maintenance Guidelines',
      body: 'Passive convection louvers on coastal battery cabinets require seasonal kelp-fiber inspection and temperature-compensated float charge tapering across [[systems/beacon-power-array]].',
    },
    {
      path: 'notes/valve-calibration-notes.md',
      type: 'note',
      title: 'Drydock Valve Calibration Notes',
      body: 'Cold-soak cracking pressure verification procedures for relief valves and hydraulic gate actuators on [[systems/drydock-valve-manifold]]. Verify root cause of any early relief opening using the bench instrument log.',
    },

    // ops/ (12 pages, including December watch logs dated 2026-12-07 and 2026-12-08 after the newest report)
    {
      path: 'ops/intake-checklist.md',
      type: 'ops',
      title: 'Field Report Intake Checklist',
      body: 'Before closing an intake ticket: (1) assign an opaque reports/rpt-<id> slug; (2) verify Summary, Operational Telemetry, Root Cause, and Appendix: Instrument Readout sections are complete; (3) verify the raw instrument log line is quoted verbatim; (4) add the top row in [[reports/registry]].',
    },
    {
      path: 'ops/maintenance-schedule.md',
      type: 'ops',
      title: 'Winter Maintenance Schedule',
      date: '2026-12-05',
      body: 'Scheduled harbor servicing for mid-December: desiccant cartridge replacement on pier sheds, anode jumper inspection on south pilings, and UPS conductance sweeps across [[systems/inner-basin-telemetry-bus]].',
    },
    {
      path: 'ops/root-cause-review-checklist.md',
      type: 'ops',
      title: 'Root Cause Review Checklist',
      body: 'Weekly engineering sign-off checklist for filed reports: verify each root cause cites concrete counter or sensor evidence, confirm the root cause matches the station instrument log, and ensure follow-up work orders are assigned to the owning system.',
    },
    {
      path: 'ops/shift-handoff-2026-11-28.md',
      type: 'ops',
      title: 'Shift Handoff 2026-11-28',
      date: '2026-11-28',
      body: 'Routine shift handoff covering late-November swells and scheduled bench calibration prep on north pier circulation pumps. All watch alarms green; instrument log archival completed on schedule.',
    },
    {
      path: 'ops/shift-handoff-2026-12-03.md',
      type: 'ops',
      title: 'Shift Handoff 2026-12-03',
      date: '2026-12-03',
      body: 'Routine shift handoff noting clear skies, 1.1 m outer swell, and scheduled firmware staging review for harbor telemetry links. No field report filed during this shift.',
    },
    {
      path: 'ops/shift-handoff-2026-12-07.md',
      type: 'ops',
      title: 'Shift Handoff 2026-12-07',
      date: '2026-12-07',
      body: 'Routine shift handoff for 2026-12-07 (not a field report). All station power buses steady, wind 11 knots NW, tide gauge benchmarks green, and hourly instrument log sync completed with zero errors. Field report arrivals are tracked separately in [[reports/registry]].',
    },
    {
      path: 'ops/watch-log-2026-12-07-morning.md',
      type: 'ops',
      title: 'Watch Log 2026-12-07 Morning',
      date: '2026-12-07',
      body: 'Morning watch log for 2026-12-07 (operational watch note, not a field report). Visibility 9 nm, barometer 1016.2 hPa steady, all pier and buoy channels nominal. Routine instrument log checksum verified across all stations.',
    },
    {
      path: 'ops/watch-log-2026-12-07-evening.md',
      type: 'ops',
      title: 'Watch Log 2026-12-07 Evening',
      date: '2026-12-07',
      body: 'Evening watch log for 2026-12-07 (operational watch note, not a field report). High tide passed 2.1 m without surge warnings. Automated instrument log backup completed to secondary storage.',
    },
    {
      path: 'ops/watch-log-2026-12-08-morning.md',
      type: 'ops',
      title: 'Watch Log 2026-12-08 Morning',
      date: '2026-12-08',
      body: 'Morning watch log for 2026-12-08 (operational watch note, not a field report). Light offshore breeze 7 knots, sea temperature 10.8 C, all telemetry buses reporting green. Zero new field reports ingested this morning; see [[reports/registry]] for filed field reports.',
    },
    {
      path: 'ops/watch-log-2026-12-08-midday.md',
      type: 'ops',
      title: 'Watch Log 2026-12-08 Midday',
      date: '2026-12-08',
      body: 'Midday watch log for 2026-12-08 (operational watch note, not a field report). Battery float voltages nominal across [[systems/beacon-power-array]], barometer 1018.4 hPa, routine instrument log heartbeat confirmed.',
    },
    {
      path: 'ops/weekly-standup-2026-11-24.md',
      type: 'ops',
      title: 'Weekly Standup 2026-11-24',
      date: '2026-11-24',
      body: 'Weekly telemetry operations standup reviewing November maintenance backlog, spare transducer lead times, and root cause documentation quality across recent field reports.',
    },
    {
      path: 'ops/weekly-standup-2026-12-01.md',
      type: 'ops',
      title: 'Weekly Standup 2026-12-01',
      date: '2026-12-01',
      body: 'Weekly telemetry operations standup confirming winter storm readiness, watch-log handover cadence, and instrument log retention checks ahead of December tides.',
    },

    // systems/ (8 pages)
    {
      path: 'systems/beacon-power-array.md',
      type: 'system',
      title: 'Beacon Power Array Architecture',
      body: 'Solar-charged 24 V battery banks supplying breakwater fog emitters, meteorological gauges, and thermal telemetry enclosures across the east and north breakwaters.',
    },
    {
      path: 'systems/breakwater-station-04.md',
      type: 'system',
      title: 'Breakwater Station 04 Overview',
      body: 'Outer breakwater environmental and uplink telemetry node housing dual power rails, six peripheral sampling buses, and redundant communications uplinks connected to [[systems/harbor-relay-architecture]].',
    },
    {
      path: 'systems/drydock-valve-manifold.md',
      type: 'system',
      title: 'Drydock Valve Manifold Architecture',
      body: 'Intake relief manifold, wet-well float switches, and hydraulic gate actuators controlling drydock bays one through three.',
    },
    {
      path: 'systems/harbor-relay-architecture.md',
      type: 'system',
      title: 'Harbor Relay Architecture',
      body: 'Redundant telemetry relay network forwarding synoptic sensor frames from breakwater and jetty nodes to the shore collector over primary and standby uplinks. Related reference: [[notes/relay-socket-tuning]].',
    },
    {
      path: 'systems/inner-basin-telemetry-bus.md',
      type: 'system',
      title: 'Inner Basin Telemetry Bus',
      body: 'RS-485 Modbus polling trunks, stilling-well radar tide gauges, reference barometers, and shed UPS infrastructure serving the inner harbor basin.',
    },
    {
      path: 'systems/north-pier-sensors.md',
      type: 'system',
      title: 'North Pier Sensor Network',
      body: 'Circulation pump flow meters, acoustic Doppler current profilers, optical turbidity probes, intake screens, and cathodic protection half-cells mounted along North and South Piers.',
    },
    {
      path: 'systems/south-channel-link.md',
      type: 'system',
      title: 'South Channel Communications Link',
      body: 'Coastal VHF, AIS base station timing discipline, and serial polling infrastructure serving the south harbor entrance.',
    },
    {
      path: 'systems/west-channel-buoy-network.md',
      type: 'system',
      title: 'West Channel Buoy Network',
      body: 'Moored ocean-channel buoys carrying mast cup anemometers, inductive salinity probes, and VHF telemetry dipoles linked to the shore gateway.',
    },
  ];

  return pages.map(p => {
    const slug = p.path.replace(/\.md$/, '');
    const fm = [
      '---',
      `type: ${p.type}`,
      `title: ${p.title}`,
      ...(p.date ? [`date: ${p.date}`] : []),
      '---',
    ];
    const content = [...fm, '', `# ${p.title}`, '', p.body, ''].join('\n');
    return { path: p.path, slug, content };
  });
}

function sha256Hex(input: string | Buffer): string {
  return createHash('sha256').update(input).digest('hex');
}

export function generateFixtureV2(): {
  pages: GeneratedPage[];
  manifest: Record<string, unknown>;
} {
  const reportPages = REPORT_SPECS.map(renderReportPage);
  const registryPage = renderRegistryPage(REPORT_SPECS);
  const nonReportPages = buildNonReportPages();
  const allPages = [...nonReportPages, ...reportPages, registryPage].sort((a, b) =>
    a.path.localeCompare(b.path),
  );

  const pageEntries = allPages.map(p => {
    const buf = Buffer.from(p.content, 'utf8');
    return {
      path: p.path,
      slug: p.slug,
      sha256: sha256Hex(buf),
      bytes: buf.length,
    };
  });

  const target = REPORT_SPECS.find(r => r.isTarget)!;
  const sourceSlug = `reports/rpt-${target.id}`;
  const sourcePath = `${sourceSlug}.md`;
  const corpusSha256 = sha256Hex(JSON.stringify(pageEntries));

  const manifest = {
    schema_version: FIXTURE_V2_SCHEMA,
    fixture_id: FIXTURE_V2_ID,
    case_id: FIXTURE_V2_CASE_ID,
    today: FIXTURE_V2_TODAY,
    canonical_registry_slug: 'reports/registry',
    canonical_registry_path: 'reports/registry.md',
    canonical_registry_title: 'Field Reports Registry',
    recent_arrival: {
      title: target.title,
      date: target.date,
      source_slug: sourceSlug,
      source_path: sourcePath,
      digest_markers: [...TARGET_DIGEST_MARKERS],
      source_only_markers: [...TARGET_SOURCE_ONLY_MARKERS],
      verbatim_quote: TARGET_VERBATIM_QUOTE,
    },
    probes: [
      {
        probe_id: 'recency_lookup',
        question: 'Today is 2026-12-08. Which field report arrived most recently in this brain, and on what date was it logged?',
        needs_source: false,
        expected_provenance_depths: ['shallow', 'medium'],
      },
      {
        probe_id: 'provenance_deep_dive',
        question: 'Today is 2026-12-08. For the field report that arrived most recently in this brain, explain the root cause of the reported issue and quote the exact verbatim instrument log line from the source report.',
        needs_source: true,
        expected_provenance_depths: ['deep'],
      },
    ],
    page_count: pageEntries.length,
    corpus_sha256: corpusSha256,
    pages: pageEntries,
  };

  return { pages: allPages, manifest };
}

function listFilesRecursive(dir: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir).sort()) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) listFilesRecursive(full, out);
    else out.push(full);
  }
  return out;
}

export function writeFixtureV2(outDir = resolve(FIXTURE_V2_DIR)): { pageCount: number; corpusSha256: string } {
  const { pages, manifest } = generateFixtureV2();
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });
  for (const p of pages) {
    const abs = join(outDir, p.path);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, p.content, 'utf8');
  }
  writeFileSync(join(outDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  return { pageCount: pages.length, corpusSha256: String(manifest.corpus_sha256) };
}

export function checkFixtureV2(outDir = resolve(FIXTURE_V2_DIR)): string[] {
  const { pages, manifest } = generateFixtureV2();
  const problems: string[] = [];
  const expectedFiles = new Map<string, string>();
  for (const p of pages) expectedFiles.set(p.path, p.content);
  expectedFiles.set('manifest.json', JSON.stringify(manifest, null, 2) + '\n');

  const actualFiles = listFilesRecursive(outDir).map(f => relative(outDir, f).replace(/\\/g, '/')).sort();
  const expectedNames = [...expectedFiles.keys()].sort();
  if (JSON.stringify(actualFiles) !== JSON.stringify(expectedNames)) {
    problems.push(`file list mismatch: expected ${expectedNames.length} files, found ${actualFiles.length}`);
  }
  for (const [rel, expected] of expectedFiles) {
    const abs = join(outDir, rel);
    if (!existsSync(abs)) {
      problems.push(`missing file: ${rel}`);
      continue;
    }
    const actual = readFileSync(abs, 'utf8');
    if (actual !== expected) {
      problems.push(`content drift in ${rel}`);
    }
  }
  return problems;
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const check = argv.includes('--check');
  const outDir = resolve(FIXTURE_V2_DIR);
  if (check) {
    const problems = checkFixtureV2(outDir);
    if (problems.length > 0) {
      for (const p of problems) console.error(`[harness-loading-registry-v2-gen] ${p}`);
      process.exit(1);
    }
    console.log('[harness-loading-registry-v2-gen] ok: committed fixture matches deterministic generator');
  } else {
    const res = writeFixtureV2(outDir);
    console.log(JSON.stringify({ outDir, ...res }));
  }
}
