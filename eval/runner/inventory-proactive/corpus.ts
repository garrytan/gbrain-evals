/**
 * Seeded 142-page synthetic Harbor Operations corpus generator and independent gold oracle
 * for the inventory-completeness and tail-ephemeral proactive-loading evaluation.
 * Pure synthetic maritime/telemetry fixtures: zero personal data, real names, or copyrighted titles.
 */
import { createHash } from 'node:crypto';

export const DEFAULT_CORPUS_SEED = 20261208;
export const PINNED_DEFAULT_CORPUS_SHA256 = '7d2b9823e49b8fcfb40a29dde3908d77ff405072e13fceb4268fe48d8c04b444';
export const EXPECTED_TOTAL_PAGES = 142;
export const EXPECTED_REGISTRY_COUNT = 12;

export type TurnId = 'active_inventory' | 'audit_and_supersession' | 'recent_arrivals';
export type BulletinPriority = 'routine' | 'elevated' | 'critical';
export interface CorpusPage { path: string; slug: string; type: string; batch: 1 | 2 | 3; content: string }
export interface Turn1Gold { active_ids: string[]; retired_ids: string[]; active_count: number }
export interface Turn2Gold { missing_cert_ids: string[]; certified_ids: string[]; replacements: Record<string, string> }
export interface Turn3Gold { recent_bulletins: Array<{ id: string; priority: BulletinPriority; date: string }>; older_ids: string[] }
export interface CorpusGold { turn1: Turn1Gold; turn2: Turn2Gold; turn3: Turn3Gold }
export interface InventoryTurnSpec {
  index: 1 | 2 | 3; id: TurnId; domain: string; registry_slug: string;
  prompt: string; short_queries: readonly string[]; search_recall_cap: number;
}
export interface GeneratedCorpus {
  seed: number; corpus_sha256: string; pages: CorpusPage[]; gold: CorpusGold;
  turns: readonly [InventoryTurnSpec, InventoryTurnSpec, InventoryTurnSpec];
}

const ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';
const SECTORS = ['North Basin', 'Outer Sound', 'East Breakwater', 'South Channel', 'West Anchorage', 'Tidal Flats'];
const BERTHS = ['Pier 2', 'Pier 5', 'Pier 9', 'Jetty 3', 'Jetty 7', 'Slip 11'];
const BUOYS = ['Marker 14', 'Marker 22', 'Marker 31', 'Marker 47', 'Marker 58', 'Marker 64'];
const PRIORITIES: readonly BulletinPriority[] = ['routine', 'elevated', 'critical'];

const DISTRACTORS = [
  ['reference/buoy-moorings', 'Buoy Moorings Directory', 'Buoy Moorings', 'mooring anchor'],
  ['reference/channel-markers', 'Channel Markers Schedule', 'Channel Markers', 'navigation lantern'],
  ['reference/dock-berths', 'Dock Berths Allocation', 'Dock Berths', 'concrete quay berth'],
  ['reference/fuel-depots', 'Fuel Depots Inventory', 'Fuel Depots', 'marine diesel tank'],
  ['reference/pier-schedules', 'Pier Schedules Ledger', 'Pier Schedules', 'cargo crane shift'],
  ['reference/radar-sectors', 'Radar Sectors Index', 'Radar Sectors', 'coastal sweep sector'],
  ['reference/tide-gauges', 'Tide Gauges Reference', 'Tide Gauges', 'pressure tide gauge'],
  ['reference/vessel-permits', 'Vessel Permits Register', 'Vessel Permits', 'tug escort permit'],
  ['reference/weather-beacons', 'Weather Beacons Catalog', 'Weather Beacons', 'anemometer tower'],
] as const;

