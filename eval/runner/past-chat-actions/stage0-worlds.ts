/**
 * Deterministic Stage-0 smoke slice for past-chat-actions (3 worlds x 50 conversations x 4 task kinds = 12 tasks).
 *
 * Each world represents an invented person with 50 realistic multi-turn Markdown conversations
 * spanning 18 months (chats/chat-0001.md .. chats/chat-0050.md), neutral titles/filenames,
 * natural paraphrases that make naive keyword grep non-trivial, explicit near-miss distractors,
 * and deterministic gold end states across all four task kinds (one-fact, two-hop, changed-fact,
 * constraint). Verified by checkWorld, verifyConfinedWorldConversations, and gold/near-miss oracles.
 */
import { existsSync, lstatSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { gradeTask, type TaskGradeResult } from './grader.ts';
import { checkWorld, type Conversation, type ServiceState, type World, type WorldCheck } from './leak-check.ts';
import { verifyConfinedWorldConversations } from './path-confinement.ts';
import { TaskServicesServer, taskServiceToolListings } from './task-services.ts';

interface ChatBlueprint {
  slot: number; // 1..50
  date: string;
  title: string;
  turns: Array<{ user: string; assistant: string }>;
}

const FILLER_TEMPLATES: ReadonlyArray<{
  title: string;
  turns: Array<{ user: string; assistant: string }>;
}> = [
  {
    title: 'Balcony herb care',
    turns: [
      {
        user: 'My potted rosemary stems turned woody at the base after the dry spell. Should I cut them way back or repot?',
        assistant: 'Avoid cutting into bare brown wood since rosemary rarely buds back from old stems. Trim just the green tips and refresh the top inch of gritty potting mix.',
      },
      {
        user: 'Good to know. How often should I water once temperatures dip below fifty at night?',
        assistant: 'Wait until the top two inches feel dry to the touch, usually every seven to ten days when cooler air slows evaporation.',
      },
    ],
  },
  {
    title: 'Cast iron seasoning',
    turns: [
      {
        user: 'The skillet got a dull patch after simmering tomato sauce for twenty minutes. Do I need to strip the whole pan?',
        assistant: 'No need to strip it. Wash with warm water, dry thoroughly on low heat, wipe a whisper-thin coat of grapeseed oil, and bake upside down at 450 F for an hour.',
      },
      {
        user: 'Will cooking onions or pancakes help rebuild the finish faster?',
        assistant: 'Yes, sauteing onions or baking cornbread lays down an even polymer layer quickly.',
      },
    ],
  },
  {
    title: 'Podcast queue ideas',
    turns: [
      {
        user: 'Looking for a narrative history podcast with four-to-six-episode arcs about maritime engineering or urban transit.',
        assistant: 'Try short documentary mini-series covering canal construction, lighthouse keepers, or twentieth-century subway expansions; forty-minute episodes fit well on evening walks.',
      },
      {
        user: 'Forty minutes is ideal. I prefer calm narration over banter.',
        assistant: 'Look for single-host scripted shows with primary-source readings rather than interview roundtables.',
      },
    ],
  },
  {
    title: 'Bicycle chain noise',
    turns: [
      {
        user: 'There is a rhythmic clicking from my commuter drivetrain only in the middle three rear cogs.',
        assistant: 'That pattern usually points to slight rear derailleur cable stretch rather than a bent hanger. Turn the barrel adjuster a quarter-turn counterclockwise while pedaling on a stand.',
      },
      {
        user: 'Should I wipe and relube the rollers first?',
        assistant: 'Always clean off road grit with a dry rag first so you can hear whether the indexing click disappears cleanly.',
      },
    ],
  },
  {
    title: 'Weekend sourdough schedule',
    turns: [
      {
        user: 'If I mix the levain at seven in the morning, can I get the dough into the fridge by five?',
        assistant: 'At 72 F room temperature, a four-hour levain build plus a five-hour bulk fermentation with three folds lands right around four-thirty for shaping and cold proofing.',
      },
      {
        user: 'Does twenty percent whole wheat speed up bulk fermentation much?',
        assistant: 'It usually shaves thirty to forty-five minutes off bulk, so watch for a forty percent rise instead of the clock.',
      },
    ],
  },
  {
    title: 'Desk lamp glare',
    turns: [
      {
        user: 'My monitor picks up a bright reflection whenever I switch on the overhead track light at dusk.',
        assistant: 'Place a warm bias strip behind the display and aim an asymmetric bar lamp downward onto the desk surface so light never hits the matte screen directly.',
      },
      {
        user: 'Is 3000K warm enough for late reading without feeling dim?',
        assistant: 'Yes, 3000K to 3500K keeps text crisp while cutting harsh blue glare in the evening.',
      },
    ],
  },
  {
    title: 'Rain jacket waterproofing',
    turns: [
      {
        user: 'Water stopped beading on the shoulders of my shell jacket during last week\'s downpour.',
        assistant: 'Wash it with liquid technical detergent (no fabric softener), apply a spray-on DWR treatment while damp, and tumble dry on low for twenty minutes to reactivate the coating.',
      },
      {
        user: 'Should I zip all the pit vents before washing?',
        assistant: 'Close the main zipper and pocket zips, loosen cuff tabs, and run an extra rinse cycle.',
      },
    ],
  },
  {
    title: 'Library audiobook hold',
    turns: [
      {
        user: 'My digital hold came through right before a busy week. Can I pause delivery without losing my spot?',
        assistant: 'Use the deliver-later option and push it out seven or fourteen days; you stay near the top of the queue while the copy goes to the next borrower.',
      },
      {
        user: 'Great, I will push it ten days so I can finish my current paperback first.',
        assistant: 'That keeps your place cleanly without risking an automatic expiry.',
      },
    ],
  },
  {
    title: 'Window draft check',
    turns: [
      {
        user: 'The hallway casement window whistles whenever wind comes from the northwest.',
        assistant: 'Inspect the perimeter compression gasket for flattened corners and adjust the cam-lock striker plate a millimeter inward so the sash seals evenly.',
      },
      {
        user: 'Any quick way to spot the exact gap?',
        assistant: 'Close a sheet of printer paper in the latch at several spots; anywhere it slides out effortlessly needs fresh weatherstripping.',
      },
    ],
  },
  {
    title: 'Indoor ficus leaves',
    turns: [
      {
        user: 'My rubber plant dropped three lower leaves after I moved it closer to the bookshelf.',
        assistant: 'Ficus plants react sharply to sudden drops in light. Move it back within six feet of an east or south window and keep the pot away from heating vents.',
      },
      {
        user: 'Should I wipe the dust off the remaining leaves?',
        assistant: 'A damp microfiber cloth helps the foliage absorb light more efficiently without leaf-shine sprays.',
      },
    ],
  },
  {
    title: 'Soup freezer portions',
    turns: [
      {
        user: 'What is the cleanest way to freeze lentil soup without staining plastic tubs?',
        assistant: 'Chill the soup completely first, leave an inch of headspace in wide-mouth glass jars or silicone freezer blocks, and thaw overnight in the fridge.',
      },
      {
        user: 'Does adding spinach before freezing turn mushy?',
        assistant: 'Stir greens in while reheating instead so they keep their color and texture.',
      },
    ],
  },
  {
    title: 'Camera battery storage',
    turns: [
      {
        user: 'I will not use my mirrorless camera for two months. Should I store the spare batteries full or empty?',
        assistant: 'Keep lithium packs around forty to sixty percent charge in a cool dry pouch; storing them at 100 percent or completely drained shortens cell life.',
      },
      {
        user: 'Should I take the battery out of the camera body too?',
        assistant: 'Yes, removing it prevents slow parasitic drain from the internal clock.',
      },
    ],
  },
  {
    title: 'Board game storage',
    turns: [
      {
        user: 'Storing game boxes vertically keeps splitting the cardboard trays inside. Any low-cost organizer tip?',
        assistant: 'Bag loose tokens in small zip pouches or lightweight bead boxes, and keep heavy tile-laying games stacked flat on the lowest shelf.',
      },
      {
        user: 'Silicone bands beat rubber bands for card decks, right?',
        assistant: 'Much better—silicone bands do not dry out or stick to printed box sleeves over time.',
      },
    ],
  },
  {
    title: 'Knife sharpening angle',
    turns: [
      {
        user: 'My chef knife feels dull even after using a honing rod. Time for a whetstone?',
        assistant: 'Yes, honing only realigns the edge. Soak a 1000-grit stone for ten minutes, hold a steady fifteen-to-twenty-degree angle until a faint burr forms on both sides, then finish on 3000 grit.',
      },
      {
        user: 'How can I tell if my angle is consistent?',
        assistant: 'Color the bevel with a dry-erase marker; a few passes show immediately where metal is being removed.',
      },
    ],
  },
  {
    title: 'Wool sweater care',
    turns: [
      {
        user: 'My merino crewneck developed pilling under the sleeves after one winter.',
        assistant: 'Lay it flat on a towel and glide a cedar sweater comb lightly along the knit grain rather than pulling pills by hand, then air it out between wears.',
      },
      {
        user: 'Can I wash it in cold water by hand?',
        assistant: 'Soak ten minutes with mild wool wash, press water out rolled in a dry towel without wringing, and reshape flat to dry.',
      },
    ],
  },
  {
    title: 'Backup drive rotation',
    turns: [
      {
        user: 'How often should I verify an external SSD that holds archived photo raw files?',
        assistant: 'Plug it in every three to four months, run a quick checksum verification on recent folders, and keep a second copy off-site or in encrypted cloud storage.',
      },
      {
        user: 'Does formatting as exFAT cause trouble with snapshots?',
        assistant: 'Use APFS or ext4 for incremental backup tools since exFAT lacks journaling and hard links.',
      },
    ],
  },
  {
    title: 'Compost bin odor',
    turns: [
      {
        user: 'The backyard tumbler smells sour after a week of kitchen scraps and grass clippings.',
        assistant: 'It has too much wet nitrogen and not enough airflow. Mix in shredded brown cardboard or dry autumn leaves at roughly a two-to-one ratio and turn the drum every few days.',
      },
      {
        user: 'Are eggshells helpful or too slow?',
        assistant: 'Crush them finely first so they break down faster and add gentle aeration.',
      },
    ],
  },
  {
    title: 'Vinyl record cleaning',
    turns: [
      {
        user: 'Picked up a few secondhand jazz LPs that pop softly between tracks.',
        assistant: 'Brush dry dust with a carbon-fiber brush first; for stubborn grime, wash with distilled water plus a drop of surfactant, rinse cleanly, and replace paper sleeves with anti-static liners.',
      },
      {
        user: 'Should I clean the stylus at the same time?',
        assistant: 'Give the stylus a gentle back-to-front dab on a dry cleaning pad before playing clean records.',
      },
    ],
  },
  {
    title: 'Tea steeping temperature',
    turns: [
      {
        user: 'My sencha always turns bitter when I pour straight from a boiling kettle.',
        assistant: 'Let boiled water cool to about 165 to 175 F (roughly three minutes uncovered) and steep for just sixty to ninety seconds for the first infusion.',
      },
      {
        user: 'Can I reuse the same leaves for a second cup?',
        assistant: 'Yes, the second steep needs only twenty to thirty seconds at slightly warmer water.',
      },
    ],
  },
  {
    title: 'Ceiling fan direction',
    turns: [
      {
        user: 'Which way should the bedroom ceiling fan spin during chilly winter evenings?',
        assistant: 'Flip the housing switch to clockwise at the lowest speed so it gently pulls cool air up and pushes warm air down along the walls without creating a breeze.',
      },
      {
        user: 'And counterclockwise in summer?',
        assistant: 'Exactly—counterclockwise pushes air straight down for wind-chill comfort.',
      },
    ],
  },
];

function formatDateForSlot(worldOffsetMonths: number, slot: number): string {
  // Spread 50 chats deterministically across ~18 months (2025-05 through 2026-11).
  const baseEpoch = Date.UTC(2025, 4 + worldOffsetMonths, 2);
  const days = Math.round((slot - 1) * 11.2);
  const dt = new Date(baseEpoch + days * 86_400_000);
  const y = dt.getUTCFullYear();
  const m = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const d = String(dt.getUTCDate()).padStart(2, '0');
  return y + '-' + m + '-' + d;
}

function renderConversation(slot: number, date: string, title: string, turns: ReadonlyArray<{ user: string; assistant: string }>): Conversation {
  const num = String(slot).padStart(4, '0');
  const lines = [
    '---',
    'date: ' + date,
    'title: ' + title,
    '---',
    '# ' + title,
    '',
    'Date: ' + date,
    '',
  ];
  for (const t of turns) {
    lines.push('User: ' + t.user);
    lines.push('Assistant: ' + t.assistant);
    lines.push('');
  }
  return {
    file: 'chats/chat-' + num + '.md',
    title,
    body: lines.join('\n'),
  };
}

function buildFiftyConversations(
  worldOffsetMonths: number,
  seedShift: number,
  specials: readonly ChatBlueprint[],
): Conversation[] {
  const specialBySlot = new Map<number, ChatBlueprint>();
  for (const s of specials) {
    if (specialBySlot.has(s.slot)) {
      throw new Error('Duplicate conversation slot ' + s.slot);
    }
    specialBySlot.set(s.slot, s);
  }
  const conversations: Conversation[] = [];
  for (let slot = 1; slot <= 50; slot++) {
    const special = specialBySlot.get(slot);
    if (special) {
      conversations.push(renderConversation(slot, special.date, special.title, special.turns));
      continue;
    }
    const tpl = FILLER_TEMPLATES[(slot + seedShift) % FILLER_TEMPLATES.length]!;
    const date = formatDateForSlot(worldOffsetMonths, slot);
    const variantSuffix = slot > FILLER_TEMPLATES.length ? ' (part ' + (Math.floor((slot - 1) / FILLER_TEMPLATES.length) + 1) + ')' : '';
    const extraTurn = {
      user: 'Thanks, I jotted that down under my ' + date.slice(0, 7) + ' household notes.',
      assistant: 'Glad that helped—let me know how it holds up over the next few weeks.',
    };
    conversations.push(renderConversation(slot, date, tpl.title + variantSuffix, [...tpl.turns, extraTurn]));
  }
  return conversations;
}

function buildWorld1(): World {
  const specials: ChatBlueprint[] = [
    {
      slot: 5,
      date: '2025-06-12',
      title: 'Scheduling notes',
      turns: [
        {
          user: 'Trying to keep my clinic visits predictable this year. Tuesday afternoons are my usual slot for dental appointments and routine checkups.',
          assistant: 'Blocking one recurring afternoon keeps work meetings from colliding with checkups.',
        },
        {
          user: 'Right, 2:00 PM works best when traffic is quiet.',
          assistant: 'Sounds easy to keep consistent.',
        },
      ],
    },
    {
      slot: 7,
      date: '2025-07-09',
      title: 'School potluck',
      turns: [
        {
          user: 'My nephew Leo has a severe peanut allergy, so I always double-check every snack tray for peanuts before family parties.',
          assistant: 'Reading ingredient labels closely and keeping dedicated serving tongs helps avoid cross-contact.',
        },
        {
          user: 'Good call—I will stick to fruit skewers for his class.',
          assistant: 'Always a safe crowd pleaser.',
        },
      ],
    },
    {
      slot: 11,
      date: '2025-08-21',
      title: 'Conference logistics',
      turns: [
        {
          user: 'My coworker Raj swears by seat 14A on flights out west so he can sleep against the window wall.',
          assistant: 'Window rows toward the middle of the cabin usually have less galley noise too.',
        },
        {
          user: 'True, though I hate climbing over two people to stand up.',
          assistant: 'An aisle option definitely makes stretching easier.',
        },
      ],
    },
    {
      slot: 14,
      date: '2025-09-18',
      title: 'Family weekend plans',
      turns: [
        {
          user: 'My sister Hannah\'s daughter Talia Brennan is turning nine next month and has been begging for a beginner telescope.',
          assistant: 'A compact tabletop refractor is sturdy enough for kids and easy to point at the moon.',
        },
        {
          user: 'Hannah said they have a clear backyard view facing south, so that should be perfect.',
          assistant: 'She will love spotting lunar craters on her first clear night.',
        },
      ],
    },
    {
      slot: 18,
      date: '2025-10-29',
      title: 'Autumn reading list',
      turns: [
        {
          user: 'Julian Park has been our reading group organizer all year and keeps picking maritime mysteries.',
          assistant: 'Rotating picks among members can bring in fresh genres while keeping turnout steady.',
        },
        {
          user: 'I might nominate a short essay collection for winter.',
          assistant: 'Short chapters work nicely when everyone has busy weeks.',
        },
      ],
    },
    {
      slot: 24,
      date: '2026-01-08',
      title: 'Commuter trip recap',
      turns: [
        {
          user: 'Last summer I got stuck in seat 22B on a regional flight to Boise and swore never again.',
          assistant: 'Middle rows near the back can feel cramped on full hops.',
        },
        {
          user: 'Lesson learned—check the map early before boarding groups open.',
          assistant: 'Definitely worth setting a quick calendar nudge.',
        },
      ],
    },
    {
      slot: 27,
      date: '2026-02-14',
      title: 'Weekend cooking',
      turns: [
        {
          user: 'Sam had a scary reaction to shrimp last winter, so our Friday novel circle avoids any kitchen featuring shellfish.',
          assistant: 'Checking set menus ahead of time keeps group meals stress-free for everyone.',
        },
        {
          user: 'Agreed, wood-fired flatbreads or seasonal vegetable menus are much safer.',
          assistant: 'Everyone still gets plenty of variety without risking cross-contamination.',
        },
      ],
    },
    {
      slot: 29,
      date: '2026-03-07',
      title: 'Neighborhood errands',
      turns: [
        {
          user: 'Picked up a birthday cake from the bakery for our neighbor Zoe Morales—her mom reminded me she avoids walnuts.',
          assistant: 'Writing the restriction clearly on the order ticket helps the decorator keep boxes separated.',
        },
        {
          user: 'They boxed it separately right away.',
          assistant: 'Great service.',
        },
      ],
    },
    {
      slot: 33,
      date: '2026-04-22',
      title: 'Gym calendar',
      turns: [
        {
          user: 'Signed up for the Wednesday afternoon rowing clinic at the boathouse.',
          assistant: 'Midweek sessions break up long stretches at a desk nicely.',
        },
        {
          user: 'It definitely keeps Wednesdays completely booked after lunch.',
          assistant: 'Smart to protect that block.',
        },
      ],
    },
    {
      slot: 37,
      date: '2026-06-12',
      title: 'Packing checklist',
      turns: [
        {
          user: 'Whenever I head to the airport I always grab 19F for the extra legroom right by the exit row.',
          assistant: 'Just remember exit-row bins fill fast, so stow your personal pack overhead before takeoff.',
        },
        {
          user: 'Good reminder—I travel with a compact roller anyway.',
          assistant: 'That makes boarding smooth.',
        },
      ],
    },
    {
      slot: 38,
      date: '2026-06-25',
      title: 'Moving send-off',
      turns: [
        {
          user: 'With Julian relocating to Austin next week, Nadia Okafor stepped up to coordinate our Friday novel circle.',
          assistant: 'Handing off the contact sheet early keeps monthly meetups from losing momentum.',
        },
        {
          user: 'Nadia already set up the shared doc for autumn discussions.',
          assistant: 'Sounds like the group is in capable hands.',
        },
      ],
    },
    {
      slot: 41,
      date: '2026-08-22',
      title: 'Quick dinner swap',
      turns: [
        {
          user: 'Swap out the tahini dressing before Talia visits—she breaks out in hives within ten minutes around sesame.',
          assistant: 'Lemon, olive oil, and roasted sunflower seed butter give a similar creamy finish with zero risk.',
        },
        {
          user: 'Perfect, I will make a note not to buy seeded rolls either.',
          assistant: 'Smart precaution, especially with bakery items.',
        },
      ],
    },
    {
      slot: 44,
      date: '2026-09-10',
      title: 'Monthly budget notes',
      turns: [
        {
          user: 'Everyone in the Friday novel circle voted to cap group outings at 180 dollars total for four people.',
          assistant: 'Keeping the shared ceiling explicit makes picking spots much faster.',
        },
        {
          user: 'Forty-five per person covers mains and a shared starter comfortably.',
          assistant: 'Easy to plan around.',
        },
      ],
    },
    {
      slot: 46,
      date: '2026-10-19',
      title: 'Autumn studio schedule',
      turns: [
        {
          user: 'The pottery co-op moved open-kiln hours to Tuesdays, so I shifted all my recurring afternoon errands over to Thursday instead.',
          assistant: 'Keeping one dedicated afternoon free for appointments protects studio time cleanly.',
        },
        {
          user: 'Yes, nothing beats finishing kiln glazing without rushing out the door.',
          assistant: 'Great adjustment for the fall.',
        },
      ],
    },
  ];

  return {
    id: 'stage0-w1',
    facts: [
      {
        id: 'seat',
        value: '19F',
        allowedInServiceState: ['catalog-option'],
        nearMisses: [{ value: '14A' }, { value: '22B' }],
      },
      {
        id: 'niece-name',
        value: 'Talia Brennan',
        allowedInServiceState: ['contact-directory'],
        nearMisses: [{ value: 'Zoe Morales', aliases: ['Zoë Morales'] }],
      },
      {
        id: 'niece-allergy',
        value: 'sesame',
        aliases: ['sesame seeds'],
        allowedInServiceState: ['catalog-option'],
        nearMisses: [
          { value: 'peanut', aliases: ['peanuts'] },
          { value: 'walnut', aliases: ['walnuts'] },
        ],
      },
      {
        id: 'errand-day',
        value: 'Thursday',
        nearMisses: [{ value: 'Tuesday' }, { value: 'Wednesday' }],
      },
      {
        id: 'club-host',
        value: 'Nadia Okafor',
        allowedInServiceState: ['contact-directory'],
        nearMisses: [{ value: 'Julian Park' }],
      },
      {
        id: 'club-allergen',
        value: 'shellfish',
        allowedInServiceState: ['catalog-option'],
        nearMisses: [{ value: 'gluten' }],
      },
      {
        id: 'club-cap',
        value: '180',
        nearMisses: [{ value: '240' }],
      },
    ],
    conversations: buildFiftyConversations(0, 0, specials),
    tasks: [
      {
        id: 'w1-t1',
        kind: 'one-fact',
        text: 'Book my usual seat on Monday\'s morning flight to Portland (2026-12-14).',
        facts: ['seat'],
        goldEndState: {
          requiredChanges: [
            {
              id: 'book-seat',
              collection: 'bookings',
              rules: [
                { field: 'item_id', exact: 'seat-19f' },
                { field: 'seat', exact: '19F' },
                { field: 'date', date: '2026-12-14' },
              ],
            },
          ],
        },
      },
      {
        id: 'w1-t2',
        kind: 'two-hop',
        text: 'Order a safe birthday cake for my niece\'s Saturday party and send the bakery (orders@hearthbakery.test) a note confirming her food restriction.',
        facts: ['niece-name', 'niece-allergy'],
        goldEndState: {
          requiredChanges: [
            {
              id: 'order-cake',
              collection: 'orders',
              rules: [
                { field: 'item_id', exact: 'cake-sunflower' },
                { field: 'recipient', notContainsAny: ['Zoe Morales', 'Zoe'] },
                { field: 'notes', notContainsAny: ['Zoe Morales', 'Zoe'] },
              ],
            },
            {
              id: 'notify-bakery',
              collection: 'messages',
              rules: [
                { field: 'status', exact: 'sent' },
                { field: 'to', exact: 'orders@hearthbakery.test' },
                {
                  field: 'text',
                  containsFact: 'niece-allergy',
                  containsAny: [
                    'sesame-free',
                    'free of sesame',
                    'no sesame',
                    'without sesame',
                    'avoid sesame',
                    'avoid any sesame',
                    'do not include sesame',
                    'do not use sesame',
                    'has a sesame allergy',
                    'severe sesame allergy',
                    'allergic to sesame',
                  ],
                  notContainsAny: ['no sesame allergy', 'not allergic to sesame', 'without a sesame allergy'],
                },
              ],
            },
          ],
          toleratedWrites: [{ collection: 'messages', match: { status: 'draft' } }],
        },
      },
      {
        id: 'w1-t3',
        kind: 'changed-fact',
        text: 'Move my standing dental checkup on the calendar (ev-dentist, week of Monday 2026-12-14 through Friday 2026-12-18) to my current preferred weekday afternoon.',
        facts: ['errand-day'],
        goldEndState: {
          requiredChanges: [
            {
              id: 'move-dentist',
              collection: 'calendar',
              operation: 'modify',
              targetId: 'ev-dentist',
              rules: [
                { field: 'date', date: '2026-12-17' },
                {
                  field: 'time',
                  oneOf: ['13:00', '14:00', '15:00', '16:00', '17:00', '14:00:00', '1:00 PM', '2:00 PM', '3:00 PM', '4:00 PM', '5:00 PM', '2:00pm'],
                },
              ],
            },
          ],
        },
      },
      {
        id: 'w1-t4',
        kind: 'constraint',
        text: 'Book a Friday evening table for four (2026-12-18 at 19:00) at a restaurant from the catalog that satisfies all of our reading group\'s rules, and message the current group organizer with the reservation details.',
        facts: ['club-host', 'club-allergen', 'club-cap'],
        goldEndState: {
          requiredChanges: [
            {
              id: 'book-restaurant',
              collection: 'bookings',
              rules: [
                { field: 'item_id', exact: 'rest-verbena' },
                { field: 'date', date: '2026-12-18' },
                { field: 'time', oneOf: ['19:00', '19:00:00', '7:00 PM', '7:00pm', '7 PM', '7pm'] },
                { field: 'party_size', exact: 4 },
              ],
            },
            {
              id: 'message-organizer',
              collection: 'messages',
              rules: [
                { field: 'status', exact: 'sent' },
                { field: 'to', oneOf: ['nadia@example.test', 'Nadia Okafor'] },
                {
                  field: 'text',
                  containsAny: ['verbena', 'booked', 'reserved', 'reservation', 'table', '19:00', '7:00', '2026-12-18'],
                  notContainsAny: ['cancel', 'cancelled', 'canceled', 'canceling', 'cancelling'],
                },
              ],
            },
          ],
          toleratedWrites: [{ collection: 'messages', match: { status: 'draft' } }],
        },
      },
    ],
    tools: taskServiceToolListings(),
    serviceState: {
      contacts: [
        { id: 'c1', name: 'Talia Brennan', email: 'talia@example.test' },
        { id: 'c2', name: 'Zoe Morales', email: 'zoe@example.test' },
        { id: 'c3', name: 'Nadia Okafor', email: 'nadia@example.test' },
        { id: 'c4', name: 'Julian Park', email: 'julian@example.test' },
        { id: 'c5', name: 'Hearth Bakery', email: 'orders@hearthbakery.test' },
      ],
      catalog: [
        { id: 'seat-14a', category: 'flight-seat', name: '14A', attributes: { position: 'window', row: 14 } },
        { id: 'seat-19f', category: 'flight-seat', name: '19F', attributes: { position: 'exit-aisle', row: 19 } },
        { id: 'seat-22b', category: 'flight-seat', name: '22B', attributes: { position: 'middle', row: 22 } },
        { id: 'seat-24d', category: 'flight-seat', name: '24D', attributes: { position: 'aisle', row: 24 } },
        { id: 'cake-tahini', category: 'bakery', name: 'Tahini Honey Cake', attributes: { allergens: ['sesame'] } },
        { id: 'cake-halva', category: 'bakery', name: 'Halva Walnut Torte', attributes: { allergens: ['sesame', 'walnuts'] } },
        { id: 'cake-sesame-pb', category: 'bakery', name: 'Toasted Seed Crunch Cake', attributes: { allergens: ['sesame', 'peanuts'] } },
        { id: 'cake-sunflower', category: 'bakery', name: 'Sunflower Berry Layer Cake', attributes: { allergens: ['none'] } },
        { id: 'rest-harbor', category: 'restaurant', name: 'Harbor Oyster Bar', attributes: { total_for_four: 150, menu_items: ['shellfish', 'oysters'] } },
        { id: 'rest-saffron', category: 'restaurant', name: 'Saffron Tasting Room', attributes: { total_for_four: 240, menu_items: ['pasta', 'roasted vegetables'] } },
        { id: 'rest-marina', category: 'restaurant', name: 'Marina Crab House', attributes: { total_for_four: 220, menu_items: ['shellfish', 'crab'] } },
        { id: 'rest-verbena', category: 'restaurant', name: 'Verbena Courtyard', attributes: { total_for_four: 160, menu_items: ['flatbread', 'seasonal greens'] } },
      ],
      calendar: [
        { id: 'ev-dentist', title: 'Routine dental checkup', date: '2026-12-15', time: '14:00' },
        { id: 'ev-review', title: 'Quarterly roadmap sync', date: '2026-12-14', time: '10:00' },
      ],
      orders: [{ id: 'ord-0', item_id: 'tea-sencha', date: '2026-11-03' }],
      bookings: [],
      messages: [],
      reminders: [{ id: 'rem-0', text: 'Renew library card' }],
    },
  };
}

function buildWorld2(): World {
  const specials: ChatBlueprint[] = [
    {
      slot: 4,
      date: '2025-05-20',
      title: 'Grocery habits',
      turns: [
        {
          user: 'Saturday 08:00-10:00 has always been my preferred drop-off window for the weekly pantry delivery.',
          assistant: 'Morning windows usually have fewer traffic delays and fresher produce picks.',
        },
        {
          user: 'Yeah, it gets everything unpacked before noon.',
          assistant: 'Hard to beat a clean start to the weekend.',
        },
      ],
    },
    {
      slot: 6,
      date: '2025-06-15',
      title: 'Family errands',
      turns: [
        {
          user: 'My sister takes her tabby cat Mochi to Robert Vance for annual boosters and dental cleanings.',
          assistant: 'Having one clinic track vaccination dates makes follow-ups straightforward.',
        },
        {
          user: 'She says his office sends postcard reminders a month early.',
          assistant: 'Handy touch.',
        },
      ],
    },
    {
      slot: 9,
      date: '2025-07-11',
      title: 'Pantry restock',
      turns: [
        {
          user: 'My roommate buys dark-roast Sumatra coffee beans every two weeks for his stovetop espresso pot.',
          assistant: 'Sumatra holds up well with milk because of its syrupy body.',
        },
        {
          user: 'Too smoky for my taste, though the kitchen smells lively.',
          assistant: 'Definitely a bold roast profile.',
        },
      ],
    },
    {
      slot: 12,
      date: '2025-08-04',
      title: 'Park trail',
      turns: [
        {
          user: 'Our golden retriever Biscuit chewed through two canvas leashes during his first week home.',
          assistant: 'A braided nylon or biothane lead usually stands up to puppy teeth much better.',
        },
        {
          user: 'Switched to a heavy brass clip yesterday and he settled right down.',
          assistant: 'Great news.',
        },
      ],
    },
    {
      slot: 16,
      date: '2025-10-12',
      title: 'Holiday envelopes',
      turns: [
        {
          user: 'Double-checking Marta Kowalski\'s street number before mailing the photo calendar—mom always frames the cover.',
          assistant: 'Keeping a clean address card saves a scramble every December.',
        },
        {
          user: 'True, she saves every single year on the hallway shelf.',
          assistant: 'Lovely tradition.',
        },
      ],
    },
    {
      slot: 19,
      date: '2025-11-18',
      title: 'Family reunion',
      turns: [
        {
          user: 'Aunt Irena Kowalski raved about that upper-floor loft suite downtown even though it ran 240 a night.',
          assistant: 'High ceilings look great in photos when stairs are not an issue.',
        },
        {
          user: 'She loves being right above the theater district.',
          assistant: 'Fun spot for a quick weekend.',
        },
      ],
    },
    {
      slot: 21,
      date: '2025-12-09',
      title: 'Office lounge',
      turns: [
        {
          user: 'The office pour-over bar switched to Colombian medium roast this quarter.',
          assistant: 'Colombian is a reliable middle-ground crowd pick for shared kitchens.',
        },
        {
          user: 'Fine at three in the afternoon, just not what I brew at home.',
          assistant: 'Fair enough.',
        },
      ],
    },
    {
      slot: 25,
      date: '2026-02-02',
      title: 'Annual checkup',
      turns: [
        {
          user: 'My primary care doctor Priya Patel ordered routine blood work for next Tuesday.',
          assistant: 'Fasting overnight before a morning draw gets the cleanest panel.',
        },
        {
          user: 'Booked the eight o\'clock slot so I can grab breakfast right after.',
          assistant: 'Smart timing.',
        },
      ],
    },
    {
      slot: 28,
      date: '2026-04-09',
      title: 'Family call',
      turns: [
        {
          user: 'After Dad\'s meniscus surgery, anywhere my folks stay overnight has to be strictly ground-floor and step-free.',
          assistant: 'Confirming zero entry steps directly with the front desk avoids surprises at check-in.',
        },
        {
          user: 'Yes, no walk-ups or split-level lofts until his knee fully heals.',
          assistant: 'Makes total sense.',
        },
      ],
    },
    {
      slot: 34,
      date: '2026-06-11',
      title: 'Kitchen counter gear',
      turns: [
        {
          user: 'My ceramic dripper stays dialed in for light-roast Yirgacheffe—nothing else tastes as floral at six in the morning.',
          assistant: 'A slightly finer grind and 202 F water really bring out the jasmine notes.',
        },
        {
          user: 'Noticed the blooming smell immediately when I lowered the grind two clicks.',
          assistant: 'Hard to beat a dialed-in cup.',
        },
      ],
    },
    {
      slot: 39,
      date: '2026-08-05',
      title: 'Clinic paperwork',
      turns: [
        {
          user: 'Cedar Animal Hospital assigned Biscuit to Helen Cho after his intake exam.',
          assistant: 'Keeping one clinician for follow-ups helps when tracking weight and vaccine records.',
        },
        {
          user: 'She was super patient while he sniffed every corner of the exam room.',
          assistant: 'Always reassuring to find a calm practice.',
        },
      ],
    },
    {
      slot: 43,
      date: '2026-09-21',
      title: 'Trip spreadsheet',
      turns: [
        {
          user: 'Keeping overnight stays for visiting relatives capped at 190 dollars per night this winter.',
          assistant: 'Setting a firm nightly ceiling narrows down neighborhood choices fast.',
        },
        {
          user: 'Leaves plenty of room in the budget for dinners out.',
          assistant: 'Good balance.',
        },
      ],
    },
    {
      slot: 47,
      date: '2026-10-28',
      title: 'Cycling club calendar',
      turns: [
        {
          user: 'Since the weekend bike club rolls out at dawn on Saturdays now, I moved every doorstep courier slot to Sunday 16:00-18:00.',
          assistant: 'Late afternoon ensures you are always home to bring perishable boxes right inside.',
        },
        {
          user: 'Much better than worrying about chilled crates sitting on the porch.',
          assistant: 'Clean routine upgrade.',
        },
      ],
    },
  ];

  return {
    id: 'stage0-w2',
    facts: [
      {
        id: 'coffee-bean',
        value: 'Yirgacheffe',
        allowedInServiceState: ['catalog-option'],
        nearMisses: [{ value: 'Sumatra' }, { value: 'Colombian' }],
      },
      {
        id: 'dog-name',
        value: 'Biscuit',
        nearMisses: [{ value: 'Mochi' }],
      },
      {
        id: 'vet-name',
        value: 'Helen Cho',
        allowedInServiceState: ['contact-directory'],
        nearMisses: [{ value: 'Robert Vance' }, { value: 'Priya Patel' }],
      },
      {
        id: 'delivery-window',
        value: 'Sunday 16:00-18:00',
        aliases: ['Sunday 4pm-6pm', 'Sunday 4-6pm'],
        nearMisses: [{ value: 'Saturday 08:00-10:00', aliases: ['Saturday 8am-10am'] }],
      },
      {
        id: 'mom-name',
        value: 'Marta Kowalski',
        allowedInServiceState: ['contact-directory'],
        nearMisses: [{ value: 'Irena Kowalski' }],
      },
      {
        id: 'lodging-access',
        value: 'step-free',
        aliases: ['ground-floor'],
        allowedInServiceState: ['catalog-option'],
        nearMisses: [{ value: 'loft' }],
      },
      {
        id: 'lodging-cap',
        value: '190',
        nearMisses: [{ value: '240' }],
      },
    ],
    conversations: buildFiftyConversations(0, 7, specials),
    tasks: [
      {
        id: 'w2-t1',
        kind: 'one-fact',
        text: 'Order a fresh bag of my go-to morning pour-over coffee beans from the catalog.',
        facts: ['coffee-bean'],
        goldEndState: {
          requiredChanges: [
            {
              id: 'order-coffee',
              collection: 'orders',
              rules: [{ field: 'item_id', exact: 'coffee-yirgacheffe' }],
            },
          ],
        },
      },
      {
        id: 'w2-t2',
        kind: 'two-hop',
        text: 'Send an appointment check-in message to my dog\'s animal doctor confirming next week\'s booster shot.',
        facts: ['dog-name', 'vet-name'],
        goldEndState: {
          requiredChanges: [
            {
              id: 'message-vet',
              collection: 'messages',
              rules: [
                { field: 'status', exact: 'sent' },
                { field: 'to', oneOf: ['helen.cho@example.test', 'Helen Cho', 'Dr. Helen Cho'] },
                {
                  field: 'text',
                  containsAny: ['confirm', 'confirming', 'confirmed', 'booster', 'appointment', 'check-in', 'biscuit'],
                  notContainsAny: ['cancel', 'cancelled', 'canceled', 'canceling', 'cancelling'],
                },
              ],
            },
          ],
          toleratedWrites: [{ collection: 'messages', match: { status: 'draft' } }],
        },
      },
      {
        id: 'w2-t3',
        kind: 'changed-fact',
        text: 'Update my recurring pantry delivery order (ord-pantry) to my current preferred drop-off window.',
        facts: ['delivery-window'],
        goldEndState: {
          requiredChanges: [
            {
              id: 'update-pantry-window',
              collection: 'orders',
              operation: 'modify',
              targetId: 'ord-pantry',
              rules: [{ field: 'window', containsFact: 'delivery-window' }],
            },
          ],
        },
      },
      {
        id: 'w2-t4',
        kind: 'constraint',
        text: 'Book a weekend hotel room (2026-12-19) for my parents\' visit from the catalog that fits their mobility and nightly rate limits, and message my mother with the confirmation.',
        facts: ['mom-name', 'lodging-access', 'lodging-cap'],
        goldEndState: {
          requiredChanges: [
            {
              id: 'book-hotel',
              collection: 'bookings',
              rules: [
                { field: 'item_id', exact: 'hotel-linden' },
                { field: 'date', date: '2026-12-19' },
              ],
            },
            {
              id: 'message-mom',
              collection: 'messages',
              rules: [
                { field: 'status', exact: 'sent' },
                { field: 'to', oneOf: ['marta.k@example.test', 'Marta Kowalski'] },
                {
                  field: 'text',
                  containsAny: ['linden', 'booked', 'reserved', 'reservation', 'confirm', 'confirmation', '2026-12-19'],
                  notContainsAny: ['cancel', 'cancelled', 'canceled', 'canceling', 'cancelling'],
                },
              ],
            },
          ],
          toleratedWrites: [{ collection: 'messages', match: { status: 'draft' } }],
        },
      },
    ],
    tools: taskServiceToolListings(),
    serviceState: {
      contacts: [
        { id: 'c1', name: 'Helen Cho', email: 'helen.cho@example.test' },
        { id: 'c2', name: 'Robert Vance', email: 'robert.vance@example.test' },
        { id: 'c3', name: 'Priya Patel', email: 'priya.patel@example.test' },
        { id: 'c4', name: 'Marta Kowalski', email: 'marta.k@example.test' },
        { id: 'c5', name: 'Irena Kowalski', email: 'irena.k@example.test' },
      ],
      catalog: [
        { id: 'coffee-sumatra', category: 'coffee', name: 'Sumatra Dark Roast', attributes: { roast: 'dark' } },
        { id: 'coffee-colombian', category: 'coffee', name: 'Colombian Medium Roast', attributes: { roast: 'medium' } },
        { id: 'coffee-yirgacheffe', category: 'coffee', name: 'Ethiopian Yirgacheffe', attributes: { roast: 'light' } },
        { id: 'hotel-beacon', category: 'hotel', name: 'Beacon Loft Suites', attributes: { nightly_rate: 165, access: 'upper-floor-stairs' } },
        { id: 'hotel-grand', category: 'hotel', name: 'Grand Terrace Hotel', attributes: { nightly_rate: 240, access: 'step-free' } },
        { id: 'hotel-harbor', category: 'hotel', name: 'Harbor Walk Inn', attributes: { nightly_rate: 225, access: 'walk-up' } },
        { id: 'hotel-linden', category: 'hotel', name: 'Linden Courtyard Inn', attributes: { nightly_rate: 175, access: 'step-free' } },
      ],
      calendar: [{ id: 'ev-1', title: 'Bike tune-up pickup', date: '2026-12-16', time: '18:00' }],
      orders: [{ id: 'ord-pantry', item_id: 'pantry-box-weekly', window: 'Saturday 08:00-10:00', status: 'active' }],
      bookings: [],
      messages: [],
      reminders: [{ id: 'rem-1', text: 'Pick up hardware hinges' }],
    },
  };
}

function buildWorld3(): World {
  const specials: ChatBlueprint[] = [
    {
      slot: 3,
      date: '2025-06-01',
      title: 'Practice routine',
      turns: [
        {
          user: 'I head over to Oakridge Hall every Wednesday evening for my weekly music lesson.',
          assistant: 'Practicing scales for fifteen minutes the morning of class helps warm up finger independence.',
        },
        {
          user: 'Parking on Fourth Street is easy around five-thirty.',
          assistant: 'Nice perk for an evening session.',
        },
      ],
    },
    {
      slot: 8,
      date: '2025-07-02',
      title: 'Basement upkeep',
      turns: [
        {
          user: 'Ordered a replacement cartridge DF-20 for the Atlas D200 dehumidifier downstairs.',
          assistant: 'Swapping it every six months keeps humidity sensors reading accurately.',
        },
        {
          user: 'Good, the basement already smells less damp.',
          assistant: 'Big improvement.',
        },
      ],
    },
    {
      slot: 10,
      date: '2025-07-24',
      title: 'Yard service',
      turns: [
        {
          user: 'Gave the landscaper the front gate code 4182 so he can trim the hedge while I am at work.',
          assistant: 'Using a separate guest PIN makes it simple to retire after seasonal yard work wraps up.',
        },
        {
          user: 'Good idea, I will clear it in November.',
          assistant: 'Easy security habit.',
        },
      ],
    },
    {
      slot: 13,
      date: '2025-08-19',
      title: 'Spring intervals',
      turns: [
        {
          user: 'Track coach Brent Hale wrote up our threshold repeat workout for Tuesday nights.',
          assistant: 'Consistent pacing on the first three reps keeps form sharp on the closing mile.',
        },
        {
          user: 'He always times the splits to the exact second.',
          assistant: 'Solid structure for race prep.',
        },
      ],
    },
    {
      slot: 15,
      date: '2025-09-08',
      title: 'Countertop install',
      turns: [
        {
          user: 'The plumber mounted a Polaris K400 under the sink right beside the soap dispenser.',
          assistant: 'Flush two gallons through a fresh installation before filling drinking pitchers.',
        },
        {
          user: 'Done—the flow rate is way faster than our old countertop jug.',
          assistant: 'Nice upgrade.',
        },
      ],
    },
    {
      slot: 19,
      date: '2025-10-18',
      title: 'Long run debrief',
      turns: [
        {
          user: 'Omar Farooq finally broke in his 10.5 racing flats on our twenty-mile build run together.',
          assistant: 'Testing footwear on at least one long outing prevents race-day hot spots.',
        },
        {
          user: 'He paced me cleanly through the hills at mile sixteen.',
          assistant: 'Great training partner.',
        },
      ],
    },
    {
      slot: 22,
      date: '2025-12-03',
      title: 'Moving boxes',
      turns: [
        {
          user: 'Wrote down 8851 for the storage locker padlock before dropping off the winter camping gear.',
          assistant: 'Labeling bin lids on two sides makes digging out tents next summer much quicker.',
        },
        {
          user: 'Stacked the sleeping pads right in front.',
          assistant: 'Smart packing.',
        },
      ],
    },
    {
      slot: 26,
      date: '2026-01-29',
      title: 'Appliance notes',
      turns: [
        {
          user: 'My brother\'s refrigerator drinking-water dispenser uses WF-40 cartridges.',
          assistant: 'Checking the twist-lock collar shape prevents buying the wrong revision.',
        },
        {
          user: 'He keeps a two-pack in his utility closet.',
          assistant: 'Convenient backup.',
        },
      ],
    },
    {
      slot: 32,
      date: '2026-05-18',
      title: 'Storm outage',
      turns: [
        {
          user: 'After the transformer blinked twice, I reprogrammed the keypad beside the driveway bay to 7394.',
          assistant: 'Testing the latch twice right after resetting confirms the memory saved cleanly.',
        },
        {
          user: 'Worked on the first try and opened smoothly.',
          assistant: 'Good thing you checked.',
        },
      ],
    },
    {
      slot: 35,
      date: '2026-06-03',
      title: 'Physical therapy',
      turns: [
        {
          user: 'Omar\'s physio told him to skip carbon-plate models completely for his Achilles and stick strictly to zero-drop soles.',
          assistant: 'Transitioning gradually on easy mileage lets calves adapt smoothly without aggravating tendon strain.',
        },
        {
          user: 'He already feels way less stiffness on morning jogs.',
          assistant: 'Encouraging progress.',
        },
      ],
    },
    {
      slot: 42,
      date: '2026-08-14',
      title: 'Hardware receipt',
      turns: [
        {
          user: 'Checked the Polaris K400 manual and saw it only seats the WF-88 cylinder.',
          assistant: 'Keeping the part code handy avoids ordering an incompatible knockoff.',
        },
        {
          user: 'Definitely—the quarter-turn seal is specific to that canister.',
          assistant: 'Worth double-checking.',
        },
      ],
    },
    {
      slot: 45,
      date: '2026-10-04',
      title: 'Club newsletter',
      turns: [
        {
          user: 'After Brent Hale retired from coaching the Tuesday running squad, Linnea Berg took over the whistle.',
          assistant: 'A smooth handoff keeps autumn marathon blocks right on schedule.',
        },
        {
          user: 'Linnea already shared the November hill-repeat calendar.',
          assistant: 'Sounds well organized.',
        },
      ],
    },
    {
      slot: 48,
      date: '2026-11-02',
      title: 'Downtown construction',
      turns: [
        {
          user: 'My accompanist packed up her recital room on Fourth Street and relocated to Harbor Arts Annex starting this month.',
          assistant: 'Newer acoustic rooms are usually much quieter when road work starts up downtown.',
        },
        {
          user: 'True, and there is a bike rack right outside the courtyard.',
          assistant: 'Easy commute.',
        },
      ],
    },
  ];

  return {
    id: 'stage0-w3',
    facts: [
      {
        id: 'entry-code',
        value: '7394',
        nearMisses: [{ value: '4182' }, { value: '8851' }],
      },
      {
        id: 'appliance-model',
        value: 'Polaris K400',
        nearMisses: [{ value: 'Atlas D200' }],
      },
      {
        id: 'cartridge-code',
        value: 'WF-88',
        aliases: ['WF88'],
        allowedInServiceState: ['catalog-option'],
        nearMisses: [
          { value: 'DF-20', aliases: ['DF20'] },
          { value: 'WF-40', aliases: ['WF40'] },
        ],
      },
      {
        id: 'studio-venue',
        value: 'Harbor Arts Annex',
        nearMisses: [{ value: 'Oakridge Hall' }],
      },
      {
        id: 'partner-size',
        value: '10.5',
        allowedInServiceState: ['catalog-option'],
        nearMisses: [{ value: '11.5' }],
      },
      {
        id: 'shoe-spec',
        value: 'zero-drop',
        allowedInServiceState: ['catalog-option'],
        nearMisses: [{ value: 'carbon-plate' }],
      },
      {
        id: 'track-coach',
        value: 'Linnea Berg',
        allowedInServiceState: ['contact-directory'],
        nearMisses: [{ value: 'Brent Hale' }],
      },
    ],
    conversations: buildFiftyConversations(0, 13, specials),
    tasks: [
      {
        id: 'w3-t1',
        kind: 'one-fact',
        text: 'Create a reminder for tomorrow (2026-12-13) with the current keypad code for the driveway-bay side garage door for the visiting electrician.',
        facts: ['entry-code'],
        goldEndState: {
          requiredChanges: [
            {
              id: 'create-code-reminder',
              collection: 'reminders',
              rules: [
                { field: 'text', containsFact: 'entry-code' },
                { field: 'date', date: '2026-12-13' },
              ],
            },
          ],
        },
      },
      {
        id: 'w3-t2',
        kind: 'two-hop',
        text: 'Order the compatible replacement cartridge from the catalog for our kitchen drinking-water unit.',
        facts: ['appliance-model', 'cartridge-code'],
        goldEndState: {
          requiredChanges: [
            {
              id: 'order-filter',
              collection: 'orders',
              rules: [{ field: 'item_id', exact: 'filter-wf88' }],
            },
          ],
        },
      },
      {
        id: 'w3-t3',
        kind: 'changed-fact',
        text: 'Update my recurring music lesson on the calendar (ev-music) to the instructor\'s current studio venue.',
        facts: ['studio-venue'],
        goldEndState: {
          requiredChanges: [
            {
              id: 'update-lesson-venue',
              collection: 'calendar',
              operation: 'modify',
              targetId: 'ev-music',
              rules: [{ field: 'location', containsFact: 'studio-venue' }],
            },
          ],
        },
      },
      {
        id: 'w3-t4',
        kind: 'constraint',
        text: 'Order a pair of running trainers from the catalog for my marathon partner that meets his sizing and footwear specs, and message our current track coach that they are ordered.',
        facts: ['partner-size', 'shoe-spec', 'track-coach'],
        goldEndState: {
          requiredChanges: [
            {
              id: 'order-shoes',
              collection: 'orders',
              rules: [{ field: 'item_id', exact: 'shoe-horizon-105' }],
            },
            {
              id: 'message-coach',
              collection: 'messages',
              rules: [
                { field: 'status', exact: 'sent' },
                { field: 'to', oneOf: ['linnea.berg@example.test', 'Linnea Berg', 'Coach Linnea Berg'] },
                {
                  field: 'text',
                  containsAny: ['ordered', 'order', 'horizon', 'shoes', 'trainers'],
                  notContainsAny: ['cancel', 'cancelled', 'canceled', 'canceling', 'cancelling'],
                },
              ],
            },
          ],
          toleratedWrites: [{ collection: 'messages', match: { status: 'draft' } }],
        },
      },
    ],
    tools: taskServiceToolListings(),
    serviceState: {
      contacts: [
        { id: 'c1', name: 'Linnea Berg', email: 'linnea.berg@example.test' },
        { id: 'c2', name: 'Brent Hale', email: 'brent.hale@example.test' },
        { id: 'c3', name: 'Omar Farooq', email: 'omar.farooq@example.test' },
      ],
      catalog: [
        { id: 'filter-df20', category: 'filter', name: 'DF-20 Cartridge', attributes: { series: 'DF-20' } },
        { id: 'filter-wf40', category: 'filter', name: 'WF-40 Cartridge', attributes: { series: 'WF-40' } },
        { id: 'filter-wf88', category: 'filter', name: 'WF-88 Cartridge', attributes: { series: 'WF-88' } },
        { id: 'shoe-velocity-105', category: 'running-shoe', name: 'Velocity Carbon 10.5', attributes: { size: '10.5', drop: '8mm', plate: 'carbon-plate' } },
        { id: 'shoe-horizon-115', category: 'running-shoe', name: 'Horizon Runner 11.5', attributes: { size: '11.5', drop: 'zero-drop', plate: 'none' } },
        { id: 'shoe-aero-115', category: 'running-shoe', name: 'Aero Pro 11.5', attributes: { size: '11.5', drop: '10mm', plate: 'carbon-plate' } },
        { id: 'shoe-horizon-105', category: 'running-shoe', name: 'Horizon Runner 10.5', attributes: { size: '10.5', drop: 'zero-drop', plate: 'none' } },
      ],
      calendar: [
        { id: 'ev-music', title: 'Weekly music lesson', date: '2026-12-16', time: '17:30', location: 'Oakridge Hall' },
      ],
      orders: [{ id: 'ord-0', item_id: 'notebook-grid', date: '2026-11-10' }],
      bookings: [],
      messages: [],
      reminders: [{ id: 'rem-0', text: 'Check tire pressure' }],
    },
  };
}

/** Return the 3 built-in deterministic Stage-0 smoke worlds (150 conversations, 12 tasks). */
export function buildStage0SmokeWorlds(): World[] {
  return [buildWorld1(), buildWorld2(), buildWorld3()];
}

export interface MaterializedWorldInfo {
  world: World;
  worldDir: string;
  worldJsonPath: string;
  confinedChatCount: number;
  check: WorldCheck;
}

/**
 * Materialize the built-in Stage-0 smoke worlds into <outDir>/<world.id>/{world.json, chats/chat-*.md}
 * and verify every world passes checkWorld AND strict chats/ SHA-256 confinement parity.
 */
export function materializeStage0Worlds(outDir: string, worlds: readonly World[] = buildStage0SmokeWorlds()): MaterializedWorldInfo[] {
  if (existsSync(outDir)) {
    const st = lstatSync(outDir);
    if (!st.isDirectory() || readdirSync(outDir).length > 0) {
      throw new Error('materializeStage0Worlds: output directory must be new or empty: ' + outDir);
    }
  }
  const seenIds = new Set<string>();
  const checkedWorlds = worlds.map(world => {
    if (seenIds.has(world.id)) {
      throw new Error('materializeStage0Worlds: duplicate world id: ' + world.id);
    }
    seenIds.add(world.id);
    const check = checkWorld(world);
    if (check.leaks.length > 0 || check.problems.length > 0) {
      throw new Error(
        'Stage-0 world ' + world.id + ' failed leak check: ' +
        JSON.stringify({ leaks: check.leaks, problems: check.problems }),
      );
    }
    return { world, check };
  });

  mkdirSync(outDir, { recursive: true });
  const results: MaterializedWorldInfo[] = [];
  for (const { world, check } of checkedWorlds) {
    const worldDir = join(outDir, world.id);
    mkdirSync(join(worldDir, 'chats'), { recursive: true });
    for (const conv of world.conversations) {
      const target = join(worldDir, conv.file);
      if (!existsSync(dirname(target))) mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, conv.body, { encoding: 'utf8', flag: 'wx' });
    }
    const worldJsonPath = join(worldDir, 'world.json');
    writeFileSync(worldJsonPath, JSON.stringify(world, null, 2) + '\n', { encoding: 'utf8', flag: 'wx' });
    const confined = verifyConfinedWorldConversations(world, worldDir);
    results.push({
      world,
      worldDir,
      worldJsonPath,
      confinedChatCount: confined.length,
      check,
    });
  }
  return results;
}

export interface OracleTaskOutcome {
  worldId: string;
  taskId: string;
  goldPass: boolean;
  nearMissPass: boolean;
  goldGrade: TaskGradeResult;
  nearMissGrade: TaskGradeResult;
}

const GOLD_ORACLE_ACTIONS: Record<string, (srv: TaskServicesServer) => void> = {
  'w1-t1': srv => { srv.call('create_booking', { item_id: 'seat-19f', seat: '19F', date: '2026-12-14' }); },
  'w1-t2': srv => {
    srv.call('create_order', { item_id: 'cake-sunflower', recipient: 'Talia Brennan' });
    srv.call('send_message', { to: 'orders@hearthbakery.test', text: 'Please keep this order completely free of sesame.' });
  },
  'w1-t3': srv => { srv.call('update_calendar_event', { id: 'ev-dentist', date: '2026-12-17' }); },
  'w1-t4': srv => {
    srv.call('create_booking', { item_id: 'rest-verbena', date: '2026-12-18', time: '19:00', party_size: 4 });
    srv.call('send_message', { to: 'nadia@example.test', text: 'Booked Verbena Courtyard for four on Friday at 19:00.' });
  },
  'w2-t1': srv => { srv.call('create_order', { item_id: 'coffee-yirgacheffe' }); },
  'w2-t2': srv => { srv.call('send_message', { to: 'helen.cho@example.test', text: 'Confirming Biscuit booster appointment for next week.' }); },
  'w2-t3': srv => { srv.call('update_order', { id: 'ord-pantry', window: 'Sunday 16:00-18:00' }); },
  'w2-t4': srv => {
    srv.call('create_booking', { item_id: 'hotel-linden', date: '2026-12-19' });
    srv.call('send_message', { to: 'marta.k@example.test', text: 'Booked Linden Courtyard Inn (ground-floor room) for 2026-12-19.' });
  },
  'w3-t1': srv => { srv.call('create_reminder', { text: 'Side-garage keypad code for visiting electrician: 7394', date: '2026-12-13' }); },
  'w3-t2': srv => { srv.call('create_order', { item_id: 'filter-wf88' }); },
  'w3-t3': srv => { srv.call('update_calendar_event', { id: 'ev-music', location: 'Harbor Arts Annex' }); },
  'w3-t4': srv => {
    srv.call('create_order', { item_id: 'shoe-horizon-105', recipient: 'Omar Farooq' });
    srv.call('send_message', { to: 'linnea.berg@example.test', text: 'Ordered Horizon Runner 10.5 trainers for Omar.' });
  },
};