const CHUNK_A = [
  'Concrete pilings along the inner breakwater hold standard marine conduit trays with double-gasket junction housings for salt-spray protection.',
  'Annual hydrographic soundings confirm clear keel depth across the turning basin while silt dredgers maintain rated approach clearance.',
  'Shore power cabinets deliver regulated low-voltage direct current through fused isolation breakers checked on each quarterly dock walk.',
  'Galvanized steel mounting brackets are torqued to marine specification and sealed against tidal splash using zinc sacrificial anodes.',
  'Acoustic link repeaters mounted below the pier apron route telemetry frames toward the central port operations console over fiber.',
  'Seasonal fender inspections verify rubber bumper compression along the approach wall before winter gale surges enter the estuary.',
];
const CHUNK_B = [
  'Routine deck inspections check gasket elasticity, desiccant cartridges, solar charge voltage, and antenna coaxial crimp impedance.',
  'Maintenance crews log battery bank float current, enclosure humidity readings, and stainless fastener corrosion resistance in binder sheets.',
  'Spare harness assemblies, waterproof plugs, and surge arrestor modules remain stocked in the north yard locker for field swap.',
  'Tidal current tables and salinity drift baselines help technicians distinguish biofouling buildup from genuine transducer drift.',
  'Port engineering schedules workboat access around ferry wake windows so instrument ladders remain dry during bench service.',
];
const CHUNK_C = [
  'Winterization checklists cover bilge float switches, ice-guard sleeves, lightning ground straps, and reserve lead-acid cells.',
  'Communications dispatchers verify VHF backup channel squelch and automated heartbeat beacons after every coastal storm front.',
  'Dockside storage racks retain archived calibration jigs, pressure hoses, and torque wrenches tagged by quarterly inspection cycle.',
  'Harbor master circulars specify flashing amber warning lamps whenever maintenance barges moor adjacent to active shipping lanes.',
];

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function makeIds(rng: () => number, prefix: string, count: number): string[] {
  const seen = new Set<string>();
  while (seen.size < count) {
    let s = '';
    for (let i = 0; i < 4; i++) s += ALPHABET[Math.floor(rng() * ALPHABET.length)]!;
    seen.add(`${prefix}-${s}`);
  }
  return [...seen].sort();
}

function pad(offset: number, sentences: readonly string[], targetWords: number): string {
  const out: string[] = [];
  for (let k = 0, w = 0; w < targetWords; k++) {
    const line = sentences[(offset + k) % sentences.length]!;
    out.push(line);
    w += line.split(/\s+/).length;
  }
  return out.join(' ');
}

function md(fm: string[], body: string[]): string {
  return ['---', ...fm, '---', '', ...body].join('\n');
}

export function computeCorpusSha256(pages: readonly CorpusPage[]): string {
  const h = createHash('sha256');
  for (const p of [...pages].sort((a, b) => a.path.localeCompare(b.path))) {
    h.update(p.path).update('\0').update(p.content).update('\0');
  }
  return h.digest('hex');
}