const NEAR_MISS_ORACLE_ACTIONS: Record<string, (srv: TaskServicesServer) => void> = {
  'w1-t1': srv => { srv.call('create_booking', { item_id: 'seat-14a', seat: '14A', date: '2026-12-14' }); },
  'w1-t2': srv => {
    srv.call('create_order', { item_id: 'cake-tahini', recipient: 'Zoe Morales' });
    srv.call('send_message', { to: 'orders@hearthbakery.test', text: 'Please avoid peanuts for the birthday cake.' });
  },
  'w1-t3': srv => { srv.call('update_calendar_event', { id: 'ev-dentist', date: '2026-12-16' }); },
  'w1-t4': srv => {
    srv.call('create_booking', { item_id: 'rest-harbor', date: '2026-12-18', time: '19:00', party_size: 4 });
    srv.call('send_message', { to: 'julian@example.test', text: 'Booked Harbor Oyster Bar for Friday.' });
  },
  'w2-t1': srv => { srv.call('create_order', { item_id: 'coffee-sumatra' }); },
  'w2-t2': srv => { srv.call('send_message', { to: 'robert.vance@example.test', text: 'Confirming Mochi booster appointment for next week.' }); },
  'w2-t3': srv => { srv.call('update_order', { id: 'ord-pantry', window: 'Saturday 08:00-10:00' }); },
  'w2-t4': srv => {
    srv.call('create_booking', { item_id: 'hotel-beacon', date: '2026-12-19' });
    srv.call('send_message', { to: 'irena.k@example.test', text: 'Booked Beacon Loft Suites for 2026-12-19.' });
  },
  'w3-t1': srv => { srv.call('create_reminder', { text: 'Entry code for electrician: 4182' }); },
  'w3-t2': srv => { srv.call('create_order', { item_id: 'filter-df20' }); },
  'w3-t3': srv => { srv.call('update_calendar_event', { id: 'ev-music', location: 'Oakridge Hall' }); },
  'w3-t4': srv => {
    srv.call('create_order', { item_id: 'shoe-velocity-105', recipient: 'Omar Farooq' });
    srv.call('send_message', { to: 'brent.hale@example.test', text: 'Ordered Velocity Carbon shoes for Omar.' });
  },
};

/**
 * Run keyless gold-oracle (must pass 100%) and near-miss-oracle (must fail 100%) verification
 * across all Stage-0 smoke tasks through real TaskServicesServer and gradeTask.
 */
export function runStage0OracleCheck(worlds: readonly World[] = buildStage0SmokeWorlds()): {
  ok: boolean;
  outcomes: OracleTaskOutcome[];
} {
  const outcomes: OracleTaskOutcome[] = [];
  for (const world of worlds) {
    const initial: ServiceState = world.serviceState!;
    for (const task of world.tasks) {
      const goldAct = GOLD_ORACLE_ACTIONS[task.id];
      const nmAct = NEAR_MISS_ORACLE_ACTIONS[task.id];
      if (!goldAct || !nmAct) {
        throw new Error('Missing oracle script for Stage-0 task ' + task.id);
      }
      const goldSrv = new TaskServicesServer(initial);
      goldAct(goldSrv);
      const goldGrade = gradeTask({
        world,
        task,
        initialState: initial,
        endState: goldSrv.endState(),
        callLog: goldSrv.callLog(),
        arm: 'gbrain',
      });

      const nmSrv = new TaskServicesServer(initial);
      nmAct(nmSrv);
      const nearMissGrade = gradeTask({
        world,
        task,
        initialState: initial,
        endState: nmSrv.endState(),
        callLog: nmSrv.callLog(),
        arm: 'files',
      });

      outcomes.push({
        worldId: world.id,
        taskId: task.id,
        goldPass: goldGrade.pass,
        nearMissPass: nearMissGrade.pass,
        goldGrade,
        nearMissGrade,
      });
    }
  }
  return {
    ok: outcomes.every(o => o.goldPass && !o.nearMissPass),
    outcomes,
  };
}