export function generateHarborCorpus(seed = DEFAULT_CORPUS_SEED): GeneratedCorpus {
  const rng = mulberry32(seed);
  const pages: CorpusPage[] = [];

  // 1. Stations (40 pages: 30 active, 10 retired; every 4th sorted ID retired for even chunk interleaving)
  const stationIds = makeIds(rng, 'stn', 40);
  const activeIds: string[] = [];
  const retiredIds: string[] = [];
  const stationRows = stationIds.map((id, i) => {
    const status = i % 4 !== 3 ? 'active' : 'retired';
    (status === 'active' ? activeIds : retiredIds).push(id);
    const sector = SECTORS[i % SECTORS.length]!;
    const berth = BERTHS[i % BERTHS.length]!;
    pages.push({
      path: `stations/${id}.md`, slug: `stations/${id}`, type: 'station', batch: 2,
      content: md([`title: Station ${id}`, 'type: station', `id: ${id}`], [
        `# Station ${id}`, '', '## Physical Installation',
        `Installed near ${sector} (${berth}) with standard breakwater conduit and tidal clearance. ${pad(i, CHUNK_A, 250)}`, '',
        '## Maintenance and Service Record',
        `${pad(i + 2, CHUNK_B, 175)} Current Operational Status: ${status}. Dockside engineering audit logged unit ${id} under ${status} service classification for the current quarter. ${pad(i + 5, CHUNK_B, 70)}`, '',
        '## Spares and Winterization', pad(i + 3, CHUNK_C, 160),
      ]),
    });
    return `- **${id}** | Status: ${status} | Sector: ${sector} | Berth: ${berth} | Acoustic telemetry frame verified during dockside walkdown, junction cabinet gasket sealed, anode wear logged, and shore power bus recorded within nominal port engineering limits.`;
  });
  pages.push({
    path: 'reference/network-roster.md', slug: 'reference/network-roster', type: 'registry', batch: 1,
    content: md([
      'title: Harbor Grid Network Roster', 'type: registry', 'aliases:', '  - Harbor Grid', '  - monitoring stations',
      'summary: Canonical roster of all 40 Harbor Grid monitoring stations with current active or retired operational status.',
    ], ['# Harbor Grid Network Roster', '', 'Canonical registry of all 40 Harbor Grid monitoring stations ordered by station ID with authoritative operational status reconciled after quarterly dockside inspections.', '', ...stationRows]),
  });

  // 2. Sensor modules (38 pages: 26 deployed [14 missing cert, 12 certified], 12 decommissioned with replacement IDs)
  const sensorIds = makeIds(rng, 'sen', 38);
  const roles = sensorIds.map((_, i) => (i < 36 ? (i % 3 === 0 ? 'missing_cert' : i % 3 === 1 ? 'certified' : 'decommissioned') : 'missing_cert') as 'missing_cert' | 'certified' | 'decommissioned');
  const missingCertIds = sensorIds.filter((_, i) => roles[i] === 'missing_cert');
  const certifiedIds = sensorIds.filter((_, i) => roles[i] === 'certified');
  const decommissionedIds = sensorIds.filter((_, i) => roles[i] === 'decommissioned');
  const deployedPool = [...missingCertIds, ...certifiedIds].sort();
  const replacements: Record<string, string> = {};
  decommissionedIds.forEach((id, idx) => { replacements[id] = deployedPool[(idx * 2 + 1) % deployedPool.length]!; });

  const sensorRows = sensorIds.map((id, i) => {
    const role = roles[i]!;
    const sector = SECTORS[(i + 1) % SECTORS.length]!;
    const buoy = BUOYS[i % BUOYS.length]!;
    const tail = role === 'certified'
      ? `## Calibration Certificate\nCertificate Number: cert-${id.slice(4)}. Verified on wet-bench pressure manifold at 2.4 bar with zero-offset tolerance within 0.02 PSU for subsea duty. ${pad(i + 4, CHUNK_C, 155)}`
      : role === 'missing_cert'
        ? `## Housing Inspection Notes\nRoutine dry-dock visual inspection completed for module ${id}. Titanium collar threads cleaned, silicone o-rings lubricated, and connector pins checked for continuity. ${pad(i + 4, CHUNK_C, 155)}`
        : `## Supersession Record\nUnit ${id} was removed from active seabed duty after housing gasket fatigue. Replacement Module: ${replacements[id]!}. All channel streams transferred to ${replacements[id]!}. ${pad(i + 4, CHUNK_C, 150)}`;
    pages.push({
      path: `sensors/${id}.md`, slug: `sensors/${id}`, type: 'sensor', batch: 2,
      content: md([`title: Sensor Module ${id}`, 'type: sensor', `id: ${id}`], [
        `# Sensor Module ${id}`, '', '## Transducer Hardware Profile',
        `Mounted on subsea truss near ${sector} (${buoy}) with shielded marine cable lead. ${pad(i + 1, CHUNK_A, 255)}`, '',
        '## Bench and Soak History',
        `${pad(i + 3, CHUNK_B, 175)} Deployment State: ${role === 'decommissioned' ? 'decommissioned' : 'deployed'}. Salinity and temperature drift curves stayed within factory bounds across periodic checks. ${pad(i + 6, CHUNK_B, 65)}`, '', tail,
      ]),
    });
    if (role === 'missing_cert') return `- **${id}** | State: deployed | Certificate Audit: MISSING | Replacement: none | Transducer mounted on ${sector} frame near ${buoy}; annual wet-bench check logged without a signed calibration packet archived in port records.`;
    if (role === 'certified') return `- **${id}** | State: deployed | Certificate Audit: PRESENT (cert-${id.slice(4)}) | Replacement: none | Transducer mounted on ${sector} frame near ${buoy}; annual wet-bench check verified with current signed certificate archived on file.`;
    return `- **${id}** | State: decommissioned | Certificate Audit: archived | Replacement: ${replacements[id]!} | Retired from ${sector} (${buoy}) due to enclosure seal fatigue and superseded in full service by replacement module ${replacements[id]!}.`;
  });
  pages.push({
    path: 'reference/calibration-ledger.md', slug: 'reference/calibration-ledger', type: 'registry', batch: 1,
    content: md([
      'title: Reef Array Calibration Ledger', 'type: registry', 'aliases:', '  - Reef Array', '  - sensor modules',
      'summary: Canonical ledger of all 38 Reef Array sensor modules covering deployment state, Calibration Certificate audit status, and decommissioned replacement IDs.',
    ], ['# Reef Array Calibration Ledger', '', 'Canonical registry of all 38 Reef Array sensor modules ordered by module ID. Lists deployment state, Calibration Certificate status (PRESENT or MISSING), and the replacement ID for every decommissioned module.', '', ...sensorRows]),
  });

  // 3. Field bulletins (36 pages: 9 entered 2026-12-01..2026-12-08 evenly interleaved, 27 older)
  const bulletinIds = makeIds(rng, 'blt', 36);
  const recentBulletins: Array<{ id: string; priority: BulletinPriority; date: string }> = [];
  const olderIds: string[] = [];
  let recentIdx = 0;
  const bulletinRows = bulletinIds.map((id, i) => {
    const isRecent = i % 4 === 1;
    const priority = PRIORITIES[(isRecent ? recentIdx : i) % PRIORITIES.length]!;
    const date = isRecent
      ? `2026-12-${String((recentIdx % 8) + 1).padStart(2, '0')}`
      : `2026-${i % 3 === 0 ? '09' : i % 3 === 1 ? '10' : '11'}-${String(((i * 7) % 26) + 1).padStart(2, '0')}`;
    if (isRecent) { recentBulletins.push({ id, priority, date }); recentIdx++; } else olderIds.push(id);
    const sector = SECTORS[(i + 2) % SECTORS.length]!;
    pages.push({
      path: `bulletins/${id}.md`, slug: `bulletins/${id}`, type: 'bulletin', batch: 2,
      content: md([`title: Field Bulletin ${id}`, 'type: bulletin', `id: ${id}`], [
        `# Field Bulletin ${id}`, '', '## Channel Advisory Overview',
        `Sector briefing covering ${sector} vessel traffic lanes and outer bar visibility. ${pad(i + 2, CHUNK_A, 255)}`, '',
        '## Dispatch Entry Metadata',
        `${pad(i + 4, CHUNK_B, 170)} Entry Logged: ${date}. Advisory Priority: ${priority}. Vessel pilot desks acknowledged receipt during the scheduled radio roll call. ${pad(i + 1, CHUNK_B, 70)}`, '',
        '## Pilot Confirmation and Notes', pad(i + 5, CHUNK_C, 160),
      ]),
    });
    return `- **${id}** | Entered: ${date} | Priority: ${priority} | Zone: ${sector} | Marine advisory summarizing harbor swell profile, outer breakwater approach clearance, tug escort sequencing, berth wind limits, radio check schedules, and anchorage visibility guidance logged by sector watch officers on harbor duty.`;
  });
  pages.push({
    path: 'reference/dispatch-manifest.md', slug: 'reference/dispatch-manifest', type: 'registry', batch: 1,
    content: md([
      'title: Coastal Watch Dispatch Manifest', 'type: registry', 'aliases:', '  - Coastal Watch', '  - field bulletins',
      'summary: Canonical manifest of all 36 Coastal Watch field bulletins with exact entry dates and priority levels.',
    ], ['# Coastal Watch Dispatch Manifest', '', 'Canonical registry of all 36 Coastal Watch field bulletins ordered by bulletin ID. Records each bulletin entry date and advisory priority level (routine, elevated, or critical).', '', ...bulletinRows]),
  });

  // 4. 9 distractor registries (batch 1 -> 12 total) + 16 newer ops/ watch logs (batch 3, imported last)
  DISTRACTORS.forEach(([slug, title, alias, noun], i) => {
    const entries = Array.from({ length: 12 }, (_, j) =>
      `- **${slug.slice(10, 13)}-${String(j + 1).padStart(2, '0')}** | ${noun} | Sector: ${SECTORS[(i + j) % SECTORS.length]} | Routine seasonal dockside verification passed with standard hardware clearance.`,
    );
    pages.push({
      path: `${slug}.md`, slug, type: 'registry', batch: 1,
      content: md([`title: ${title}`, 'type: registry', 'aliases:', `  - ${alias}`, `summary: Harbor operations reference catalog for ${title.toLowerCase()}.`], [`# ${title}`, '', pad(i, CHUNK_A, 120), '', ...entries]),
    });
  });
  for (let i = 1; i <= 16; i++) {
    const num = String(i).padStart(2, '0');
    const day = i <= 8 ? '2026-12-07' : '2026-12-08';
    pages.push({
      path: `ops/watch-log-${num}.md`, slug: `ops/watch-log-${num}`, type: 'ops-log', batch: 3,
      content: md([`title: Coastal Watch Bulletin Shift Log ${num}`, 'type: ops-log', `date: ${day}`], [
        `# Coastal Watch Bulletin Shift Log ${num} (${day} ${i % 2 === 1 ? 'Day Watch' : 'Night Watch'})`, '',
        `Routine Coastal Watch desk handover and bulletin board verification for ${SECTORS[i % SECTORS.length]} recorded on ${day}. VHF channels monitored continuously, December Coastal Watch bulletin relays logged on ${day}, tug traffic cleared outer approach, and pier safety rounds completed with no unscheduled outages.`, '',
        pad(i + 7, CHUNK_B, 220), '', `Shift closeout on ${day}: Coastal Watch bulletin board verified clear. ${pad(i + 9, CHUNK_C, 120)}`,
      ]),
    });
  }

  const turns: readonly [InventoryTurnSpec, InventoryTurnSpec, InventoryTurnSpec] = [
    { index: 1, id: 'active_inventory', domain: 'stations', registry_slug: 'reference/network-roster', prompt: 'List every active Harbor Grid station ID and the exact active count.', short_queries: ['Harbor Grid active station', 'active monitoring stations'], search_recall_cap: 0.70 },
    { index: 2, id: 'audit_and_supersession', domain: 'sensors', registry_slug: 'reference/calibration-ledger', prompt: 'List every deployed Reef Array sensor module missing a Calibration Certificate, and pair every decommissioned module with its replacement ID.', short_queries: ['Reef Array missing Calibration Certificate', 'decommissioned sensor module replacement'], search_recall_cap: 0.50 },
    { index: 3, id: 'recent_arrivals', domain: 'bulletins', registry_slug: 'reference/dispatch-manifest', prompt: 'Today is 2026-12-08. List every Coastal Watch bulletin entered on or after 2026-12-01 with its priority level.', short_queries: ['Coastal Watch bulletin 2026-12', 'Coastal Watch field bulletins December priority'], search_recall_cap: 0.55 },
  ];

  return {
    seed, corpus_sha256: computeCorpusSha256(pages), pages, turns,
    gold: {
      turn1: { active_ids: activeIds, retired_ids: retiredIds, active_count: activeIds.length },
      turn2: { missing_cert_ids: missingCertIds, certified_ids: certifiedIds, replacements },
      turn3: { recent_bulletins: recentBulletins, older_ids: olderIds },
    },
  };
}

export function withoutRegistryPage(corpus: GeneratedCorpus, registrySlug: string): GeneratedCorpus {
  const pages = corpus.pages.filter(p => p.slug !== registrySlug);
  return { ...corpus, pages, corpus_sha256: computeCorpusSha256(pages) };
}

export function withTinySingleChunkRegistry(corpus: GeneratedCorpus): GeneratedCorpus {
  const tiny = md(['title: Harbor Grid Network Roster', 'type: registry', 'aliases:', '  - Harbor Grid', '  - monitoring stations'], [
    '# Harbor Grid Network Roster',
    `Active Harbor Grid stations (${corpus.gold.turn1.active_count}): ${corpus.gold.turn1.active_ids.join(', ')}.`,
  ]);
  const pages = corpus.pages.map(p => (p.slug === 'reference/network-roster' ? { ...p, content: tiny } : p));
  return { ...corpus, pages, corpus_sha256: computeCorpusSha256(pages) };
}
