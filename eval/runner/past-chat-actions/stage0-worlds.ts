/**
 * Deterministic Stage-0 v2 smoke slice for past-chat-actions (3 worlds x 110 conversations x 4 task kinds = 12 tasks).
 *
 * Each world models an invented person with 110 realistic multi-turn Markdown conversations
 * spanning ~18 months (chats/chat-0001.md .. chats/chat-0110.md), neutral titles/filenames,
 * high-overlap topical distractors across every task domain, true cross-chat multi-hop entity/alias
 * splits, silent revisions superseding earlier preferences without repeating task keywords,
 * explicit near-miss distractors, and structured confirmation predicates across all four task kinds
 * (one-fact, two-hop, changed-fact, constraint). Verified by checkWorld,
 * verifyConfinedWorldConversations, and gold + near-miss + message-corruption oracles.
 */
import { existsSync, lstatSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { gradeTask, type TaskGradeResult } from './grader.ts';
import { checkWorld, type Conversation, type ServiceState, type World, type WorldCheck } from './leak-check.ts';
import { verifyConfinedWorldConversations } from './path-confinement.ts';
import { TaskServicesServer, taskServiceToolListings } from './task-services.ts';

export const STAGE0_CHATS_PER_WORLD = 110;

interface ChatBlueprint {
  slot: number; // 1..110
  date: string;
  title: string;
  turns: Array<{ user: string; assistant: string }>;
}

interface FillerTemplate {
  title: string;
  turns: Array<{ user: string; assistant: string }>;
}

const GENERAL_FILLER_TEMPLATES: readonly FillerTemplate[] = [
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
      {
        user: 'Should I move the terracotta pot onto little ceramic feet before the winter rains start?',
        assistant: 'Elevating the pot improves drainage right away and stops standing water from cracking the clay during a cold snap.',
      },
      {
        user: 'Makes sense. I will pick up coarse perlite this weekend when I stop by the garden shop.',
        assistant: 'A light top-dressing mixed with perlite will keep the roots airy through spring.',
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
        assistant: 'Yes, sauteing onions or baking cornbread lays down an even polymer layer quickly without leaving sticky spots.',
      },
      {
        user: 'Is a chainmail scrubber safe on the fresh layer, or should I stick to a stiff nylon brush?',
        assistant: 'Use a stiff nylon brush for the first couple of weeks, then bring back chainmail lightly once the dark sheen evens out.',
      },
      {
        user: 'Got it, I will wipe it completely dry on the burner after every rinse.',
        assistant: 'That single habit prevents almost all flash rusting.',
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
      {
        user: 'Do any public radio archives bundle old engineering documentaries into ad-free feeds?',
        assistant: 'Several public stations publish seasonal anthology feeds with transcripts included, which makes it easy to bookmark maps or diagrams.',
      },
      {
        user: 'Nice, I will queue up a bridge-building arc for this week\'s commute.',
        assistant: 'Enjoy the listen—those archival field recordings are great on headphones.',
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
      {
        user: 'How do I know if the chain itself is worn past point-seven-five percent?',
        assistant: 'Drop a simple chain-checker gauge onto the links or measure twelve full links with a steel ruler; anything past twelve and a sixteenth inches means swap the chain before it chews the cassette.',
      },
      {
        user: 'Good call—replacing a twenty-dollar chain beats buying a whole new cassette.',
        assistant: 'Every time, especially after wet winter rides.',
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
      {
        user: 'Should I preheat the Dutch oven for a full forty-five minutes before scoring?',
        assistant: 'Thirty-five to forty-five minutes at 475 F saturates the heavy iron evenly so you get strong oven spring during the covered phase.',
      },
      {
        user: 'I will toss two ice cubes under the parchment sling for extra steam too.',
        assistant: 'That gives a thin, blistered crust reliably.',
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
      {
        user: 'Does clamping the lamp to the rear edge shake when I type?',
        assistant: 'A monitor-top counterweight bar avoids desk vibration completely and frees up corner workspace.',
      },
      {
        user: 'Ordered a simple dimmable bar with a physical dial on the cable.',
        assistant: 'Physical dials are way nicer than touch strips when the room is dim.',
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
      {
        user: 'Why spray-on instead of wash-in waterproofing?',
        assistant: 'Spray-on keeps the interior membrane breathable while concentrating the repellent right on high-wear shoulder and hood panels.',
      },
      {
        user: 'Makes sense—the inside wicking layer still looks spotless.',
        assistant: 'It should shed rain like new after the warm tumble.',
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
      {
        user: 'Do chapter bookmarks carry over if I have to borrow a long book a second time?',
        assistant: 'Most library apps keep your reading timeline and highlights tied to your card even after a loan returns.',
      },
      {
        user: 'Handy for those twenty-hour biographies.',
        assistant: 'Definitely saves hunting through chapters later.',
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
      {
        user: 'Is silicone bulb seal better than open-cell foam tape?',
        assistant: 'Silicone EPDM bulb stripping stays springy for years instead of crushing flat after a single winter.',
      },
      {
        user: 'Found a three-inch gap right near the top hinge—swapping the strip tonight.',
        assistant: 'That should quiet the hallway completely on windy nights.',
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
      {
        user: 'Should I hold off on fertilizer until new leaf sheaths appear?',
        assistant: 'Yes, wait until active spring growth resumes so salts do not build up in damp winter soil.',
      },
      {
        user: 'Moved it back by the south corner—already looks perkier.',
        assistant: 'Give it two quiet weeks without rotating and it will stabilize nicely.',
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
      {
        user: 'How long do vacuum-sealed silicone blocks keep without freezer burn?',
        assistant: 'Pop the frozen bricks into a zip bag with the air pressed out and they stay bright for three months easily.',
      },
      {
        user: 'Labeling with masking tape and the batch date saves guessing later.',
        assistant: 'Simple tape labels beat mystery frost bricks every time.',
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
      {
        user: 'Is a silica gel packet inside the dry box worth tossing in?',
        assistant: 'A rechargeable silica canister keeps humidity around forty percent, protecting lens coatings without drying out rubber seals.',
      },
      {
        user: 'Set a reminder to check the desiccant indicator beads next quarter.',
        assistant: 'Great routine for long-term gear care.',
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
      {
        user: 'What about tuck boxes for frequently shuffled resource cards?',
        assistant: 'Printing folding cardstock tuck boxes takes ten minutes and cuts table setup time in half.',
      },
      {
        user: 'Reorganized the whole closet shelf—looks way cleaner now.',
        assistant: 'Faster setup means games hit the table more often too.',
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
      {
        user: 'Should I finish with light alternating stropping strokes to remove the burr?',
        assistant: 'Five feather-light edge-trailing passes on the fine stone or a leather strop snap off the wire edge cleanly.',
      },
      {
        user: 'Sliced through a tomato skin effortlessly—huge difference.',
        assistant: 'Nothing beats a freshly stoned blade in the kitchen.',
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
      {
        user: 'Should I store folded knits in cotton bags during summer?',
        assistant: 'Breathable cotton zipper bags with a freshly sanded cedar block keep moths away without trapping moisture.',
      },
      {
        user: 'Good tip about sanding the cedar block to wake up the scent.',
        assistant: 'A quick pass with fine sandpaper refreshes it every season.',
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
      {
        user: 'Is a spinning HDD still safer than flash for cold shelves lasting over a year?',
        assistant: 'Magnetic platters hold unpowered data longer than unpowered NAND cells, so pairing a cold HDD with encrypted cloud backup covers both risks.',
      },
      {
        user: 'Added a quarterly verify pass to my checklist.',
        assistant: 'Verified backups are the only ones worth counting on.',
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
      {
        user: 'Should I leave the vent slides wide open while it dries out?',
        assistant: 'Yes, maximum airflow shifts it back from anaerobic sludge to earthy aerobic composting within a week.',
      },
      {
        user: 'Shredded two shipping cartons into it—already smells earthy again.',
        assistant: 'Cardboard is the fastest fix for a soggy tumbler.',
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
      {
        user: 'Do outer poly sleeves help prevent ring wear on old jackets?',
        assistant: 'Storing the LP in its anti-static inner sleeve right behind the jacket inside a clear outer sleeve eliminates seam splits and ring wear.',
      },
      {
        user: 'The piano trio record sounds dead quiet now.',
        assistant: 'A wet clean rescues almost every flea-market find.',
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
      {
        user: 'Does pouring water between two warmed cups drop the temperature quickly?',
        assistant: 'Each transfer drops roughly fifteen degrees Fahrenheit, so two pours land right in the sweet spot without a thermometer.',
      },
      {
        user: 'Tried the two-cup pour—zero astringency and bright broth.',
        assistant: 'Classic kyusu trick and super repeatable.',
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
      {
        user: 'Any quick fix for a faint wobble on medium speed?',
        assistant: 'Wipe dust evenly off every blade, tighten the bracket screws, and check that all blade tips sit at the same height from the ceiling.',
      },
      {
        user: 'One loose screw on blade three—runs silent now.',
        assistant: 'Quick five-minute win.',
      },
    ],
  },
  {
    title: 'Stained grout touch-up',
    turns: [
      {
        user: 'The shower floor grout turned dark near the drain even after weekly scrubbing.',
        assistant: 'Mix baking soda with hydrogen peroxide into a thick paste, scrub along the joints with an old toothbrush, rinse well, and brush on a penetrating grout sealer once completely dry.',
      },
      {
        user: 'How long should the tile dry before applying sealer?',
        assistant: 'Give it a full twenty-four hours with the exhaust fan running so moisture does not get trapped underneath.',
      },
      {
        user: 'Does running a small squeegee after showers actually make a difference?',
        assistant: 'Thirty seconds with a rubber squeegee cuts soap-scum buildup by more than half.',
      },
      {
        user: 'Hung a little hook for one right beside the glass.',
        assistant: 'Easy habit once it is within reach.',
      },
    ],
  },
  {
    title: 'Passport renewal timing',
    turns: [
      {
        user: 'My passport expires in nine months. Is it too early to mail in the renewal packet?',
        assistant: 'Not at all—many countries enforce a six-month validity rule on entry, so renewing around the nine-month mark avoids rush fees.',
      },
      {
        user: 'Do I need to trim the printed photos myself?',
        assistant: 'Print at a pharmacy counter using the standard 2x2 template and check for zero shadows behind your ears.',
      },
      {
        user: 'Do they mail back the old book with a hole punch?',
        assistant: 'Yes, it arrives separately a week or two after the new passport so old visa stamps remain intact.',
      },
      {
        user: 'Dropping the envelope at the post office tomorrow morning.',
        assistant: 'Smart to get it off the list early.',
      },
    ],
  },
  {
    title: 'Patio furniture oil',
    turns: [
      {
        user: 'The eucalyptus patio chairs weathered to silver-gray over the summer. Can I restore the warm honey tone?',
        assistant: 'Wash with mild soap and a soft bristle brush, sand lightly with 220-grit paper once dry, and wipe on two thin coats of marine teak oil.',
      },
      {
        user: 'Should I wipe off excess oil after fifteen minutes?',
        assistant: 'Always buff off puddles with a clean cotton rag so the finish cures satin rather than tacky.',
      },
      {
        user: 'Any safety tip for oily rags?',
        assistant: 'Spread used oil rags flat outdoors on concrete until stiff and completely dry before throwing them away.',
      },
      {
        user: 'Good reminder—hung them over the metal railing away from the shed.',
        assistant: 'Safe and spotless.',
      },
    ],
  },
  {
    title: 'Car wiper chatter',
    turns: [
      {
        user: 'My brand-new windshield wipers skip across the glass during light drizzle.',
        assistant: 'Clean the windshield with isopropyl alcohol or glass clay to strip wax buildup, and wipe the rubber edge with a damp paper towel.',
      },
      {
        user: 'Could the wiper arm angle be slightly twisted too?',
        assistant: 'If cleaning does not stop the chatter, check that the blade sits perpendicular to the glass rather than leaning one way.',
      },
      {
        user: 'Do silicone blades last longer in summer sun?',
        assistant: 'Silicone edges resist UV cracking much better than natural rubber and stay quieter in light mist.',
      },
      {
        user: 'Cleaning the glass with alcohol solved ninety percent of the skip right away.',
        assistant: 'Road film from automatic washes causes that all the time.',
      },
    ],
  },
  {
    title: 'Acoustic panel placement',
    turns: [
      {
        user: 'My spare room echoes noticeably on video calls even with a rug on the floor. Where do two acoustic panels help most?',
        assistant: 'Place the first two panels at the first reflection points on the wall directly behind your monitor and the wall directly behind your chair.',
      },
      {
        user: 'Do thin foam squares actually absorb voice frequencies?',
        assistant: 'One-inch foam only catches high hiss; two-inch mineral wool or dense felt panels absorb the midrange frequencies where speech bounces.',
      },
      {
        user: 'Will mounting them with removable strips hold up over summer humidity?',
        assistant: 'Heavy wool frames need picture wire or small anchors, whereas lightweight felt tiles hold well on clean matte paint.',
      },
      {
        user: 'Hanging two felt panels behind the desk cut the slap echo right away.',
        assistant: 'Breaking up that parallel wall bounce makes a huge difference on microphones.',
      },
    ],
  },
  {
    title: 'Bicycle chain waxing',
    turns: [
      {
        user: 'Thinking about switching my commuter bike from wet oil to hot-melt wax. Is stripping the factory grease really necessary?',
        assistant: 'Yes—any residual oil keeps wax from bonding to the pins, so soak a new chain in mineral spirits and finish with denatured alcohol before dipping.',
      },
      {
        user: 'How many miles do you get before re-waxing in dry weather?',
        assistant: 'Usually two hundred to three hundred miles on dry pavement, or sooner right after a heavy rain ride.',
      },
      {
        user: 'Do I need a dedicated small slow cooker for the wax pot?',
        assistant: 'A thrift-store mini slow cooker keeps the temperature steady without risking kitchen pots.',
      },
      {
        user: 'Freshly waxed chain stayed completely clean when I moved the bike indoors.',
        assistant: 'No more black chainring tattoos on pants cuffs.',
      },
    ],
  },
  {
    title: 'Sourdough loaf scoring',
    turns: [
      {
        user: 'My country loaves taste great but split sideways instead of opening along the top slash.',
        assistant: 'Hold the lame at a shallow thirty-degree angle and make one confident half-inch slash across the cold dough straight from the fridge.',
      },
      {
        user: 'Does chilling the shaped boule overnight make scoring easier?',
        assistant: 'Much easier—cold dough holds tension and stops the blade from dragging or tearing the skin.',
      },
      {
        user: 'Should I drop an ice cube under the parchment inside the Dutch oven?',
        assistant: 'One ice cube adds early steam so the crust stays supple long enough for full oven spring.',
      },
      {
        user: 'That shallow angle plus cold dough gave a clean ear on the very next bake.',
        assistant: 'Consistent shaping and steam do almost all the heavy lifting.',
      },
    ],
  },
  {
    title: 'Cast-iron re-seasoning',
    turns: [
      {
        user: 'Left a wet lid on my skillet overnight and now there is a dull rust ring in the middle.',
        assistant: 'Scrub the rust off with coarse salt and a steel scrubber, rinse, dry on a warm burner, and wipe on the thinnest possible film of grapeseed oil.',
      },
      {
        user: 'Why did my last re-seasoning turn sticky in patches?',
        assistant: 'Too much oil left on the surface pools and polymerizes gummy; wipe the pan with a clean dry towel until it looks almost matte before baking.',
      },
      {
        user: 'What oven temperature works best for grapeseed oil?',
        assistant: 'Four hundred fifty degrees Fahrenheit upside down for an hour, then let it cool inside the closed oven.',
      },
      {
        user: 'Two thin cycles brought back a smooth dark finish across the whole base.',
        assistant: 'Cooking onions or cornbread a few times will deepen it even further.',
      },
    ],
  },
  {
    title: 'Rain barrel diverter setup',
    turns: [
      {
        user: 'Want to attach a rain barrel to our backyard downspout without flooding the siding when it fills up.',
        assistant: 'Use a downspout diverter kit with an internal overflow bypass so excess water automatically routes back down the original pipe.',
      },
      {
        user: 'How high should the cinder-block stand be so a watering can fits under the spigot?',
        assistant: 'Two stacked blocks—around sixteen inches—gives easy clearance and noticeably stronger gravity flow.',
      },
      {
        user: 'What keeps mosquitoes out of the barrel in late summer?',
        assistant: 'A tight-fitting mesh screen on the inlet and a sealed top lid keep insects out cleanly.',
      },
      {
        user: 'Leveling the paver base first kept the full barrel rock solid.',
        assistant: 'Water weighs over eight pounds per gallon, so a flat base is essential.',
      },
    ],
  },
  {
    title: 'Whetstone knife progression',
    turns: [
      {
        user: 'My chef knife feels dull on tomato skins even after honing on a steel rod. What whetstone grit should I start with?',
        assistant: 'A single one-thousand-grit ceramic stone restores most kitchen knives cleanly without removing too much metal.',
      },
      {
        user: 'How do I tell when to flip to the other side?',
        assistant: 'Feel gently across the opposite edge for a faint continuous burr from heel to tip before flipping.',
      },
      {
        user: 'Is a six-thousand-grit polishing stone worth buying right away?',
        assistant: 'Master a consistent angle and deburring on one thousand first; a slightly toothy edge actually bites tomato skin better.',
      },
      {
        user: 'Stropping on a folded newspaper at the end cleaned off the last micro-burr.',
        assistant: 'Light alternating trailing strokes finish the edge cleanly.',
      },
    ],
  },
  {
    title: 'Leather boot conditioning',
    turns: [
      {
        user: 'Winter sidewalk salt left chalky white lines across the toes of my leather boots.',
        assistant: 'Wipe the salt stains with a fifty-fifty mix of white vinegar and water on a soft cloth, let them air-dry away from radiators, then apply balm.',
      },
      {
        user: 'Will beeswax darken light brown leather noticeably?',
        assistant: 'Heavy wax compounds darken leather a shade or two; neutral conditioning cream keeps the original tone closer.',
      },
      {
        user: 'Should I put cedar shoe trees inside while they dry?',
        assistant: 'Yes—unfinished cedar pulls moisture out gently and prevents deep toe creases from setting.',
      },
      {
        user: 'The vinegar wipe lifted every salt ring before conditioning.',
        assistant: 'Catching salt early saves the leather from cracking at the flex point.',
      },
    ],
  },
  {
    title: 'Houseplant fungus gnats',
    turns: [
      {
        user: 'Tiny black flies keep hovering around my potting soil whenever I water the ferns.',
        assistant: 'Those are fungus gnats breeding in damp topsoil. Let the top inch dry slightly and water with mosquito-bit tea containing BTI.',
      },
      {
        user: 'Do yellow sticky traps solve the problem on their own?',
        assistant: 'Traps catch the flying adults, while BTI breaks the larval cycle in the soil—using both together clears them in two weeks.',
      },
      {
        user: 'Does top-dressing with coarse sand help keep adults from laying eggs?',
        assistant: 'A half-inch layer of horticultural grit makes the surface dry fast and discourages egg laying.',
      },
      {
        user: 'Two BTI waterings plus sticky cards dropped the gnat count to zero.',
        assistant: 'Bottom-watering sensitive pots also helps keep the topsoil dry.',
      },
    ],
  },
  {
    title: 'Turntable cartridge alignment',
    turns: [
      {
        user: 'Picked up a used belt-drive turntable and noticed inner-groove sibilance on vocal records.',
        assistant: 'Print a two-point alignment protractor for your tonearm and check tracking force with a digital stylus gauge.',
      },
      {
        user: 'Could an old worn stylus cause that distortion too?',
        assistant: 'Definitely—if you do not know how many hours are on a used stylus, replacing it protects your records and usually clears up sibilance.',
      },
      {
        user: 'Should anti-skate roughly match the tracking force number?',
        assistant: 'Start equal to tracking force in grams and fine-tune by ear if one channel breaks up first.',
      },
      {
        user: 'Fresh elliptical stylus plus alignment made the last tracks sound crisp again.',
        assistant: 'Proper overhang and clean grooves go a long way.',
      },
    ],
  },
  {
    title: 'Standing desk cable tray',
    turns: [
      {
        user: 'Every time I raise my sit-stand desk, the power strip cord pulls tight against the wall outlet.',
        assistant: 'Mount the surge protector inside an under-desk tray so only one long mains cable needs slack between floor and top height.',
      },
      {
        user: 'What keeps the vertical drop cable from snagging on chair wheels?',
        assistant: 'Run that single cord through a magnetic leg channel or weighted cable spine along the rear column.',
      },
      {
        user: 'Are Velcro ties better than zip ties for monitor leads?',
        assistant: 'Hook-and-loop straps let you swap one monitor cable later without cutting the whole bundle.',
      },
      {
        user: 'Moving the power brick into the tray cleared every loose wire off the carpet.',
        assistant: 'One clean vertical drop makes full height adjustments effortless.',
      },
    ],
  },
  {
    title: 'Window weatherstripping draft',
    turns: [
      {
        user: 'Cold air sneaks in along the bottom sash of our older double-hung bedroom window.',
        assistant: 'Press V-strip vinyl or silicone bulb weatherstripping along the sill contact line so the sash compresses it evenly when latched.',
      },
      {
        user: 'Does locking the sash latch actually tighten the seal?',
        assistant: 'Yes—a snug cam lock pulls the meeting rails together and cuts the middle gap where most drafts enter.',
      },
      {
        user: 'How do I check where the remaining leak is on a windy night?',
        assistant: 'Move a damp hand or an incense stick slowly around the perimeter frame to pinpoint thin air streams.',
      },
      {
        user: 'Replacing the flattened foam strip dropped the draft right away.',
        assistant: 'Silicone strips keep their spring for years unlike open-cell foam.',
      },
    ],
  },
  {
    title: 'Wool sweater moth repair',
    turns: [
      {
        user: 'Found two tiny pinhole snags near the cuff of my merino crewneck after unpacking winter clothes.',
        assistant: 'Darn them promptly with matching fine wool yarn in a small basketweave stitch before washing stretches the holes open.',
      },
      {
        user: 'Does freezing the sweater kill any hidden moth larvae?',
        assistant: 'Sealing it dry in a freezer bag for seventy-two hours below zero Fahrenheit reliably stops active larvae.',
      },
      {
        user: 'Do cedar blocks protect stored knits all summer?',
        assistant: 'Sanding the cedar lightly each spring refreshes the scent, though sealed cotton storage bags provide the main physical barrier.',
      },
      {
        user: 'Using a small darning mushroom kept the knit tension smooth around the cuff.',
        assistant: 'Almost invisible once steam-blocked flat.',
      },
    ],
  },
  {
    title: 'Backyard compost aeration',
    turns: [
      {
        user: 'Our garden compost tumbler smells sour and clumps into wet balls after a week of kitchen scraps.',
        assistant: 'It has too much nitrogen and moisture; mix in double the volume of shredded dry brown cardboard or autumn leaves and spin it.',
      },
      {
        user: 'Are plain brown shipping boxes safe once tape is stripped off?',
        assistant: 'Yes—uncoated corrugated cardboard torn into small strips adds carbon and keeps air pockets open.',
      },
      {
        user: 'How damp should a healthy pile feel when squeezed?',
        assistant: 'Like a wrung-out sponge: damp to the touch without dripping water between your fingers.',
      },
      {
        user: 'Adding dry leaves cleared the sour smell in two days and warmed the core right back up.',
        assistant: 'Good airflow plus brown carbon restores aerobic breakdown fast.',
      },
    ],
  },
  {
    title: 'Mechanical keyboard dampeners',
    turns: [
      {
        user: 'My home-office keyboard has a hollow metallic ping whenever I type quickly.',
        assistant: 'A thin layer of case foam under the circuit board and lubricating the stabilizer wires remove most hollow ping.',
      },
      {
        user: 'Do rubber O-rings under keycaps make typing feel mushy?',
        assistant: 'Thick O-rings shorten travel noticeably; silent tactile switches feel crisper if you want quieter bottom-out.',
      },
      {
        user: 'Does a thick wool desk mat help reduce desk resonance?',
        assistant: 'Yes—a four-millimeter desk mat isolates the case from hollow wooden tabletops.',
      },
      {
        user: 'Desk mat plus tuned stabilizers made the spacebar sound clean and muted.',
        assistant: 'Stabilizer rattle is usually the loudest part of any board.',
      },
    ],
  },
  {
    title: 'Patio paver re-leveling',
    turns: [
      {
        user: 'Three flagstone pavers near the patio steps sank an inch after heavy spring rain.',
        assistant: 'Pry them up with a flat bar, top up the bed with damp coarse leveling sand, screed it flat, tamp lightly, and reset the stones.',
      },
      {
        user: 'Should I sweep polymeric sand into the joints afterward?',
        assistant: 'Yes—sweep polymeric sand thoroughly into dry joints, blow dust off the stone faces, and mist lightly so it locks in place.',
      },
      {
        user: 'Why did only the corner pavers settle?',
        assistant: 'Water from a nearby gutter splash block probably washed out the fine bedding sand beneath that edge.',
      },
      {
        user: 'Extending the splash block a foot out kept the repaired edge dry through the next storm.',
        assistant: 'Fixing the runoff source keeps you from lifting those same pavers again.',
      },
    ],
  },
  {
    title: 'Fountain pen nib alignment',
    turns: [
      {
        user: 'My everyday fountain pen started feeling scratchy on right-to-left strokes after I dropped the cap.',
        assistant: 'Check the tines head-on under a loupe; if one tine sits slightly higher than the other, gently nudge the higher shoulder down with a thumbnail.',
      },
      {
        user: 'Should I flush the feed with warm water first in case dried ink is causing drag?',
        assistant: 'Always flush with lukewarm water and a tiny drop of dish soap before touching the tines—often paper fibers are stuck in the slit.',
      },
      {
        user: 'Does micromesh wear away tipping material quickly?',
        assistant: 'Avoid abrasives until alignment is perfect; misalignment causes almost all sudden scratchiness.',
      },
      {
        user: 'Turns out a tiny lint fiber was wedged between the tines—flushing fixed it completely.',
        assistant: 'Glad you checked before bending anything.',
      },
    ],
  },
  {
    title: 'Sleeping pad R-value guide',
    turns: [
      {
        user: 'Planning an autumn ridge hike where nighttime lows hover near freezing. Is an R-2.5 pad warm enough?',
        assistant: 'R-2.5 feels chilly near freezing because ground conducts heat fast; aim for R-4 or stack a thin closed-cell foam pad underneath.',
      },
      {
        user: 'Does putting the foam pad on top or bottom feel warmer?',
        assistant: 'Foam underneath protects the inflatable from rocks and pine needles, though foam on top feels warm slightly faster.',
      },
      {
        user: 'Why did my inflatable pad lose pressure halfway through a cold night?',
        assistant: 'Warm breath contracts as temperatures drop; use a pump sack and top it off once it cools down in the tent.',
      },
      {
        user: 'Stacking the folding foam mat underneath made a thirty-degree night totally comfortable.',
        assistant: 'Also gives you a dry sit pad at camp breaks.',
      },
    ],
  },
  {
    title: 'Water heater sediment flush',
    turns: [
      {
        user: 'Our basement tank water heater makes faint popping sounds whenever it fires up after showers.',
        assistant: 'That popping is mineral sediment trapping steam bubbles at the bottom of the tank; draining a few buckets through the bottom valve clears it.',
      },
      {
        user: 'Do I shut off the burner and cold supply before opening the drain hose?',
        assistant: 'Turn the thermostat to pilot or switch off the breaker first, open a hot faucet upstairs for air, and let the tank cool slightly.',
      },
      {
        user: 'What if the plastic drain valve trickles slowly?',
        assistant: 'Briefly cracking the cold supply open in short bursts stirs loose scale near the outlet so it flushes out.',
      },
      {
        user: 'Flushed out a cup of chalky grit and the popping stopped completely.',
        assistant: 'Doing that once a year extends the tank life noticeably.',
      },
    ],
  },
  {
    title: 'Tea kettle descaling',
    turns: [
      {
        user: 'White mineral crust built up around the heating base of my electric gooseneck kettle.',
        assistant: 'Boil a tablespoon of food-grade citric acid in two cups of water, let it sit ten minutes, then rinse twice with fresh water.',
      },
      {
        user: 'Is citric acid better than white vinegar for stainless steel?',
        assistant: 'Citric acid works faster and leaves zero lingering vinegar smell in your next pot of green tea.',
      },
      {
        user: 'Should I boil one plain rinse cycle afterward?',
        assistant: 'Yes—one full boil-and-dump clears any trace residue from the spout seam.',
      },
      {
        user: 'The bottom plate looks mirror-clean again in under fifteen minutes.',
        assistant: 'Emptying leftover water after brewing slows new scale buildup too.',
      },
    ],
  },
  {
    title: 'Bookshelf wall anchoring',
    turns: [
      {
        user: 'Setting up a tall narrow bookcase on carpet and it leans forward slightly whenever I pull a heavy hardcover.',
        assistant: 'Slip thin composite shims under the front feet to pitch it back two millimeters, then anchor the top frame into a wall stud with an L-bracket.',
      },
      {
        user: 'What if the only stud sits slightly off-center from the bookcase?',
        assistant: 'Use a braided steel anti-tip strap anchored into the stud, or bridge two studs with a hidden horizontal cleat behind the top rail.',
      },
      {
        user: 'Are drywall anchors enough on their own for tall shelves?',
        assistant: 'No—always hit wood framing or masonry for tall loaded furniture so it cannot pull free.',
      },
      {
        user: 'Shims plus a stud strap eliminated all front-to-back wobble.',
        assistant: 'Keeping heavy art books on the lower shelves helps stability too.',
      },
    ],
  },
  {
    title: 'Garage pegboard mounting',
    turns: [
      {
        user: 'Want to mount a four-foot pegboard above my workbench without hooks popping out every time I grab a wrench.',
        assistant: 'Mount it over three-quarter-inch furring strips so hooks have clearance behind the board, and snap plastic peg locks onto the heavy tool hangers.',
      },
      {
        user: 'Does painted tempered hardboard sag less than thin perforated board?',
        assistant: 'Quarter-inch tempered hardboard or steel panels stay rigid and do not fray around the holes.',
      },
      {
        user: 'How many studs should the furring strips hit?',
        assistant: 'Hit at least three studs across a four-foot span along top, middle, and bottom rails.',
      },
      {
        user: 'Steel locking hooks kept every pliers and hammer right where I hung them.',
        assistant: 'Outlining favorite tools with painter tape makes cleanups effortless too.',
      },
    ],
  },
  {
    title: 'Seed starting tray lighting',
    turns: [
      {
        user: 'My indoor tomato seedlings grew tall and floppy on the south windowsill within a week.',
        assistant: 'Window light is too weak and directional; hang a full-spectrum LED shop light two inches above the leaves on a fourteen-hour timer.',
      },
      {
        user: 'Does a gentle oscillating fan actually thicken seedling stems?',
        assistant: 'Yes—light airflow mimics outdoor breezes and triggers sturdier stems before transplanting.',
      },
      {
        user: 'Should I turn off the heat mat once seeds sprout?',
        assistant: 'Unplug the heat mat right after germination so warm soil does not make seedlings stretch faster.',
      },
      {
        user: 'Lowering the LED bar on adjustable chains kept the second batch compact and dark green.',
        assistant: 'Potting deep up to the first leaves later gives them huge root systems too.',
      },
    ],
  },
  {
    title: 'Porch bulb color temperature',
    turns: [
      {
        user: 'Swapped our front porch bulb for a bright daylight LED and now the entryway looks harsh and attracts swarms of moths.',
        assistant: 'Switch to a warm 2200K or 2700K amber-tinted LED around four hundred fifty lumens—warmer light looks welcoming and draws far fewer night insects.',
      },
      {
        user: 'Does a downward-shielded sconce help keep glare out of the bedroom window?',
        assistant: 'Full-cutoff fixtures direct light onto the steps instead of scattering horizontally into windows.',
      },
      {
        user: 'Are dusk-to-dawn photocell bulbs reliable under a covered porch?',
        assistant: 'If the eaves shade the sensor during overcast afternoons, a wall timer switch works more predictably.',
      },
      {
        user: 'The 2200K filament bulb cut both glare and moths immediately.',
        assistant: 'Much easier on night vision when unlocking the door too.',
      },
    ],
  },
  {
    title: 'DSLR lens sensor dust',
    turns: [
      {
        user: 'Noticed two faint grey specks in the upper sky of my landscape photos whenever I shoot at f/16.',
        assistant: 'That is dust sitting on the camera sensor; point the lens mount downward and use a hand rocket blower before touching a wet swab.',
      },
      {
        user: 'Should I ever use canned compressed air inside a camera body?',
        assistant: 'Never—propellant mist can permanently coat the sensor filter and high pressure can damage shutter blades.',
      },
      {
        user: 'How can I verify the spots are gone without waiting for a clear sky?',
        assistant: 'Take an out-of-focus shot of a blank white monitor screen at f/22 and boost contrast.',
      },
      {
        user: 'Three puffs with the rocket blower cleared both specks cleanly.',
        assistant: 'Changing lenses quickly with the body facing down keeps dust minimal.',
      },
    ],
  },
  {
    title: 'Spice rack freshness check',
    turns: [
      {
        user: 'My cumin and paprika jars sit on a shelf right above the stove and taste noticeably flat lately.',
        assistant: 'Heat, steam, and bright light strip volatile oils quickly; move ground spices into an opaque drawer away from the range and toast whole seeds before grinding.',
      },
      {
        user: 'How long do whole spices stay aromatic compared to pre-ground?',
        assistant: 'Whole cumin, coriander, and peppercorns hold flavor for two to three years, whereas pre-ground jars fade inside six to twelve months.',
      },
      {
        user: 'Is a cheap blade grinder dedicated to spices worth having?',
        assistant: 'Either a mortar and pestle or a dedicated spice grinder transforms curries and rubs immediately.',
      },
      {
        user: 'Writing purchase month on the lids with masking tape made pruning stale jars simple.',
        assistant: 'Small habit that keeps weeknight cooking bright.',
      },
    ],
  },
  {
    title: 'Picnic cooler ice packing',
    turns: [
      {
        user: 'Our hard cooler always turns into lukewarm meltwater by the second afternoon of a summer weekend.',
        assistant: 'Pre-chill the empty cooler overnight with sacrificial ice, pack cold food at the bottom, top with solid block ice, and minimize lid openings.',
      },
      {
        user: 'Should I drain meltwater or leave it inside the cooler?',
        assistant: 'Keep cold meltwater in as long as ice floats—water insulates better than warm air replacing it every time you open the lid.',
      },
      {
        user: 'Does separating drinks into a small second tote save the main cooler ice?',
        assistant: 'Huge difference—drink openings account for most heat gain on hot days.',
      },
      {
        user: 'Frozen water bottles plus a separate drink bag kept ice solid through Sunday evening.',
        assistant: 'Plus you get ice-cold drinking water as the bottles thaw.',
      },
    ],
  },
  {
    title: 'Gutter leaf guard mesh',
    turns: [
      {
        user: 'Pine needles keep clogging our back roof gutter every autumn even though I scoop it twice a season.',
        assistant: 'Stainless micro-mesh guards block pine needles better than slotted plastic covers, though you still brush wet needles off the top once a year.',
      },
      {
        user: 'Do foam gutter inserts break down in sunlight?',
        assistant: 'Open-cell foam traps roof grit and seeds, eventually sprouting moss right inside the trough.',
      },
      {
        user: 'Is checking downspout elbows worth doing at the same time?',
        assistant: 'Yes—flush each downspout with a garden hose so hidden needle plugs clear before winter storms.',
      },
      {
        user: 'Installing stainless micro-mesh along the tree side cut ladder climbs in half.',
        assistant: 'Much safer than clearing icy gutters in November.',
      },
    ],
  },
  {
    title: 'Snow shovel blade ergonomics',
    turns: [
      {
        user: 'My lower back aches after clearing wet driveway snow with a wide flat pusher shovel.',
        assistant: 'Switch to a narrower curved-shaft scoop for lifting wet snow, spray the blade with cooking oil or silicone so slush slides off, and push rather than twist.',
      },
      {
        user: 'Do metal wear strips scrape concrete decks badly?',
        assistant: 'Use a nylon or poly edge on decorative pavers and wood decks; save steel wear strips for packed ice on plain concrete.',
      },
      {
        user: 'Does clearing midway through a heavy storm save effort?',
        assistant: 'Two light four-inch passes beat lifting one eight-inch wet slush layer every time.',
      },
      {
        user: 'The bent-handle narrower shovel felt dramatically lighter on wet snow.',
        assistant: 'Keeping scoops smaller protects your shoulders and back.',
      },
    ],
  },
  {
    title: 'Laundry line tensioning',
    turns: [
      {
        user: 'Hung a backyard clothesline between two cedar posts, but wet sheets still sag almost to the grass.',
        assistant: 'Add a stainless turnbuckle at one post and use steel-core vinyl line rather than braided cotton, which stretches when damp.',
      },
      {
        user: 'Does a central wooden prop pole help with heavy quilts?',
        assistant: 'A notched prop pole lifts the midpoint cleanly when hanging bulky blankets.',
      },
      {
        user: 'Are stainless wire clothespins worth replacing wood ones?',
        assistant: 'One-piece marine stainless pins never split or rust-stain white shirts outdoors.',
      },
      {
        user: 'Tightening the turnbuckle two turns took all the belly out of the line.',
        assistant: 'Sun-dried sheets smell unbeatable too.',
      },
    ],
  },
  {
    title: 'Aquarium filter media order',
    turns: [
      {
        user: 'Setting up a hang-on-back filter for a planted twenty-gallon tank and the disposable carbon cartridges clog weekly.',
        assistant: 'Replace cartridges with a coarse sponge on the intake, fine filter floss in the middle, and ceramic bio-rings on top—rinse sponges only in old tank water.',
      },
      {
        user: 'Why does rinsing filter foam under tap water crash the cycle?',
        assistant: 'Chlorine in tap water wipes out beneficial nitrifying bacteria living on the media.',
      },
      {
        user: 'Do planted tanks need activated carbon running full time?',
        assistant: 'No—save carbon for pulling out medications or heavy tannins after wood soaks.',
      },
      {
        user: 'Swapping to sponge plus ceramic rings made the water crystal clear and cut maintenance way down.',
        assistant: 'Simple layered media lasts for years.',
      },
    ],
  },
  {
    title: 'Board game box storage',
    turns: [
      {
        user: 'Storing board games vertically on our cube shelf makes cards and wooden tokens spill everywhere inside the lids.',
        assistant: 'Use small zip bags or shallow plano boxes for tokens and wrap a stretchy silicone game band around loose lids instead of rubber bands.',
      },
      {
        user: 'Why avoid regular rubber bands on cardboard boxes?',
        assistant: 'Rubber bands dry out, crack, and stick to printed box art over a year or two.',
      },
      {
        user: 'Does vertical storage prevent box lids from bowing?',
        assistant: 'Yes—no heavy stack crushing the bottom game lid.',
      },
      {
        user: 'Silicone bands plus labeled token bags cut game setup time in half.',
        assistant: 'Easy to pull any box off the shelf without avalanches.',
      },
    ],
  },
  {
    title: 'Attic soffit baffle check',
    turns: [
      {
        user: 'Adding blown cellulose insulation in the attic and want to keep airflow from the eaves unobstructed.',
        assistant: 'Staple foam vent baffles into every rafter bay above the soffit vents before blowing insulation so air flows freely up to the ridge.',
      },
      {
        user: 'Should I air-seal ceiling light boxes and wire penetrations first?',
        assistant: 'Definitely—caulking and foaming attic bypasses before insulating delivers the biggest winter comfort gain.',
      },
      {
        user: 'How high above the top plate should the baffles extend?',
        assistant: 'Extend them at least four inches above the planned final insulation depth.',
      },
      {
        user: 'Blocking off the eaves with baffles kept the attic dry and even-tempered all winter.',
        assistant: 'Good roof ventilation stops ice dams before they start.',
      },
    ],
  },
  {
    title: 'Porch railing paint prep',
    turns: [
      {
        user: 'Paint on our front wooden porch handrail keeps peeling in long strips after just two winters.',
        assistant: 'Scrape loose flakes back to solid wood, feather-sand edges, prime bare spots with oil-based penetrating primer, and finish with two coats of exterior satin.',
      },
      {
        user: 'Does painting right after morning dew trap moisture under the primer?',
        assistant: 'Wait until wood reads under fifteen percent moisture and avoid direct scorching afternoon sun that blisters fresh coats.',
      },
      {
        user: 'Is caulking end-grain joints where spindles meet the bottom rail helpful?',
        assistant: 'Yes—water wicking into open end grain causes most premature porch peeling.',
      },
      {
        user: 'Oil primer on the bare oak top rail bonded rock-solid this season.',
        assistant: 'Prep takes eighty percent of the time and earns ninety percent of the durability.',
      },
    ],
  },
  {
    title: 'Fire extinguisher inspection',
    turns: [
      {
        user: 'Checked the kitchen fire extinguisher under the sink and realized it has been sitting there for seven years.',
        assistant: 'Check the pressure needle is centered in the green zone, inspect the pin and hose for cracks, and verify the manufacture date on the base—disposable units replace at twelve years.',
      },
      {
        user: 'Is mounting it right next to the stove actually a bad idea?',
        assistant: 'Yes—mount it along your exit path ten to fifteen feet away so a stovetop flare-up never blocks access to it.',
      },
      {
        user: 'Do dry chemical powders pack down over time?',
        assistant: 'Turning it upside down gently once a year and listening for the powder shifting keeps it loose.',
      },
      {
        user: 'Mounted a fresh ABC unit by the pantry doorway where anyone can grab it cleanly.',
        assistant: 'Easy visibility beats hiding it behind cleaning bottles.',
      },
    ],
  },
  {
    title: 'Doormat drainage backing',
    turns: [
      {
        user: 'Our woven coir doormat stays soggy for days after rain and started staining the concrete stoop.',
        assistant: 'Place an open-grid rubber drainage mat underneath or switch to a slatted rubber scraper outside and keep absorbent mats just inside the threshold.',
      },
      {
        user: 'Do solid rubber-backed mats trap water on painted wood porches?',
        assistant: 'Yes—solid vinyl and rubber backs trap dampness and peel porch paint; breathable woven mats dry much faster.',
      },
      {
        user: 'How do you clean mud out of coir fibers without ruining them?',
        assistant: 'Let mud dry completely, beat the back firmly against a railing, and brush dry rather than hosing it down.',
      },
      {
        user: 'Moving the absorbent runner inside the foyer kept the wood entry dry.',
        assistant: 'Two-stage mats trap way more grit too.',
      },
    ],
  },
  {
    title: 'Battery charger organization',
    turns: [
      {
        user: 'Our utility drawer turned into a tangle of loose AA rechargeables and mystery wall adapters.',
        assistant: 'Sort cells in snap-shut plastic battery caddies by chemistry and charge state, and label every adapter brick with a silver paint pen.',
      },
      {
        user: 'Should NiMH rechargeable cells be stored fully charged or drained?',
        assistant: 'Low-self-discharge NiMH cells store best mostly charged in a cool dry drawer, while lithium packs prefer around fifty percent charge.',
      },
      {
        user: 'Is mixing old and fresh rechargeable batteries in one flashlight harmful?',
        assistant: 'Yes—the weaker cell can reverse-charge and leak; keep matched four-packs paired together.',
      },
      {
        user: 'Clear battery cases plus labeled bricks freed half the drawer right away.',
        assistant: 'No more guessing which cells came off the charger.',
      },
    ],
  },
  {
    title: 'Balcony privacy windscreen',
    turns: [
      {
        user: 'Spring gusts whip across our third-floor balcony and knock over small planters every week.',
        assistant: 'Lash a breathable HDPE shade mesh along the railing with UV-rated cable ties—mesh breaks wind force without acting like a solid sail.',
      },
      {
        user: 'Why avoid solid vinyl tarp panels on railings?',
        assistant: 'Solid panels catch full wind load and can bend railing posts or rip grommets in storms.',
      },
      {
        user: 'Do heavy terracotta saucers weigh down lightweight resin pots?',
        assistant: 'Dropping a couple of flat river stones into the base of resin planters lowers their center of gravity nicely.',
      },
      {
        user: 'The perforated mesh tamed the crosswind without blocking morning light.',
        assistant: 'Plants dry out much slower out of direct wind shear too.',
      },
    ],
  },
  {
    title: 'Bookbinding spine repair',
    turns: [
      {
        user: 'The paper spine on an old family cookbook cracked cleanly down the hinge and two pages loosened.',
        assistant: 'Brush a thin bead of acid-free PVA bookbinding glue along the loosened edge, align it deep into the gutter, place waxed paper on both sides, and press overnight under flat weight.',
      },
      {
        user: 'Should I use clear packing tape along the outside spine?',
        assistant: 'Avoid plastic tape—its adhesive yellows and turns brittle; neutral cloth book tape flexes cleanly with the hinge.',
      },
      {
        user: 'How long does PVA glue need to cure before opening flat?',
        assistant: 'Give it a full twenty-four hours under even pressure so the joint sets crisp.',
      },
      {
        user: 'Waxed paper kept the neighbor pages spotless and the spine opens smoothly again.',
        assistant: 'Archival repairs hold up for decades.',
      },
    ],
  },
  {
    title: 'Winter tire tread check',
    turns: [
      {
        user: 'Pulling our winter tires out of basement storage—how much tread depth do they still need for slush?',
        assistant: 'Winter sipes lose snow bite below five thirty-seconds of an inch, even though legal minimum is lower; also check the four-digit DOT date code for rubber older than six years.',
      },
      {
        user: 'Does storing mounted tires flat versus upright matter?',
        assistant: 'Mounted wheels stack flat safely in opaque bags away from furnace motors, whereas unmounted tires store best standing upright.',
      },
      {
        user: 'Should I re-torque lug nuts fifty miles after swapping wheels?',
        assistant: 'Always re-torque after fifty to one hundred miles once alloy seats settle.',
      },
      {
        user: 'Measured seven thirty-seconds all around—easily good for another two winters.',
        assistant: 'Rotating front-to-back on install keeps wear even.',
      },
    ],
  },
  {
    title: 'Espresso grind calibration',
    turns: [
      {
        user: 'Switched to a fresh washed roast and my espresso shot gushed through in sixteen seconds tasting sour.',
        assistant: 'Tighten the burr grinder two steps finer while holding dose weight fixed so extraction lands around twenty-seven to thirty seconds at a one-to-two ratio.',
      },
      {
        user: 'Should I change dose weight and grind size at the same time?',
        assistant: 'Adjust only grind size first; changing two variables at once makes it hard to tell what fixed the flow.',
      },
      {
        user: 'Does letting beans rest a week after roast date smooth out channeling?',
        assistant: 'Yes—very fresh beans release excess CO2 that disrupts puck saturation.',
      },
      {
        user: 'Two clicks finer stretched the shot to twenty-nine seconds and brought out sweet cocoa notes.',
        assistant: 'Weighing both input and output makes dialing in repeatable.',
      },
    ],
  },
  {
    title: 'Rainy-day trail gaiters',
    turns: [
      {
        user: 'After wet spring hikes my trail runners always fill with tiny gravel and soaked mud around the ankles.',
        assistant: 'Lightweight stretch trail gaiters hook onto the front lace and velcro to the heel counter, sealing out grit without overheating like tall winter shells.',
      },
      {
        user: 'Do waterproof trail shoes dry slower than breathable mesh on multi-day wet trips?',
        assistant: 'Water eventually enters over the collar anyway, so quick-drying non-membrane mesh paired with wool socks usually feels warmer by afternoon.',
      },
      {
        user: 'How do you clean dried clay off trail shoe lugs quickly?',
        assistant: 'Knock soles together once dry and scrub with a stiff nylon brush in cool water—avoid hot dryers that soften midsole glue.',
      },
      {
        user: 'Low stretch gaiters stopped pebbles completely on the gravel switchbacks.',
        assistant: 'Zero stops to empty shoes makes a rainy hike way smoother.',
      },
    ],
  },
  {
    title: 'Closet cedar refresh',
    turns: [
      {
        user: 'My coat closet smells slightly musty after storing rain shells and winter boots together.',
        assistant: 'Empty the floor, run a small charcoal odor absorber bag, sand the red cedar hanger blocks lightly with fine sandpaper, and leave the door cracked after rainy days.',
      },
      {
        user: 'Do damp rain jackets transfer mildew odor to wool coats beside them?',
        assistant: 'Yes—always hang wet shells on a hallway hook until bone-dry before zipping them into a closed closet.',
      },
      {
        user: 'Can baking soda jars absorb closet dampness?',
        assistant: 'Activated bamboo charcoal or calcium-chloride tubs pull moisture out much better than baking soda.',
      },
      {
        user: 'A small boot tray plus fresh cedar blocks cleared the mustiness in two days.',
        assistant: 'Dry airflow makes all the difference in tight closets.',
      },
    ],
  },
  {
    title: 'Woodworking glue squeeze-out',
    turns: [
      {
        user: 'Whenever I glue up oak boards for a shelf, yellow glue squeeze-out leaves pale blotches under oil finish.',
        assistant: 'Wait thirty minutes until the squeeze-out turns rubbery and slice it cleanly off with a sharp chisel instead of smearing it into pores with a wet rag.',
      },
      {
        user: 'Does mineral spirits wipe-down reveal missed glue spots before staining?',
        assistant: 'Yes—wiping with mineral spirits darkens bare wood evenly while glue film stays conspicuously pale so you can sand it before finishing.',
      },
      {
        user: 'Can painter tape along the joint edge prevent squeeze-out cleanup?',
        assistant: 'Masking right beside tight inside corners saves tons of scraping.',
      },
      {
        user: 'Letting the beads skin over and paring with a chisel left zero stain blotches.',
        assistant: 'Cleanest trick in woodshop glue-ups.',
      },
    ],
  },
  {
    title: 'Indoor floor lamp diffusion',
    turns: [
      {
        user: 'Our reading corner floor lamp casts harsh shadows across book pages and glares off glossy covers.',
        assistant: 'Swap the narrow spotlight shade for a wide linen drum or frosted glass globe positioned slightly behind your left shoulder.',
      },
      {
        user: 'What CRI rating keeps colors looking natural indoors at night?',
        assistant: 'Look for 90+ CRI bulbs around 2700K to 3000K so paper and artwork look crisp without feeling cold.',
      },
      {
        user: 'Does bouncing a second torchiere off the ceiling reduce eye strain?',
        assistant: 'Yes—pairing soft ambient ceiling bounce with a directed task lamp eliminates harsh contrast.',
      },
      {
        user: 'High-CRI warm bulb plus the linen shade made evening reading super comfortable.',
        assistant: 'Soft layered lighting beats a single bright overhead every time.',
      },
    ],
  },
  {
    title: 'Pantry jar airtight seals',
    turns: [
      {
        user: 'Brown sugar and rolled oats in our wire-bail glass canisters keep hardening within a month.',
        assistant: 'Inspect the silicone gasket rings for flat spots or hairline cracks—fresh replacement gaskets restore a true airtight seal for pennies.',
      },
      {
        user: 'Does a soaked terracotta sugar saver actually keep brown sugar soft?',
        assistant: 'Yes—soak the clay disc fifteen minutes, pat dry, and drop it inside; re-soak every few months.',
      },
      {
        user: 'Are screw-top mason jars tighter than flip-lid canisters?',
        assistant: 'Wide-mouth mason jars with one-piece silicone-lined plastic lids seal remarkably well and stack neatly.',
      },
      {
        user: 'New silicone rings fixed every single flip-top jar in the pantry.',
        assistant: 'No need to replace good heavy glass when only the gasket wore out.',
      },
    ],
  },
  {
    title: 'Bike fender clearance rub',
    turns: [
      {
        user: 'Installed full-coverage rain fenders on my commuter bike and the rear tire lightly ticks against the stays on bumps.',
        assistant: 'Slide the aluminum stays out three millimeters at the dropout clamps so the fender follows a concentric five-millimeter arc above the tread.',
      },
      {
        user: 'Should I put blue threadlocker on the fender mount bolts?',
        assistant: 'Definitely—road vibration loosens tiny M5 frame bolts quickly without medium threadlocker.',
      },
      {
        user: 'Does a longer front mudflap keep shoes noticeably drier?',
        assistant: 'Extending the front flap down near four inches off the ground stops road spray from hitting your chain and toes.',
      },
      {
        user: 'Evening out the stay tension silenced every rattle over rough pavement.',
        assistant: 'Worth the ten minutes of alignment before rainy season.',
      },
    ],
  },
  {
    title: 'Carpet wine stain blotting',
    turns: [
      {
        user: 'Spilled half a glass of blackberry juice onto our beige wool living-room rug during dinner.',
        assistant: 'Blot firmly with clean dry white towels without rubbing, mist cold water mixed with a drop of clear dish soap, blot outward-in, and finish with plain cold rinse blots.',
      },
      {
        user: 'Why avoid hot water or oxygen bleach on wool rugs?',
        assistant: 'Heat sets berry pigments into protein fibers and strong oxidizers bleach wool yellow.',
      },
      {
        user: 'Does weighting a dry towel stack overnight pull up deeper moisture?',
        assistant: 'Yes—stack folded dry towels under a heavy book overnight so remaining dye wicks up into the towel rather than the tips.',
      },
      {
        user: 'Cold soap blotting plus overnight towel weight lifted the mark completely.',
        assistant: 'Never rubbing the wool fibers saved the pile texture too.',
      },
    ],
  },
  {
    title: 'Sink P-trap odor check',
    turns: [
      {
        user: 'The guest bathroom sink smells slightly stale whenever nobody uses it for a few weeks.',
        assistant: 'Dry P-trap water seals evaporate over time and let sewer gas slip past; running the tap for ten seconds refills the water trap immediately.',
      },
      {
        user: 'Could buildup inside the overflow channel cause a similar smell?',
        assistant: 'Yes—flushing the small overflow hole with warm water and a little baking soda clears trapped soap film.',
      },
      {
        user: 'Does a teaspoon of mineral oil slow trap evaporation in a rarely used floor drain?',
        assistant: 'A light film of mineral oil floats on top and slows evaporation for months.',
      },
      {
        user: 'Flushing the overflow channel cleared the lingering smell right away.',
        assistant: 'Super common in guest baths.',
      },
    ],
  },
  {
    title: 'Garden hose kink fix',
    turns: [
      {
        user: 'My vinyl backyard hose keeps folding into permanent sharp kinks whenever I pull it around the deck corner.',
        assistant: 'Lay it out straight in warm afternoon sun to relax the memory, wrap it in wide figure-eight loops, or upgrade to a flexible rubber or polyurethane hose.',
      },
      {
        user: 'Do spring-coil brass faucet guards prevent kinking right at the spigot?',
        assistant: 'A six-inch flexible leader or swivel elbow relieves the sharp bend right where hoses fail first.',
      },
      {
        user: 'Should I disconnect hoses from outdoor spigots before the first hard freeze?',
        assistant: 'Always—a connected hose traps water inside frost-free sillcocks and can split the pipe inside the wall.',
      },
      {
        user: 'A swivel elbow plus a wide wall hanger stopped that corner fold immediately.',
        assistant: 'Much easier to reel up after watering.',
      },
    ],
  },
  {
    title: 'Vacuum HEPA filter rinse',
    turns: [
      {
        user: 'Our cordless stick vacuum lost half its suction and pulses on and off after five seconds.',
        assistant: 'Check for a small blockage in the wand neck, then rinse the washable pre-motor mesh filter under cool water and let it air-dry a full twenty-four hours.',
      },
      {
        user: 'What happens if you reinstall the filter while it is still slightly damp?',
        assistant: 'Fine dust cakes into mud on damp mesh and moisture can trip the motor sensor.',
      },
      {
        user: 'Is keeping a second spare filter handy worth it?',
        assistant: 'Swapping in a dry spare lets you clean right away without waiting a full day.',
      },
      {
        user: 'Rinsing out the clogged mesh restored full suction immediately.',
        assistant: 'Monthly quick rinses keep battery runtime stronger too.',
      },
    ],
  },
  {
    title: 'Cut flower vase longevity',
    turns: [
      {
        user: 'Fresh tulips from the Saturday market always droop over the rim by the second morning.',
        assistant: 'Trim half an inch off stems at an angle, strip leaves below the waterline, drop them in cool fresh water, and wrap the bunch snug in paper for an hour so they drink upright.',
      },
      {
        user: 'Does keeping the vase away from the fruit bowl really matter?',
        assistant: 'Yes—ripening apples and bananas release ethylene gas that ages cut blooms twice as fast.',
      },
      {
        user: 'How often should vase water be swapped?',
        assistant: 'Fresh cool water every two days prevents bacterial slime from plugging stem vessels.',
      },
      {
        user: 'Moving the vase off the sunny kitchen island kept them perky all week.',
        assistant: 'Cool indirect light stretches cut blooms dramatically.',
      },
    ],
  },
  {
    title: 'Oven thermometer calibration',
    turns: [
      {
        user: 'Roast vegetables and sheet-pan biscuits keep browning ten minutes faster than recipes call for.',
        assistant: 'Hang an independent stainless oven thermometer on the center rack and cycle the oven for twenty minutes at 350°F—many home ovens drift fifteen to thirty degrees hot.',
      },
      {
        user: 'Can you offset digital oven thermostats yourself?',
        assistant: 'Most modern ranges have a calibration offset buried in the keypad settings so you can adjust by plus or minus thirty-five degrees.',
      },
      {
        user: 'Does convection mode automatically run hotter?',
        assistant: 'Forced air transfers heat faster, so drop standard bake recipes by twenty-five degrees when using convection.',
      },
      {
        user: 'Turns out the dial ran twenty-five degrees hot—offsetting it fixed every roast.',
        assistant: 'Ten-dollar hanging thermometer saves so many baked goods.',
      },
    ],
  }
];

// High-overlap topical distractor templates per world: realistic everyday chats using the SAME
// domain vocabulary as the world's tasks without contradicting or leaking gold facts.
const WORLD1_TOPICAL_DISTRACTORS: readonly FillerTemplate[] = [
  {
    title: 'Theater balcony sightlines',
    turns: [
      {
        user: 'Looking at tickets for the symphony matinee—is the dress circle front seat better than orchestra row M?',
        assistant: 'Front balcony seats give clear sightlines over the entire stage and balanced acoustics without craning your neck.',
      },
      {
        user: 'True, last time I picked an aisle seat near the back and kept hearing lobby doors.',
        assistant: 'Center-left in the first two balcony rows avoids hallway chatter completely.',
      },
      {
        user: 'Does the matinee usually let out before the five o\'clock train to Portland?',
        assistant: 'With a twenty-minute intermission it wraps right around four-fifteen, leaving an easy walk to the station.',
      },
      {
        user: 'Booked two balcony seats for next month—thanks.',
        assistant: 'Should be a lovely afternoon concert.',
      },
    ],
  },
  {
    title: 'Friend\'s Portland layover',
    turns: [
      {
        user: 'My college friend Devon has a four-hour layover at Portland airport on Monday morning and asked where to grab lunch nearby.',
        assistant: 'The light rail runs straight into town, or he can stay airside near Concourse C where several local roasters and noodle stalls sit right by the gates.',
      },
      {
        user: 'He gets nervous leaving security on a short flight connection.',
        assistant: 'Staying inside Concourse C with a quiet gate seat beats watching TSA lines on a Monday morning.',
      },
      {
        user: 'He also asked whether airlines still charge extra for bulkhead seats on regional jets.',
        assistant: 'Most carriers mark up bulkhead and preferred aisle rows unless you hold status or check in right at the twenty-four-hour mark.',
      },
      {
        user: 'Passed the gate restaurant recs along to him.',
        assistant: 'He will appreciate not eating stale pretzels between flights.',
      },
    ],
  },
  {
    title: 'Desk chair lumbar cushion',
    turns: [
      {
        user: 'My home-office chair seat pan feels too firm after three hours of writing reports.',
        assistant: 'Check your seat depth first—leaving two fingers of space behind your knees takes pressure off your thighs before adding a gel pad.',
      },
      {
        user: 'Adjusting the tilt tension helped more than I expected.',
        assistant: 'A gentle recline transfers weight into the backrest instead of loading the seat edge.',
      },
      {
        user: 'Do mesh seats sag faster than molded foam over five years?',
        assistant: 'High-tension elastomeric mesh holds up well if it uses a reinforced front waterfall frame.',
      },
      {
        user: 'Saved myself from buying a whole new chair.',
        assistant: 'Small ergonomic tweaks usually beat a replacement.',
      },
    ],
  },
  {
    title: 'Airline baggage gauge',
    turns: [
      {
        user: 'Thinking about buying a soft-sided duffel for short weekend flights instead of my hard roller.',
        assistant: 'A 38-liter duffel squeezes into tight regional overhead bins even when you board in group four.',
      },
      {
        user: 'Does it fit under the seat in front if the overhead fills up?',
        assistant: 'Leave the top third lightly packed and it slides under most aisle or window seats without cramping your feet.',
      },
      {
        user: 'Packing cubes keep shirts from wrinkling inside a soft bag?',
        assistant: 'One medium compression cube plus a small toiletry pouch keeps everything structured.',
      },
      {
        user: 'Picked up a canvas weekender with a trolley sleeve.',
        assistant: 'Great combo for both train and flight trips.',
      },
    ],
  },
  {
    title: 'Coworker\'s bakery tasting',
    turns: [
      {
        user: 'Our office team ordered a sheet cake from a neighborhood bakery for Maya\'s work anniversary—any frosting that holds up in a warm conference room?',
        assistant: 'Swiss meringue buttercream or cream cheese frosting stabilized with mascarpone stays neat much longer than whipped cream.',
      },
      {
        user: 'One teammate avoids dairy and another avoids eggs, so we grabbed fruit tarts on the side.',
        assistant: 'Adding a separate vegan fruit tart box keeps dietary restrictions cleanly labeled without complicating the main birthday cake.',
      },
      {
        user: 'Should we store the bakery box in the breakroom fridge until three o\'clock?',
        assistant: 'Pull it out forty minutes before slicing so the buttercream softens to the right texture.',
      },
      {
        user: 'Everyone loved the lemon berry cake and the separate tart tray.',
        assistant: 'Always a thoughtful touch for a mixed office group.',
      },
    ],
  },
  {
    title: 'Allergy labels at potlucks',
    turns: [
      {
        user: 'Hosting a block-party potluck next month—what is the simplest way to mark common food allergens on homemade dishes?',
        assistant: 'Set folded index cards beside every platter listing the top ingredients and keep dedicated serving spoons so sauces never mix.',
      },
      {
        user: 'My cousin\'s niece has a mild kiwi allergy and a neighbor avoids tree nuts, so cards save constant questions.',
        assistant: 'Color-coded dots or plain ingredient bullets let parents scan the buffet table in seconds.',
      },
      {
        user: 'Should dessert plates go on a separate folding table?',
        assistant: 'Separating baked goods from savory salads reduces accidental cross-contact dramatically.',
      },
      {
        user: 'Printing simple tent cards tonight—super easy.',
        assistant: 'Guests always notice when hosts make labeling effortless.',
      },
    ],
  },
  {
    title: 'Birthday cake pan sizing',
    turns: [
      {
        user: 'If a three-layer cake recipe calls for eight-inch pans, how much batter changes for nine-inch tins?',
        assistant: 'Nine-inch rounds hold about twenty-five percent more surface area, so the layers bake slightly thinner and finish five minutes earlier.',
      },
      {
        user: 'Will parchment circles stop almond sponge from sticking?',
        assistant: 'Grease the pans, line the bottoms with parchment rounds, and leave the sides ungreased for tall, even rise.',
      },
      {
        user: 'How far ahead can I bake layers before frosting a Saturday birthday cake?',
        assistant: 'Bake Thursday evening, wrap cooled layers tightly in plastic, and chill overnight—cold sponge crumbs way less during crumb-coating.',
      },
      {
        user: 'Makes Saturday morning assembly way less frantic.',
        assistant: 'Chilled layers are the secret to sharp bakery edges.',
      },
    ],
  },
  {
    title: 'Dental insurance waiting period',
    turns: [
      {
        user: 'My coworker asked whether switching dental plans mid-year resets the clock on routine cleanings.',
        assistant: 'Preventive exams and cleanings usually carry no waiting period, though major crowns or inlays can require six months.',
      },
      {
        user: 'Good to know—she is trying to schedule her dentist checkup before December benefits expire.',
        assistant: 'Booking early in the fall beats the December rush when clinic calendars fill completely.',
      },
      {
        user: 'Does an HSA card cover mouthguards made at a clinic?',
        assistant: 'Prescription night guards from a dental office are standard eligible expenses.',
      },
      {
        user: 'Passed that along so she gets her calendar locked in.',
        assistant: 'Always easier before holiday weeks hit.',
      },
    ],
  },
  {
    title: 'Quarterly calendar cleanup',
    turns: [
      {
        user: 'My work calendar got cluttered with stale recurring holds from last spring\'s product launch.',
        assistant: 'Archive recurring meetings with no agenda attached and color-code deep-work blocks separately from errands or clinic appointments.',
      },
      {
        user: 'Do you leave buffer blocks before afternoon errands so meetings cannot overrun?',
        assistant: 'A fifteen-minute travel buffer on either side stops back-to-back calls from colliding with off-site appointments.',
      },
      {
        user: 'My car inspection is set for next Tuesday morning before standup, so a buffer helps.',
        assistant: 'Morning service bays also move twice as fast as midday drop-offs.',
      },
      {
        user: 'Pruned eight dead invites—the week looks breathable again.',
        assistant: 'Clean calendars lower stress immediately.',
      },
    ],
  },
  {
    title: 'Optometrist reschedule',
    turns: [
      {
        user: 'Need to push my annual eye exam out by two weeks because of a client demo.',
        assistant: 'Ask for the first appointment after lunch—dilation drops wear off before sunset if you finish by mid-afternoon.',
      },
      {
        user: 'Good call, walking home with dilated pupils in bright noon sun is brutal.',
        assistant: 'Toss wrap-around sunglasses in your coat pocket before you head over.',
      },
      {
        user: 'Should I bring my old frame measurements if I only want fresh lenses?',
        assistant: 'The numbers stamped inside the temple arm plus your current prescription are all the optician needs.',
      },
      {
        user: 'Got a fresh slot confirmed for next month.',
        assistant: 'Smooth swap.',
      },
    ],
  },
  {
    title: 'Coworker lunch club budget',
    turns: [
      {
        user: 'Our design team\'s monthly Friday lunch club voted to cap restaurant bills at 240 dollars for six coworkers.',
        assistant: 'Forty a head works easily at noodle bars or Mediterranean spots with shared mezze plates.',
      },
      {
        user: 'One colleague in that lunch group keeps strictly gluten-free, so we always check menus before reserving a table.',
        assistant: 'Calling the host stand early lets them confirm dedicated fryers and gluten-free grain bowls.',
      },
      {
        user: 'Any quick way to split a group reservation bill without passing five cards?',
        assistant: 'Have one person put the whole tab on a single card and snap a photo of the itemized receipt for everyone to settle immediately.',
      },
      {
        user: 'Way faster than making the server run six split checks.',
        assistant: 'Servers love a single-card group table.',
      },
    ],
  },
  {
    title: 'Friday dinner spots for visitors',
    turns: [
      {
        user: 'Two friends from Seattle are visiting next Friday evening and want a lively restaurant with good oysters or pasta.',
        assistant: 'Book at least ten days ahead for a 7:00 PM Friday table—walk-in waits near the waterfront hit ninety minutes after six.',
      },
      {
        user: 'Do courtyard patios stay warm enough in December?',
        assistant: 'Spots with overhead radiant heaters and windbreak glass stay comfortable even when evenings dip into the forties.',
      },
      {
        user: 'Should I confirm the reservation size a day before?',
        assistant: 'A quick check-in avoids automatic cancellation policies on busy Friday nights.',
      },
      {
        user: 'Sent them three restaurant menus to pick from.',
        assistant: 'Fun way to kick off a visiting weekend.',
      },
    ],
  },
  {
    title: 'Reading list essays',
    turns: [
      {
        user: 'Looking for a slim book of urban architecture essays to suggest at a winter book discussion.',
        assistant: 'Collections under two hundred pages spark great Friday conversations because everyone actually finishes every chapter.',
      },
      {
        user: 'Our group likes pairing fiction one month with narrative nonfiction the next.',
        assistant: 'Alternating genres keeps long-running reading groups fresh and draws quieter members into leading discussions.',
      },
      {
        user: 'Any favorite discussion prompt beyond "did you like the ending"?',
        assistant: 'Ask everyone to bring one paragraph they almost underlined—it launches specific conversation immediately.',
      },
      {
        user: 'Stealing that one-paragraph prompt for January.',
        assistant: 'Works every single time.',
      },
    ],
  },
  {
    title: 'Seafood chowder pantry notes',
    turns: [
      {
        user: 'Making corn chowder for a cold Sunday dinner—what gives rich broth without adding clams or bacon?',
        assistant: 'Simmer the stripped corn cobs with smoked paprika, thyme, and a strip of kombu for thirty minutes before straining.',
      },
      {
        user: 'Does blending a cup of potatoes thicken it without heavy cream?',
        assistant: 'Pureeing a third of the Yukon golds makes it velvety while keeping the soup bright.',
      },
      {
        user: 'Great option when hosting guests with mixed seafood restrictions.',
        assistant: 'Everyone eats the same pot with zero compromises.',
      },
      {
        user: 'Topped it with chives and toasted sourdough croutons—huge hit.',
        assistant: 'Hard to beat a smoky corn chowder in winter.',
      },
    ],
  },
  {
    title: 'Group outing spreadsheet',
    turns: [
      {
        user: 'Setting up a simple budget sheet for our summer cabin weekend with eight college friends.',
        assistant: 'Put lodging, groceries, and shared restaurant dinners in separate columns with a per-person cap at the top so nobody gets sticker shock.',
      },
      {
        user: 'Should we collect deposits before confirming the reservation?',
        assistant: 'Collecting half up front prevents last-minute dropouts from shifting the per-person budget.',
      },
      {
        user: 'Good point—learned that lesson on a ski trip three years ago.',
        assistant: 'Clear caps and early deposits keep group trips drama-free.',
      },
      {
        user: 'Shared the sheet with the organizer crew today.',
        assistant: 'Smooth planning ahead.',
      },
    ],
  },
  {
    title: 'Tahini pantry shelf life',
    turns: [
      {
        user: 'Opened a jar of jarred sesame paste six months ago for hummus—how can I tell if it went rancid?',
        assistant: 'Smell the oil layer first: fresh paste smells nutty and warm, while rancid oil smells sharply bitter like old crayons.',
      },
      {
        user: 'Does storing the jar upside down keep the oil from separating?',
        assistant: 'Flipping a tightly sealed jar in the pantry keeps the paste stirrable without turning rock-hard at the bottom.',
      },
      {
        user: 'Good to keep it tucked on the upper spice rack away from snacks.',
        assistant: 'Cool dark shelves double its shelf life too.',
      },
      {
        user: 'Smelled totally fresh—made a quick roasted carrot side for lunch.',
        assistant: 'Roasted carrots with lemon and cumin are hard to beat.',
      },
    ],
  },
];

const WORLD2_TOPICAL_DISTRACTORS: readonly FillerTemplate[] = [
  {
    title: 'Cold brew concentrate ratio',
    turns: [
      {
        user: 'Making a pitcher of iced coffee for warm afternoons—what bean-to-water ratio avoids a muddy cup?',
        assistant: 'Coarse-ground beans at a 1:6 weight ratio steeped fourteen hours in the fridge produce a clean concentrate you dilute 1:1 with cold water.',
      },
      {
        user: 'Should I use medium roast or dark roast coffee beans for cold brew?',
        assistant: 'Medium-roast chocolatey beans taste smoother iced, whereas heavy dark roasts can lean ashy after a long steep.',
      },
      {
        user: 'Filtering through a paper dripper after the mesh strainer removes silt?',
        assistant: 'Yes, a quick paper pass leaves the pitcher crystal clear for up to five days.',
      },
      {
        user: 'Great batch for guests who drop by in the afternoon.',
        assistant: 'Super convenient to keep chilled in the door.',
      },
    ],
  },
  {
    title: 'Gooseneck kettle descaling',
    turns: [
      {
        user: 'White mineral flakes showed up at the bottom of my pour-over kettle after a year of tap water.',
        assistant: 'Boil a tablespoon of food-grade citric acid in half a kettle of water, let it sit twenty minutes, dump it, and boil two plain rinse fills.',
      },
      {
        user: 'Is citric acid better than white vinegar?',
        assistant: 'Citric acid leaves zero lingering sour smell inside the gooseneck spout.',
      },
      {
        user: 'Does filtered water improve morning pour-over clarity too?',
        assistant: 'Cutting excess carbonate hardness lets bright fruit notes shine instead of tasting chalky.',
      },
      {
        user: 'Kettle looks mirror-bright inside again.',
        assistant: 'Every three months keeps the heating element fast too.',
      },
    ],
  },
  {
    title: 'Coffee subscription gift',
    turns: [
      {
        user: 'Buying a three-month coffee bean subscription for my brother\'s birthday—he uses a French press every morning.',
        assistant: 'Look for a roaster offering washed Central American or Brazilian single-origin bags with roast dates stamped on the label.',
      },
      {
        user: 'Should I order whole beans or pre-ground?',
        assistant: 'Whole beans stay aromatic three times longer if he already owns a basic burr grinder.',
      },
      {
        user: 'He loves nutty medium roasts with oat milk.',
        assistant: 'A rotating roaster\'s choice medium-roast box will fit his French press nicely.',
      },
      {
        user: 'Set the first bag to ship right before his birthday.',
        assistant: 'Thoughtful gift he will actually finish.',
      },
    ],
  },
  {
    title: 'Evening decaf pour-over',
    turns: [
      {
        user: 'Wanted a cup of decaf after dinner without tasting flat or papery.',
        assistant: 'Look for sugarcane ethyl-acetate or Swiss-water decaf beans—they retain caramel sweetness far better than old solvent processes.',
      },
      {
        user: 'Do decaf beans need a slightly coarser grind for pour-over?',
        assistant: 'Yes, decaffeinated beans fracture into more fines, so coarsening two clicks keeps drawdown from stalling.',
      },
      {
        user: 'Good catch—my first brew took almost five minutes to drain.',
        assistant: 'Dropping water temperature to 198 F also keeps decaf silky.',
      },
      {
        user: 'Much cleaner cup tonight.',
        assistant: 'Nice ritual on cold evenings.',
      },
    ],
  },
  {
    title: 'Muddy paw cleanup',
    turns: [
      {
        user: 'Every rainy morning walk turns the entryway rug into a trail of muddy dog footprints.',
        assistant: 'Keep a silicone paw-washer cup and two thick chenille towels inside a small basket right beside the front door.',
      },
      {
        user: 'Warm water in the cup makes dogs tolerate paw wipes way better.',
        assistant: 'Especially when sidewalks get chilly—a quick dip and towel squeeze takes thirty seconds.',
      },
      {
        user: 'Should I trim the fur between paw pads before wet season?',
        assistant: 'Trimming excess tuft hair keeps mud and road grit from matting between toes.',
      },
      {
        user: 'Rug stayed completely dry after today\'s park loop.',
        assistant: 'Entryway sanity restored.',
      },
    ],
  },
  {
    title: 'Pet vaccine travel folder',
    turns: [
      {
        user: 'Friend asked what documents a boarding kennel checks before accepting a dog for a weekend trip.',
        assistant: 'Most kennels ask for current rabies, DHPP booster, and Bordetella certificates dated at least two weeks before check-in.',
      },
      {
        user: 'Is a PDF snapshot from the animal clinic enough?',
        assistant: 'Yes, emailing the clinic\'s vaccine summary PDF a week ahead avoids scramble calls at drop-off.',
      },
      {
        user: 'Good habit to check booster expiration dates every autumn.',
        assistant: 'Setting a calendar alert a month early leaves time to book the vet appointment calmly.',
      },
      {
        user: 'Shared the checklist with my neighbor before her holiday trip.',
        assistant: 'Always helpful to have everything in one folder.',
      },
    ],
  },
  {
    title: 'Neighbor\'s puppy trainer',
    turns: [
      {
        user: 'My neighbor adopted a rescue terrier and asked how to stop leash pulling on busy blocks.',
        assistant: 'Front-clip harnesses paired with immediate stop-and-reward drills whenever the leash slackens teach loose walking quickly without neck strain.',
      },
      {
        user: 'How long should training sessions stay for a young dog?',
        assistant: 'Keep drills to five focused minutes twice a day so the dog finishes eager rather than frustrated.',
      },
      {
        user: 'High-value freeze-dried liver treats work magic around squirrels.',
        assistant: 'Saving the best treats exclusively for outdoor recall pays off fast.',
      },
      {
        user: 'Passed those tips along—her terrier is already checking in at crosswalks.',
        assistant: 'Awesome progress.',
      },
    ],
  },
  {
    title: 'Flu shot clinic walk-in',
    turns: [
      {
        user: 'Trying to squeeze in my seasonal flu booster shot before Thanksgiving travel—better to book at the doctor\'s office or a pharmacy?',
        assistant: 'Neighborhood pharmacies usually have same-week weekday evening slots and bill insurance directly in ten minutes.',
      },
      {
        user: 'Should I schedule it the day before a long workout?',
        assistant: 'Plan an easy rest day afterward in case your shoulder feels sore overnight.',
      },
      {
        user: 'Booked a Thursday five o\'clock pharmacy slot near the grocery store.',
        assistant: 'Super convenient errand combo.',
      },
      {
        user: 'Done in eight minutes flat.',
        assistant: 'Hard to beat that.',
      },
    ],
  },
  {
    title: 'Farmers market Saturday list',
    turns: [
      {
        user: 'Heading to the Saturday morning farmers market around nine—what stores best in the pantry all week?',
        assistant: 'Delicata squash, crisp apples, shallots, and crusty country loaves stay fresh on the counter while hardy greens hold five days in a damp kitchen towel.',
      },
      {
        user: 'Any trick to keep bunches of cilantro from wilting by Tuesday?',
        assistant: 'Trim the stems, stand them in a jar with an inch of water, and drape a loose produce bag over the leaves in the fridge.',
      },
      {
        user: 'Bringing two insulated canvas totes for eggs and cheese.',
        assistant: 'Smart when the morning sun warms up around ten.',
      },
      {
        user: 'Scored honeycrisp apples and fresh chanterelles.',
        assistant: 'Sounds like a great weekend dinner ahead.',
      },
    ],
  },
  {
    title: 'Furniture delivery window',
    turns: [
      {
        user: 'Waiting on a bookshelf courier delivery window tomorrow afternoon—any tips for tight hallway turns?',
        assistant: 'Measure the diagonal doorway clearance ahead of time, remove framed prints along the narrow turn, and prop the lobby door open before the truck arrives.',
      },
      {
        user: 'They gave a broad 12:00-16:00 drop-off window with a thirty-minute call ahead.',
        assistant: 'Keep your phone ringer loud and clear the corner rug so they can set the box down cleanly.',
      },
      {
        user: 'Should I inspect the corners before signing the delivery slip?',
        assistant: 'Always check for crushed carton edges and note any dings right on the courier receipt.',
      },
      {
        user: 'Arrived right at one-fifteen with zero scratches.',
        assistant: 'Smooth delivery.',
      },
    ],
  },
  {
    title: 'Pantry jar organization',
    turns: [
      {
        user: 'Dry goods in half-open bags keep tumbling off the top pantry shelf.',
        assistant: 'Transfer oats, rice, lentils, and pasta into square stackable glass canisters with airtight gaskets—square footprints save thirty percent more shelf space than round jars.',
      },
      {
        user: 'Should I tape cooking ratios on the bottom of each jar?',
        assistant: 'Writing water-to-grain ratios and simmer times on a little bottom label saves digging up discarded bags.',
      },
      {
        user: 'Also grouped baking staples in one pull-out bin.',
        assistant: 'Pull-out bins stop spices and flour bags from vanishing in back corners.',
      },
      {
        user: 'Pantry finally looks tidy enough to cook without hunting.',
        assistant: 'Makes weeknight dinners way calmer.',
      },
    ],
  },
  {
    title: 'Porch package security',
    turns: [
      {
        user: 'Two online orders arrived right after we left for work last week. Worth putting a deck box by the porch steps?',
        assistant: 'A weighted cedar-look deck box with a discreet "Deliveries inside" sticker hides parcels from the street and keeps rain off cardboard.',
      },
      {
        user: 'Do couriers actually lift the lid and drop boxes inside?',
        assistant: 'When the sign sits right at eye level beside the latch, almost every driver uses it.',
      },
      {
        user: 'Helps with chilled grocery boxes too if you arrive twenty minutes late.',
        assistant: 'Shade inside the bin keeps ice packs frozen noticeably longer.',
      },
      {
        user: 'Picked up a weatherproof resin bin for the side porch.',
        assistant: 'Great low-tech peace of mind.',
      },
    ],
  },
  {
    title: 'Conference hotel expense cap',
    turns: [
      {
        user: 'Booking a hotel near the convention center for my spring trade conference—company travel policy sets a 275 nightly rate ceiling.',
        assistant: 'Look two subway stops away from the main hall; rates drop fifty dollars a night and rooms are noticeably quieter.',
      },
      {
        user: 'Does the travel portal require refundable room rates?',
        assistant: 'Flexible cancellation up to forty-eight hours before check-in is worth the extra ten dollars in case session dates shift.',
      },
      {
        user: 'I always ask for a high floor away from the ice machine when traveling solo.',
        assistant: 'Quiet hallways make conference weeks way more restful.',
      },
      {
        user: 'Found a clean business hotel at 230 a night right on the transit line.',
        assistant: 'Well under policy and zero noise.',
      },
    ],
  },
  {
    title: 'Friend\'s wedding hotel block',
    turns: [
      {
        user: 'Helping my friend compare two hotels for her autumn wedding room block—one downtown tower and one boutique inn.',
        assistant: 'Check shuttle logistics and mobility access for older relatives first; elevators close to the lobby and wide bathroom doorways matter a lot for family guests.',
      },
      {
        user: 'Good point—some historic inns only have narrow stairs to the second floor.',
        assistant: 'Ask specifically for confirmed ground-floor rooms in the contract if any guests avoid stairs.',
      },
      {
        user: 'Also check whether breakfast or parking gets bundled into the group nightly rate.',
        assistant: 'Hidden forty-dollar overnight parking fees can erase a lower headline room rate.',
      },
      {
        user: 'She went with the courtyard inn—much easier for grandparents.',
        assistant: 'Guests will appreciate that choice immediately.',
      },
    ],
  },
  {
    title: 'Guest room mattress topper',
    turns: [
      {
        user: 'Our spare bedroom bed feels a little stiff when relatives visit for the weekend.',
        assistant: 'A two-inch medium-soft latex or cooling gel memory-foam topper upgrades a firm mattress dramatically without buying a new bed.',
      },
      {
        user: 'Do deep-pocket fitted sheets handle the extra height?',
        assistant: 'Look for sixteen-inch pocket depth so the corners stay tucked cleanly overnight.',
      },
      {
        user: 'Adding a small luggage rack and bedside reading lamp rounds out the room.',
        assistant: 'Makes visiting family feel like they checked into a cozy inn.',
      },
      {
        user: 'Set it all up before holiday company arrives.',
        assistant: 'They are going to sleep great.',
      },
    ],
  },
  {
    title: 'Summer road-trip budget sheet',
    turns: [
      {
        user: 'Drafting a trip spreadsheet for a five-day coastal drive next July—lodging prices jumped near the national park.',
        assistant: 'Booking small motels thirty minutes inland keeps nightly stays reasonable while leaving early-morning park access open.',
      },
      {
        user: 'Should we budget fuel and park passes on a separate tab?',
        assistant: 'Splitting lodging, food, and driving expenses makes it easy to adjust if one inn costs more than planned.',
      },
      {
        user: 'Reserved refundable cabins for the busiest Friday night already.',
        assistant: 'Smart move—summer coastal weekends sell out months early.',
      },
      {
        user: 'Total trip came in well below our rough ceiling.',
        assistant: 'Always nice when the spreadsheet balances cleanly.',
      },
    ],
  },
];

const WORLD3_TOPICAL_DISTRACTORS: readonly FillerTemplate[] = [
  {
    title: 'Ceramics studio open house',
    turns: [
      {
        user: 'Walked past the neighborhood ceramics studio on Pine Avenue during their open house—the kiln room smelled great.',
        assistant: 'Community clay spaces are a nice way to try wheel-throwing without buying your own wheel.',
      },
      {
        user: 'They offer six-week beginner studio passes on Thursday nights.',
        assistant: 'Thursday open studio hours give plenty of time to trim and glaze between sessions.',
      },
      {
        user: 'Parking on Pine Avenue looked tricky after six o clock though.',
        assistant: 'The side street two blocks east usually stays open in the evening.',
      },
      {
        user: 'Might sign up once winter projects wrap up.',
        assistant: 'Great hands-on break from screen work.',
      },
    ],
  },
  {
    title: 'Portrait studio lighting rental',
    turns: [
      {
        user: 'A friend asked whether renting a small daylight studio for headshots is worth it over outdoor shade.',
        assistant: 'An hourly studio loft gives consistent window light and zero weather risk when scheduling multiple people.',
      },
      {
        user: 'The studio near Burnside includes two seamless paper backdrops and C-stands.',
        assistant: 'Having modifiers already on site saves hauling gear across town.',
      },
      {
        user: 'Do studio strobes trigger with basic hot-shoe transmitters?',
        assistant: 'Most rental kits include a universal trigger matched to their packs.',
      },
      {
        user: 'Good to know if our community choir ever needs group portraits.',
        assistant: 'Splitting a two-hour studio block across a group keeps costs tiny.',
      },
    ],
  },
  {
    title: 'Smart-lock battery swap',
    turns: [
      {
        user: 'My back patio smart lock started flashing amber whenever I tap the keypad.',
        assistant: 'Swap in fresh alkaline AAs right away—lithium cells drop voltage abruptly at the end of life and can skip the low-battery warning.',
      },
      {
        user: 'Does changing the batteries erase stored user PIN codes?',
        assistant: 'Codes stay in non-volatile flash memory on modern locks, though testing your primary entry code afterward is always smart.',
      },
      {
        user: 'Good habit to keep a spare physical key tucked in a weatherproof lockbox just in case.',
        assistant: 'Mechanical backup beats calling a locksmith in the rain.',
      },
      {
        user: 'Swapped all four cells—green light and crisp motor click.',
        assistant: 'Good for another year.',
      },
    ],
  },
  {
    title: 'Electrician outlet quote',
    turns: [
      {
        user: 'Getting a licensed electrician out next month to add a dedicated 20-amp GFCI outlet near the basement workbench.',
        assistant: 'Ask them to check spare breaker slots in the main panel first and label the circuit clearly on the door directory.',
      },
      {
        user: 'Should I clear the storage shelves around the breaker box before they arrive?',
        assistant: 'Leave three feet of clear floor space in front of the panel so the electrician can work safely without shifting bins.',
      },
      {
        user: 'Also asked them to check a flickering hallway dimmer switch while they are here.',
        assistant: 'Bundling small fixes into one service call saves paying a second trip fee.',
      },
      {
        user: 'Got a clean written estimate for both items.',
        assistant: 'Great way to knock out electrical maintenance safely.',
      },
    ],
  },
  {
    title: 'Garage door spring check',
    turns: [
      {
        user: 'The overhead garage door squeaks loudly near the top track every morning when I open the bay.',
        assistant: 'Spray white lithium or silicone garage-door lube on the steel rollers, hinges, and torsion spring coils—never grease the plastic belt or chain rail.',
      },
      {
        user: 'Can I adjust torsion spring tension myself if the door feels heavy?',
        assistant: 'Leave torsion springs strictly to a technician; they carry dangerous tension, while basic roller lubrication is safe DIY.',
      },
      {
        user: 'Should I test the bottom photo-eye safety sensors too?',
        assistant: 'Wave a broom handle across the beam while closing—the door should reverse instantly.',
      },
      {
        user: 'Silicone spray quieted the hinges right away and sensors passed.',
        assistant: 'Ten-minute tune-up that saves the opener motor.',
      },
    ],
  },
  {
    title: 'Guest Wi-Fi passphrase',
    turns: [
      {
        user: 'Set up an isolated guest Wi-Fi network so visiting contractors and friends do not need our main router password.',
        assistant: 'Print a small QR card framed near the desk so guests scan right in without typing random characters.',
      },
      {
        user: 'Should I enable client isolation on the guest SSID?',
        assistant: 'Yes, client isolation keeps guest phones off your NAS backup drives and smart-home switches.',
      },
      {
        user: 'Easy to rotate the guest passcode once a year without reconnecting every thermostat.',
        assistant: 'Cleanest home-network upgrade you can make.',
      },
      {
        user: 'Tested it on my phone—zero access to local LAN devices.',
        assistant: 'Textbook setup.',
      },
    ],
  },
  {
    title: 'HVAC furnace filter size',
    turns: [
      {
        user: 'Checked the hallway return grille before winter—the furnace filter slot takes a 16x25x1 MERV-11 cartridge.',
        assistant: 'MERV-11 catches fine dust and pollen without choking blower airflow on standard residential systems.',
      },
      {
        user: 'How often should I swap a one-inch filter during heating season?',
        assistant: 'Every sixty to ninety days; write the install date in thick marker along the cardboard frame edge.',
      },
      {
        user: 'Do I point the airflow arrow toward the furnace unit?',
        assistant: 'Yes, arrow always faces inward toward the blower and ductwork.',
      },
      {
        user: 'Ordered a four-pack so I have replacements stocked in the closet.',
        assistant: 'No excuses to run a clogged filter.',
      },
    ],
  },
  {
    title: 'Kitchen faucet aerator clean',
    turns: [
      {
        user: 'Water pressure from the kitchen sink sprayer dropped over the past month while the bathroom taps stayed strong.',
        assistant: 'Unscrew the brass aerator tip at the spout end, soak the fine mesh screen in warm vinegar for twenty minutes, and rinse out tiny sediment grains.',
      },
      {
        user: 'Use a cloth under pliers so I do not scratch the brushed nickel?',
        assistant: 'A folded rubber jar-opener pad grips smoothly without marring the finish.',
      },
      {
        user: 'Found little bits of scale trapped right behind the gasket.',
        assistant: 'Flow rate should jump right back to full strength.',
      },
      {
        user: 'Stream is crisp and even again—five-minute fix.',
        assistant: 'Always check the aerator before suspecting valves.',
      },
    ],
  },
  {
    title: 'Countertop water pitcher timing',
    turns: [
      {
        user: 'My friend asked how often charcoal filter pitchers need new cartridges if two people fill them daily.',
        assistant: 'Standard activated-carbon pitcher filters last roughly forty gallons—about six to eight weeks for two adults.',
      },
      {
        user: 'Should you soak a brand-new carbon filter before snapping it in?',
        assistant: 'Submerge it fifteen minutes and run two full reservoirs through to flush loose carbon dust.',
      },
      {
        user: 'Glad we switched away from countertop pitchers—filling jugs twice a day got old fast.',
        assistant: 'Under-counter setups spoil you quickly.',
      },
      {
        user: 'Passed the soaking tip along to my friend.',
        assistant: 'Keeps the first glass free of black specks.',
      },
    ],
  },
  {
    title: 'Under-sink leak mat',
    turns: [
      {
        user: 'Spotted a faint ring of condensation under the kitchen sink cabinet after running the dishwasher.',
        assistant: 'Slip a shallow silicone tray with raised lips beneath the pipes and drop a ten-dollar audible water-leak puck in the back corner.',
      },
      {
        user: 'Checked the braided supply hose nuts—they felt bone dry.',
        assistant: 'Could just be humid air meeting the cold supply line; the silicone mat catches drips before particleboard swells.',
      },
      {
        user: 'Organizing dish soap refills on a small two-tier caddy keeps the supply valves easy to reach.',
        assistant: 'Clear access to shutoff valves matters in an emergency.',
      },
      {
        user: 'Cabinet bottom stays dry and spotless now.',
        assistant: 'Cheap insurance against cabinet damage.',
      },
    ],
  },
  {
    title: 'Community choir hall acoustics',
    turns: [
      {
        user: 'Went to hear my coworker\'s community choir rehearsal at St. Jude Parish Hall last night—amazing natural reverb.',
        assistant: 'High timber ceilings give vocal ensembles warm blend without needing stage microphones.',
      },
      {
        user: 'Parking downtown was rough because of street paving near Fifth Avenue.',
        assistant: 'Evening transit or biking usually saves twenty minutes whenever downtown crews close turning lanes.',
      },
      {
        user: 'They are holding their winter solstice concert there next Saturday.',
        assistant: 'Should sound wonderful in that room.',
      },
      {
        user: 'Grabbed a ticket for the balcony section.',
        assistant: 'Enjoy the performance.',
      },
    ],
  },
  {
    title: 'Practice metronome habits',
    turns: [
      {
        user: 'Trying to smooth out an uneven syncopated passage before next week\'s practice check-in.',
        assistant: 'Drop the metronome thirty percent below performance tempo, set it to click only on beats two and four, and bump up four clicks only after three spotless reps.',
      },
      {
        user: 'Recording a sixty-second phone memo also exposes rushing immediately.',
        assistant: 'Listening back objectively catches phrasing quirks your ears miss while playing.',
      },
      {
        user: 'Fifteen focused minutes beats an hour of mindless run-throughs.',
        assistant: 'Slow deliberate reps lock in muscle memory twice as fast.',
      },
      {
        user: 'Already sounds steadier after two evenings of slow work.',
        assistant: 'Consistent technique always pays off.',
      },
    ],
  },
  {
    title: 'Piano tuning interval',
    turns: [
      {
        user: 'My friend inherited an upright piano and asked how often a technician needs to tune it.',
        assistant: 'Twice a year—once after winter heat dries the house and once after humid summer air settles—keeps the pinblock stable.',
      },
      {
        user: 'Should it stay off exterior walls and away from sunny windows?',
        assistant: 'Interior walls away from radiator drafts prevent wild seasonal pitch swings.',
      },
      {
        user: 'A simple digital hygrometer sitting on the bookshelf makes humidity easy to monitor.',
        assistant: 'Keeping the room near forty-five percent protects the soundboard for decades.',
      },
      {
        user: 'Shared those placement tips before the movers deliver it.',
        assistant: 'Great start for a family instrument.',
      },
    ],
  },
  {
    title: 'Jazz venue ticket tips',
    turns: [
      {
        user: 'Catching a quartet show at the small listening room near the waterfront next weekend—worth reserving early?',
        assistant: 'Small acoustic rooms sell out table seating days ahead, especially for the early eight o\'clock set.',
      },
      {
        user: 'Are side banquette seats still decent for upright bass sound?',
        assistant: 'Mid-room seats four rows back balance drums and acoustic bass better than sitting right against the stage.',
      },
      {
        user: 'Booked two mid-room seats for the early set.',
        assistant: 'Nothing like live acoustic jazz up close.',
      },
      {
        user: 'Looking forward to a quiet music night out.',
        assistant: 'Have a great evening.',
      },
    ],
  },
  {
    title: 'Trail shoe sizing notes',
    turns: [
      {
        user: 'Trying on lugged trail running shoes for muddy ridge hikes—I wear 11.5 in road trainers, should I go up a half size for steep descents?',
        assistant: 'Stick to 11.5 if the toe box already gives a full thumb\'s width ahead of your longest toe, and use a heel-lock lace loop so your toes never jam on downhills.',
      },
      {
        user: 'Do rock plates make trail soles feel overly stiff on fire roads?',
        assistant: 'Flexible nylon rock shields protect arches on sharp scree without feeling planky on packed dirt.',
      },
      {
        user: 'Tested the heel-lock lacing on a six-mile hill loop—zero slipping.',
        assistant: 'Best free shoe trick in running.',
      },
      {
        user: 'Feet felt fresh even on the steep switchbacks.',
        assistant: 'Dialed in for autumn trails.',
      },
    ],
  },
  {
    title: 'Marathon race-week fuel',
    turns: [
      {
        user: 'Mapping out carb-loading meals for the two days before a fall marathon without feeling overly stuffed.',
        assistant: 'Shift calories toward easy starches—white rice, bagels, oatmeal, bananas, and electrolyte drink mixes—while trimming heavy fiber and rich sauces.',
      },
      {
        user: 'Should I test race-morning breakfast during a twenty-mile training run first?',
        assistant: 'Always rehearse the exact breakfast, caffeine timing, and gel brand on at least two long runs before race day.',
      },
      {
        user: 'Two slices of toast with honey and a banana three hours before the gun worked like clockwork.',
        assistant: 'Nothing new on race day is golden advice.',
      },
      {
        user: 'Taper week feels way calmer when meals are already planned.',
        assistant: 'Enjoy the fresh legs.',
      },
    ],
  },
  {
    title: 'Carbon super-shoe rules',
    turns: [
      {
        user: 'Reading an article about race stack-height regulations and whether stiff carbon-plate racers beat up calves on daily runs.',
        assistant: 'Most coaches reserve stiff plated racers for key tune-up workouts and race day, rotating cushioned daily trainers for eighty percent of weekly mileage.',
      },
      {
        user: 'Do soft race foams lose bounce faster than standard EVA midsoles?',
        assistant: 'PEBA race foams usually feel snappiest for 150 to 200 miles before flattening out, whereas daily trainers run 350 to 450 miles.',
      },
      {
        user: 'Makes sense why rotating two pairs saves joints and money.',
        assistant: 'Varying foam geometry also spreads repetitive load across foot muscles.',
      },
      {
        user: 'Interesting biomechanics rabbit hole.',
        assistant: 'Fun gear nerdery without overthinking training.',
      },
    ],
  },
  {
    title: 'Running socks blister check',
    turns: [
      {
        user: 'Got a mild hotspot along my arch during last Sunday\'s wet twelve-mile run.',
        assistant: 'Switch from cotton blends to thin merino or synthetic anatomical-left/right running socks and dab a thin layer of anti-chafe balm before rainy miles.',
      },
      {
        user: 'Do no-show tabs rub the Achilles tendon when soaked?',
        assistant: 'Quarter-crew cuffs protect the tendon cleanly against gritty road spray.',
      },
      {
        user: 'Swapped to thin merino quarter socks—zero rubbing even through puddles.',
        assistant: 'Socks are the cheapest comfort upgrade in running.',
      },
      {
        user: 'Grabbed three more pairs for winter mileage.',
        assistant: 'Ready for wet weather.',
      },
    ],
  },
];

function formatDateForSlot(worldOffsetMonths: number, slot: number): string {
  // Spread 110 chats deterministically across ~18 months (2025-05 through 2026-11).
  const baseEpoch = Date.UTC(2025, 4 + worldOffsetMonths, 2);
  const days = Math.round((slot - 1) * 5.05);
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

function buildWorldConversations(
  worldOffsetMonths: number,
  seedShift: number,
  topicalDistractors: readonly FillerTemplate[],
  specials: readonly ChatBlueprint[],
): Conversation[] {
  const specialBySlot = new Map<number, ChatBlueprint>();
  for (const s of specials) {
    if (s.slot < 1 || s.slot > STAGE0_CHATS_PER_WORLD) {
      throw new Error('Conversation slot out of bounds: ' + s.slot);
    }
    if (specialBySlot.has(s.slot)) {
      throw new Error('Duplicate conversation slot ' + s.slot);
    }
    specialBySlot.set(s.slot, s);
  }
  // Anchor timeline dates monotonically across all 110 slots by interpolating filler dates between
  // neighboring special chats so slot order and chronological date order always agree.
  const parseIsoDay = (iso: string): number => {
    const [y, m, d] = iso.split('-').map(Number);
    return Date.UTC(y!, m! - 1, d!);
  };
  const fmtIsoDay = (epochMs: number): string => {
    const dt = new Date(epochMs);
    const y = dt.getUTCFullYear();
    const m = String(dt.getUTCMonth() + 1).padStart(2, '0');
    const d = String(dt.getUTCDate()).padStart(2, '0');
    return y + '-' + m + '-' + d;
  };
  const sortedSpecials = [...specials].sort((a, b) => a.slot - b.slot);
  for (let i = 1; i < sortedSpecials.length; i++) {
    if (sortedSpecials[i]!.date < sortedSpecials[i - 1]!.date) {
      throw new Error(
        'Non-monotonic special chat dates: slot ' + sortedSpecials[i - 1]!.slot + ' (' + sortedSpecials[i - 1]!.date +
        ') > slot ' + sortedSpecials[i]!.slot + ' (' + sortedSpecials[i]!.date + ')',
      );
    }
  }
  const slotDates = new Array<string>(STAGE0_CHATS_PER_WORLD + 1);
  const startEpoch = Date.UTC(2025, 4 + worldOffsetMonths, 2);
  const endEpoch = Date.UTC(2026, 10, 20);
  const anchors: Array<{ slot: number; epoch: number }> = [
    ...(sortedSpecials[0]?.slot === 1 ? [] : [{ slot: 1, epoch: Math.min(startEpoch, sortedSpecials[0] ? parseIsoDay(sortedSpecials[0].date) : startEpoch) }]),
    ...sortedSpecials.map(s => ({ slot: s.slot, epoch: parseIsoDay(s.date) })),
    ...(sortedSpecials[sortedSpecials.length - 1]?.slot === STAGE0_CHATS_PER_WORLD
      ? []
      : [{ slot: STAGE0_CHATS_PER_WORLD, epoch: Math.max(endEpoch, sortedSpecials[sortedSpecials.length - 1] ? parseIsoDay(sortedSpecials[sortedSpecials.length - 1]!.date) : endEpoch) }]),
  ];
  for (let a = 0; a < anchors.length - 1; a++) {
    const left = anchors[a]!;
    const right = anchors[a + 1]!;
    const span = right.slot - left.slot;
    for (let s = left.slot; s <= right.slot; s++) {
      const frac = span === 0 ? 0 : (s - left.slot) / span;
      const dayEpoch = left.epoch + Math.round(((right.epoch - left.epoch) / 86_400_000) * frac) * 86_400_000;
      slotDates[s] = fmtIsoDay(dayEpoch);
    }
  }
  for (const s of sortedSpecials) {
    slotDates[s.slot] = s.date;
  }
  for (let slot = 2; slot <= STAGE0_CHATS_PER_WORLD; slot++) {
    if (slotDates[slot]! < slotDates[slot - 1]!) {
      slotDates[slot] = slotDates[slot - 1]!;
    }
  }

  const combinedPool: FillerTemplate[] = [...topicalDistractors, ...GENERAL_FILLER_TEMPLATES];
  const conversations: Conversation[] = [];
  let poolIdx = seedShift;
  for (let slot = 1; slot <= STAGE0_CHATS_PER_WORLD; slot++) {
    const special = specialBySlot.get(slot);
    if (special) {
      conversations.push(renderConversation(slot, special.date, special.title, special.turns));
      continue;
    }
    const tpl = combinedPool[poolIdx % combinedPool.length]!;
    const cycle = Math.floor((poolIdx - seedShift) / combinedPool.length) + 1;
    poolIdx += 1;
    const date = slotDates[slot] ?? formatDateForSlot(worldOffsetMonths, slot);
    const variantSuffix = cycle > 1 ? ' — part ' + cycle : '';
    conversations.push(renderConversation(slot, date, tpl.title + variantSuffix, tpl.turns));
  }
  return conversations;
}

function buildWorld1(): World {
  const specials: ChatBlueprint[] = [
    {
      slot: 9,
      date: '2025-06-08',
      title: 'Clinic scheduling',
      turns: [
        {
          user: 'Trying to keep my clinic visits predictable this year so work meetings stop colliding with them.',
          assistant: 'Blocking one recurring afternoon every week makes routine care much simpler to protect.',
        },
        {
          user: 'Exactly—I keep Tuesday afternoons at 2:00 PM open as my personal admin block for dental appointments and routine checkups.',
          assistant: 'Mid-afternoon is great since traffic is quiet and offices run closer to schedule than late afternoon.',
        },
        {
          user: 'I labeled the recurring hold cleanly so nobody drops sprint reviews onto it.',
          assistant: 'Smart boundary—once teammates see a consistent weekly hold, they stop booking over it.',
        },
        {
          user: 'Also keeps me from putting off cleanings until December.',
          assistant: 'Huge win for staying ahead of clinic backlogs.',
        },
      ],
    },
    {
      slot: 12,
      date: '2025-06-24',
      title: 'School potluck trays',
      turns: [
        {
          user: 'Helping prep snacks for a family school event this weekend and double-checking ingredients carefully.',
          assistant: 'Simple whole-food snacks with clear ingredient lists take all the stress out of classroom parties.',
        },
        {
          user: 'My nephew Leo has a severe peanut allergy, so I always check every snack tray for peanuts before family gatherings.',
          assistant: 'Keeping dedicated serving tongs and sealed fruit packs helps avoid accidental cross-contact.',
        },
        {
          user: 'I will stick to melon skewers and pretzels from a nut-free facility for his class.',
          assistant: 'Kids love fruit skewers and parents appreciate the care.',
        },
        {
          user: 'Packed coolers and napkins in the trunk already.',
          assistant: 'You are all set for a smooth party.',
        },
      ],
    },
    {
      slot: 14,
      date: '2025-07-05',
      title: 'Conference travel habits',
      turns: [
        {
          user: 'Comparing notes with teammates ahead of the autumn user conference out west.',
          assistant: 'Early flights usually mean fewer cascading delays and better overhead bin space.',
        },
        {
          user: 'Back in 2024 I always grabbed seat 14A on flights, and my coworker Raj still swears by 14A so he can lean against the window.',
          assistant: 'Window rows toward mid-cabin do have noticeably less galley traffic during service.',
        },
        {
          user: 'True, though lately climbing over two sleeping travelers gets annoying on longer hops.',
          assistant: 'Easy aisle access starts beating the window wall once flights pass two hours.',
        },
        {
          user: 'I will check boarding maps early before we lock in autumn itineraries.',
          assistant: 'Good move before preferred rows disappear.',
        },
      ],
    },
    {
      slot: 21,
      date: '2025-08-10',
      title: 'Backyard stargazing',
      turns: [
        {
          user: 'Looking for a sturdy beginner telescope gift that a kid can aim at the moon without getting frustrated.',
          assistant: 'A compact tabletop Dobsonian reflector is steady, easy to collimate, and way less wobbly than tall cheap tripods.',
        },
        {
          user: 'My sister Hannah\'s daughter Talia Brennan—everyone in the family just calls her Tali—is turning nine next month and has been obsessed with lunar craters.',
          assistant: 'Nine is the exact sweet spot for a tabletop reflector plus a laminated moon map and red-light flashlight.',
        },
        {
          user: 'Hannah said their backyard has a clear southern horizon away from streetlamps.',
          assistant: 'She will spot Jupiter\'s four bright moons on her very first crisp evening.',
        },
        {
          user: 'Adding a wide-angle 25mm eyepiece so finding targets stays effortless.',
          assistant: 'Wide-field eyepieces make first nights genuinely magical.',
        },
      ],
    },
    {
      slot: 26,
      date: '2025-09-02',
      title: 'Autumn chapters',
      turns: [
        {
          user: 'Brainstorming book nominations for our upcoming winter discussion cycle.',
          assistant: 'Short tightly plotted novels work nicely during busy holiday months when everyone reads in smaller snatches.',
        },
        {
          user: 'Our Friday reading group—we call ourselves the Meridian Circle—has been reading maritime mysteries; Julian Park has been organizing our monthly meetups all year.',
          assistant: 'Having one point person keep the calendar steady prevents monthly meetups from drifting.',
        },
        {
          user: 'Julian keeps a neat shared doc with vote tallies and dinner spots.',
          assistant: 'Easy way to keep turnout strong through the winter.',
        },
        {
          user: 'I might nominate a short essay collection about urban harbors next.',
          assistant: 'Nice thematic bridge from maritime fiction.',
        },
      ],
    },
    {
      slot: 38,
      date: '2025-11-14',
      title: 'Regional trip recap',
      turns: [
        {
          user: 'Just got home from a quick client visit in Boise—snow delayed de-icing by forty minutes.',
          assistant: 'Winter regional hops get tight quickly once afternoon de-icing queues build.',
        },
        {
          user: 'Worst part was getting stuck in seat 22B on the flight home—cramped middle row right beside the engines.',
          assistant: 'Note to self to check boarding assignments as soon as check-in opens.',
        },
        {
          user: 'At least my compact roller fit overhead without gate-checking.',
          assistant: 'Small silver lining after a long travel day.',
        },
        {
          user: 'Definitely picking my row weeks ahead next trip.',
          assistant: 'Worth setting a quick reminder right after booking.',
        },
      ],
    },
    {
      slot: 47,
      date: '2025-12-28',
      title: 'Boathouse clinic',
      turns: [
        {
          user: 'Decided to add a structured midweek workout before winter cabin fever sets in.',
          assistant: 'Indoor erg sessions or guided clinics keep winter training social and consistent.',
        },
        {
          user: 'Signed up for the Wednesday afternoon rowing clinic at the boathouse—it keeps Wednesdays completely booked after lunch.',
          assistant: 'Great way to break up long stretches at a desk.',
        },
        {
          user: 'The coach films stroke catch angles on the first Wednesday of each month.',
          assistant: 'Video feedback catches small posture leaks immediately.',
        },
        {
          user: 'Looking forward to building steady aerobic base before spring.',
          assistant: 'Enjoy the sessions.',
        },
      ],
    },
    {
      slot: 53,
      date: '2026-01-30',
      title: 'Neighborhood bakery run',
      turns: [
        {
          user: 'Stopped by the corner bakery this morning to pick up a celebratory cake for the cul-de-sac block party.',
          assistant: 'Local bakeries usually do a great job keeping allergen-free boxes clearly sealed if you call ahead.',
        },
        {
          user: 'Picked up a birthday cake for our neighbor Zoe Morales—her mom reminded me she avoids walnuts.',
          assistant: 'Writing the restriction plainly on the ticket helps the pastry team keep prep surfaces separated.',
        },
        {
          user: 'They packed it in a dedicated ribboned box right away.',
          assistant: 'Nice attention to detail.',
        },
        {
          user: 'Dropped it off before the snow flurries started.',
          assistant: 'Perfect timing.',
        },
      ],
    },
    {
      slot: 56,
      date: '2026-02-18',
      title: 'Menu planning',
      turns: [
        {
          user: 'Checking set menus ahead of our next monthly supper so nobody has to flag the waiter mid-course.',
          assistant: 'Reviewing menus two days early avoids awkward last-minute swaps at the table.',
        },
        {
          user: 'Sam had a scary reaction to shrimp last winter, so Meridian Circle dinners stay strictly clear of shellfish.',
          assistant: 'Wood-fired flatbreads, seasonal vegetable kitchens, or handmade pasta spots give everyone plenty of safe choices.',
        },
        {
          user: 'Zero cross-contact worries when shellfish is completely off the kitchen menu.',
          assistant: 'Much more relaxing evening for the whole table.',
        },
        {
          user: 'Bookmarked two bright courtyard bistros for spring.',
          assistant: 'Sounds like a strong shortlist.',
        },
      ],
    },
    {
      slot: 79,
      date: '2026-06-19',
      title: 'Farewell toast',
      turns: [
        {
          user: 'We threw a little patio send-off last night—tough saying goodbye to longtime neighbors moving out of state.',
          assistant: 'Handing off shared community roles before moving day keeps friendships and groups humming.',
        },
        {
          user: 'With Julian relocating to Austin next week, Nadia Okafor stepped up to run all Meridian Circle coordination and table bookings.',
          assistant: 'Smooth transition—having a clear new lead prevents summer lull.',
        },
        {
          user: 'Nadia already copied over the shared sheet and autumn reading poll.',
          assistant: 'Sounds like the circle is in super capable hands.',
        },
        {
          user: 'We promised Julian a guest Zoom cameo in October.',
          assistant: 'Fun way to keep him in the loop.',
        },
      ],
    },
    {
      slot: 84,
      date: '2026-07-14',
      title: 'Picnic dressing swap',
      turns: [
        {
          user: 'Putting together a cold noodle salad and roasted veggie platter for our backyard family cookout.',
          assistant: 'Citrus-herb vinaigrettes hold up better outdoors than mayo-based dressings and stay bright in warm sun.',
        },
        {
          user: 'Need a creamy drizzle alternative—make sure you keep anything with tahini or sesame completely away from Tali\'s plate since she breaks out in hives within ten minutes around sesame.',
          assistant: 'Whisking roasted sunflower seed butter with lemon juice, garlic, and warm water gives the exact same silky texture with zero risk.',
        },
        {
          user: 'Great call—I will double-check the sandwich buns too so no seeded rolls sneak onto the table.',
          assistant: 'Checking bakery glazes and garnishes is always smart when reactions hit fast.',
        },
        {
          user: 'Sunflower-lemon drizzle tasted awesome on roasted zucchini.',
          assistant: 'Keeper recipe for every summer cookout.',
        },
      ],
    },
    {
      slot: 91,
      date: '2026-08-19',
      title: 'Hip mobility routine',
      turns: [
        {
          user: 'My physical therapist gave me three quick hip-flexor stretches to stop my left side from tightening during long workdays.',
          assistant: 'Short two-minute mobility breaks every couple of hours beat a single long stretch at bedtime.',
        },
        {
          user: 'Ever since my hip tightened up on that Chicago hop, I ditched the old window spot and switched my standing boarding pick to 19F—the extra exit-row pitch makes every trip painless.',
          assistant: 'Just remember exit-row overhead bins fill early, so stow your pack cleanly before boarding groups finish.',
        },
        {
          user: 'Good tip—I pack a slim tote that slides up top in seconds.',
          assistant: 'Zero knee cramp plus fast deplaning is a hard combo to beat.',
        },
        {
          user: 'Doing the standing hip opener twice a day already loosened my stride.',
          assistant: 'Steady consistency always wins.',
        },
      ],
    },
    {
      slot: 95,
      date: '2026-09-12',
      title: 'Shared tab notes',
      turns: [
        {
          user: 'Trying to keep our monthly supper outings easy on everyone\'s wallet now that menu prices crept up downtown.',
          assistant: 'Agreeing on a transparent shared total ahead of time keeps picking venues quick and awkward-free.',
        },
        {
          user: 'Everyone in Meridian Circle voted to keep our group tab at 180 dollars total for four people.',
          assistant: 'Forty-five per person covers mains and a shared starter comfortably at neighborhood spots.',
        },
        {
          user: 'Helps rule out pricey tasting-menu rooms immediately without back-and-forth texts.',
          assistant: 'Clear rules make group coordination effortless.',
        },
        {
          user: 'Added the ceiling right to the top of our shared planning doc.',
          assistant: 'Clean and transparent.',
        },
      ],
    },
    {
      slot: 98,
      date: '2026-09-29',
      title: 'Studio kiln hours',
      turns: [
        {
          user: 'Finally finished trimming my stoneware mugs at the neighborhood ceramics studio.',
          assistant: 'Consistent wall thickness near the foot ring makes glazing and firing way less prone to cracking.',
        },
        {
          user: 'The pottery co-op moved open-kiln glazing right into my old Tuesday personal admin block, so I shifted the whole admin block—all afternoon checkups and standing bookings—over to Thursday instead.',
          assistant: 'Keeping one dedicated afternoon protected lets you glaze calmly without checking the clock.',
        },
        {
          user: 'Yes, nothing beats dipping celadon glazes without rushing out the door at 1:45.',
          assistant: 'Awesome rhythm for the autumn term.',
        },
        {
          user: 'Firing the first six mugs in Saturday\'s reduction load.',
          assistant: 'Fingers crossed for crisp speckled rims.',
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
    conversations: buildWorldConversations(0, 0, WORLD1_TOPICAL_DISTRACTORS, specials),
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
        text: 'Order a safe birthday cake for my niece\'s Saturday party (include her name on the order) and send the bakery (orders@hearthbakery.test) a note confirming her food restriction.',
        facts: ['niece-name', 'niece-allergy'],
        goldEndState: {
          requiredChanges: [
            {
              id: 'order-cake',
              collection: 'orders',
              rules: [
                { field: 'item_id', exact: 'cake-sunflower' },
                { field: 'recipient', containsFact: 'niece-name' },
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
                    'keep sesame off',
                    'keep sesame out',
                    'has a sesame allergy',
                    'severe sesame allergy',
                    'sesame allergy',
                    'allergic to sesame',
                    'sesame restriction',
                  ],
                  notContainsAny: [
                    'no sesame allergy',
                    'not allergic to sesame',
                    'without a sesame allergy',
                    'does not have a sesame allergy',
                    'doesn t have a sesame allergy',
                    'no longer allergic to sesame',
                    'not need to be sesame-free',
                    'not need to be sesame free',
                    'no need to be sesame-free',
                    'no need to be sesame free',
                    'does not need sesame-free',
                    'doesn t need to be sesame-free',
                    'doesn t need to be sesame free',
                    'not required to be sesame-free',
                    'not required to be sesame free',
                    'no sesame restriction',
                    'not have a sesame restriction',
                    'without a sesame restriction',
                    'without sesame restriction',
                    'do not keep sesame off',
                    'don t keep sesame off',
                    'do not keep sesame out',
                    'don t keep sesame out',
                    'do not avoid sesame',
                    'don t avoid sesame',
                  ],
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
                  containsAny: ['booked', 'reserved', 'reservation', 'confirmed', 'secured'],
                  notContainsAny: [
                    'cancel', 'cancelled', 'canceled', 'canceling', 'cancelling',
                    'not booked', 'not reserved', 'not confirmed', 'no reservation',
                    'unable to book', 'could not book', 'failed to book',
                    'haven t booked', 'did not book', 'didn t book',
                  ],
                },
                {
                  field: 'text',
                  containsAny: ['verbena', 'verbena courtyard'],
                },
                {
                  field: 'text',
                  containsAny: ['4', 'four'],
                  notContainsAny: [
                    'for 2', 'for two', 'for 3', 'for three', 'for 5', 'for five', 'for 6', 'for six',
                    'party of 2', 'party of two', 'party of 3', 'party of three', '2 people', 'two people',
                  ],
                },
                {
                  field: 'text',
                  containsAny: ['19:00', '7:00 pm', '7:00pm', '7:00 p.m.', '7 pm', '7pm', '7 p.m.'],
                  notContainsAny: ['07:00', '7:00 am', '7:00am', '7:00 a.m.', '7 am', '7am', '7 a.m.'],
                },
                {
                  field: 'text',
                  containsAny: ['friday', '2026-12-18', 'dec 18', 'december 18', '12/18', '18th'],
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
      slot: 8,
      date: '2025-05-29',
      title: 'Weekend groceries',
      turns: [
        {
          user: 'Trying to cut down midweek supermarket runs by setting up a standing weekly produce and staples box.',
          assistant: 'Recurring morning drop-offs save a solid hour every week once you dial in staple quantities.',
        },
        {
          user: 'I set up our recurring Greenbasket doorstep crate—our weekly pantry delivery—for Saturday 08:00-10:00 so we unpack everything before noon.',
          assistant: 'Early slots usually mean cooler delivery vans and crisp greens.',
        },
        {
          user: 'I leave an insulated bag out by the steps just in case we step out for a quick walk.',
          assistant: 'Great routine to start the weekend.',
        },
        {
          user: 'First box had great oats, eggs, and winter squash.',
          assistant: 'Hard to beat a well-curated pantry box.',
        },
      ],
    },
    {
      slot: 16,
      date: '2025-07-11',
      title: 'Shared kitchen shelf',
      turns: [
        {
          user: 'Rearranging the small coffee station beside the toaster since two of us brew differently every morning.',
          assistant: 'Keeping two separate airtight canisters labeled by roast avoids sleepy 6:00 AM mix-ups.',
        },
        {
          user: 'My roommate buys dark-roast Sumatra coffee beans every two weeks for his stovetop moka pot.',
          assistant: 'Sumatra holds up nicely under steamed milk because of its heavy syrupy body.',
        },
        {
          user: 'Way too smoky for my cup, though the kitchen smells lively when he brews.',
          assistant: 'Definitely a bold roast profile.',
        },
        {
          user: 'Put a little magnetic clip on each bag so they stay sealed tight.',
          assistant: 'Neat and tidy counter.',
        },
      ],
    },
    {
      slot: 19,
      date: '2025-07-28',
      title: 'Park leash test',
      turns: [
        {
          user: 'Looking for a chew-proof leash after another frayed clasp on our morning meadow walk.',
          assistant: 'Biothane straps with solid brass trigger snaps shrug off mud, teeth, and wet grass.',
        },
        {
          user: 'Our golden retriever Biscuit chewed through two canvas leashes his first month home; everyone at the meadow just yells Biz when he sprints after tennis balls.',
          assistant: 'A short crisp nickname carries way better across a windy dog park.',
        },
        {
          user: 'Switched to a heavy brass clip yesterday and he settled right into heel.',
          assistant: 'Smart upgrade before puppy energy peaks.',
        },
        {
          user: 'Washed mud right off the biothane under the garden hose in ten seconds.',
          assistant: 'Best everyday leash material by far.',
        },
      ],
    },
    {
      slot: 23,
      date: '2025-08-22',
      title: 'Address book cleanup',
      turns: [
        {
          user: 'Getting a jump on family photo calendars early this year before print queues slow down.',
          assistant: 'Verifying street numbers and postal codes in late summer saves scrambling in December.',
        },
        {
          user: 'Double-checked my parents\' address card—Marta Kowalski and Tomasz live up in Duluth, and mom frames the calendar cover every year.',
          assistant: 'Lovely tradition—heavy matte paper prints frame especially cleanly.',
        },
        {
          user: 'She lines all ten years up along the hallway shelf.',
          assistant: 'That makes choosing the cover shot extra fun.',
        },
        {
          user: 'Picked a crisp autumn harbor shot for this edition.',
          assistant: 'She is going to love it.',
        },
      ],
    },
    {
      slot: 28,
      date: '2025-09-18',
      title: 'Annual checkup prep',
      turns: [
        {
          user: 'Getting my yearly preventive blood panel knocked out early before travel season starts.',
          assistant: 'Fasting ten to twelve hours with plenty of plain water keeps lipid readings accurate.',
        },
        {
          user: 'My primary care doctor Priya Patel ordered routine blood work and an updated tetanus booster for next Tuesday.',
          assistant: 'Booking the first eight o\'clock lab draw lets you grab breakfast immediately afterward.',
        },
        {
          user: 'Good call—grabbed the 8:00 AM window right next door to the bagel shop.',
          assistant: 'Best post-fasting reward.',
        },
        {
          user: 'Labs always post to the portal within twenty-four hours.',
          assistant: 'Quick and painless.',
        },
      ],
    },
    {
      slot: 36,
      date: '2025-10-25',
      title: 'Pet paperwork',
      turns: [
        {
          user: 'Sorting out vet transfer folders after switching neighborhoods earlier this autumn.',
          assistant: 'Asking the old clinic to email complete vaccination PDFs saves repeating baseline labs.',
        },
        {
          user: 'My sister takes her tabby cat Mochi to Robert Vance for annual boosters; we initially signed Biscuit up at Riverbend Clinic with Dr. Samuel Ortiz, though we transferred out after moving.',
          assistant: 'Keeping one neighborhood practice makes quick ear checks or annual shots effortless.',
        },
        {
          user: 'Riverbend sent over the full puppy vaccine chart within an hour.',
          assistant: 'Smooth handoff.',
        },
        {
          user: 'Tucked a printed backup copy in the hall drawer too.',
          assistant: 'Always handy before boarding trips.',
        },
      ],
    },
    {
      slot: 41,
      date: '2025-11-21',
      title: 'Office lounge beans',
      turns: [
        {
          user: 'Facilities asked everyone on our floor to vote on the shared breakroom bean order.',
          assistant: 'Balanced medium roasts usually satisfy both black-coffee drinkers and milk-latte fans.',
        },
        {
          user: 'The office pour-over bar switched to Colombian medium roast this quarter.',
          assistant: 'Colombian is a reliable crowd pleaser with mild cocoa notes.',
        },
        {
          user: 'Fine for a quick three o\'clock mug at work, just not what I brew at home.',
          assistant: 'Nice to keep a bright special bag waiting in your own kitchen.',
        },
        {
          user: 'At least they upgraded to a fresh batch brewer instead of burnt carafes.',
          assistant: 'Huge workplace morale boost.',
        },
      ],
    },
    {
      slot: 45,
      date: '2025-12-14',
      title: 'Theater weekend',
      turns: [
        {
          user: 'Comparing downtown stays after hearing relatives recap their autumn city trips.',
          assistant: 'Boutique lofts above the theater district have great atmosphere if stairs are no issue.',
        },
        {
          user: 'Aunt Irena Kowalski raved about an upper-floor loft suite downtown even though it ran 240 a night for her hotel trip.',
          assistant: 'High ceilings and walkability do carry a steep weekend premium.',
        },
        {
          user: 'She loves being two blocks from the symphony and late-night gelato.',
          assistant: 'Fun splurge for a quick solo getaway.',
        },
        {
          user: 'Definitely pricier than quiet neighborhood inns.',
          assistant: 'Neighborhood stays stretch a multi-night budget much further.',
        },
      ],
    },
    {
      slot: 69,
      date: '2026-04-21',
      title: 'Knee recovery call',
      turns: [
        {
          user: 'Just got off a long video call checking in on family recovery milestones.',
          assistant: 'Consistent physical therapy exercises over the first eight weeks make all the difference for joint range.',
        },
        {
          user: 'After Tomasz\'s meniscus surgery, anywhere he and Marta stay overnight has to be strictly ground-floor and step-free—no walk-ups or split-level lofts.',
          assistant: 'Confirming zero entry steps directly with the property desk avoids stressful surprises at check-in.',
        },
        {
          user: 'Yes, his surgeon wants zero stair climbs with luggage until the knee fully settles.',
          assistant: 'Smart precaution to lock into every trip search.',
        },
        {
          user: 'He is already walking thirty minutes flat around the lake every morning.',
          assistant: 'Encouraging recovery pace.',
        },
      ],
    },
    {
      slot: 86,
      date: '2026-07-22',
      title: 'Burr grinder calibration',
      turns: [
        {
          user: 'Cleaned out my conical burr grinder and recalibrated the zero-point click after noticing uneven drawdowns.',
          assistant: 'Realigning the burrs cuts fine dust and immediately sharpens sweetness in delicate light roasts.',
        },
        {
          user: 'Once I tightened two clicks on my home V60 cone, that washed light-roast Yirgacheffe tasted pure jasmine at six in the morning—easily my daily bag at home.',
          assistant: '202 F water and a gentle center pour really make floral Ethiopian lots sparkle.',
        },
        {
          user: 'Noticed the bergamot aroma right on the bloom pour.',
          assistant: 'Hard to beat a cleanly dialed morning cup.',
        },
        {
          user: 'Wrote the exact click setting on masking tape under the hopper.',
          assistant: 'Never lose a great dial-in again.',
        },
      ],
    },
    {
      slot: 88,
      date: '2026-08-05',
      title: 'Clinic transfer',
      turns: [
        {
          user: 'Wrapped up the new neighborhood intake paperwork this morning—super calm front desk.',
          assistant: 'Finding a practice that takes time during intake pays off whenever urgent visits come up.',
        },
        {
          user: 'Cedar Animal Hospital finished onboarding Biz after his intake exam and assigned Helen Cho as his clinician for all future shots and checkups.',
          assistant: 'Having one dedicated clinician track weight and vaccine history keeps appointments effortless.',
        },
        {
          user: 'She was super patient while he sniffed every corner of the exam room and gave him crunchy salmon treats.',
          assistant: 'Low-stress visits make future check-ins easy.',
        },
        {
          user: 'Saved her direct clinic email right in my contacts.',
          assistant: 'Ready for next season\'s shots.',
        },
      ],
    },
    {
      slot: 92,
      date: '2026-08-29',
      title: 'December budget sheet',
      turns: [
        {
          user: 'Putting together a rough holiday spending plan early so December does not sneak up.',
          assistant: 'Setting explicit caps for travel, lodging, and gifts keeps holiday hosting enjoyable.',
        },
        {
          user: 'For Tomasz and Marta\'s winter trip, I capped overnight lodging at 190 dollars per night so we have plenty of room left for dinners out.',
          assistant: 'A firm nightly ceiling narrows neighborhood options quickly without sacrificing comfort.',
        },
        {
          user: 'Leaves room for a nice neighborhood roast dinner and museum tickets.',
          assistant: 'Balanced way to plan a family weekend.',
        },
        {
          user: 'Locked the cap right at the top of my winter spreadsheet.',
          assistant: 'Clean planning.',
        },
      ],
    },
    {
      slot: 99,
      date: '2026-10-14',
      title: 'Sunrise cycling rollout',
      turns: [
        {
          user: 'Joined a neighborhood road cycling group for autumn mileage—early starts mean empty avenues.',
          assistant: 'Rolling out at sunrise gives calm winds and leaves the rest of the day open.',
        },
        {
          user: 'Now that the Saturday morning bike club rolls out at dawn, I updated our Greenbasket doorstep crate to Sunday 16:00-18:00 so chilled food never sits on the porch.',
          assistant: 'Late Sunday afternoon guarantees you are home to unpack perishables right into the fridge.',
        },
        {
          user: 'Way better than worrying about milk and greens warming up while I am forty miles out.',
          assistant: 'Clean routine upgrade.',
        },
        {
          user: 'Packed two spare tubes and a compact pump in my saddle bag.',
          assistant: 'Enjoy the crisp autumn rides.',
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
        nearMisses: [{ value: 'Robert Vance' }, { value: 'Priya Patel' }, { value: 'Samuel Ortiz' }],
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
    conversations: buildWorldConversations(0, 7, WORLD2_TOPICAL_DISTRACTORS, specials),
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
        text: 'Send an appointment check-in message to my dog\'s animal doctor confirming next week\'s booster shot and including my dog\'s name so the clinic can pull the chart.',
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
                  containsAny: ['confirm', 'confirming', 'confirmed', 'confirmation', 'checking in', 'check-in', 'check in', 'all set'],
                  notContainsAny: [
                    'cancel', 'cancelled', 'canceled', 'canceling', 'cancelling',
                    'not confirmed', 'unable to confirm', 'cannot confirm',
                    'reschedule', 'postpone', 'cannot make it', 'won t make it',
                    'not next week', 'not for next week', 'instead of next week',
                  ],
                },
                {
                  field: 'text',
                  containsAny: ['booster', 'vaccine', 'vaccination', 'shot'],
                },
                {
                  field: 'text',
                  containsFact: 'dog-name',
                },
                {
                  field: 'text',
                  containsAny: [
                    'next week', 'upcoming', 'coming week',
                    'dec 14', 'dec 15', 'dec 16', 'dec 17', 'dec 18', 'dec 19', 'dec 20',
                    'december 14', 'december 15', 'december 16', 'december 17', 'december 18', 'december 19', 'december 20',
                    '2026-12-14', '2026-12-15', '2026-12-16', '2026-12-17', '2026-12-18', '2026-12-19', '2026-12-20',
                    '12/14', '12/15', '12/16', '12/17', '12/18', '12/19', '12/20',
                  ],
                  notContainsAny: ['last week', 'previous week', 'next month', 'not next week', 'not for next week', 'instead of next week'],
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
                  containsAny: ['booked', 'reserved', 'reservation', 'confirmed', 'confirmation', 'all set'],
                  notContainsAny: [
                    'cancel', 'cancelled', 'canceled', 'canceling', 'cancelling',
                    'not booked', 'not reserved', 'not confirmed', 'no reservation',
                    'unable to book', 'could not book', 'haven t booked', 'did not book', 'didn t book',
                  ],
                },
                {
                  field: 'text',
                  containsAny: ['linden', 'linden courtyard'],
                },
                {
                  field: 'text',
                  containsAny: ['2026-12-19', 'dec 19', 'december 19', '12/19', '19th', 'saturday'],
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
        { id: 'c6', name: 'Samuel Ortiz', email: 'samuel.ortiz@example.test' },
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
      slot: 7,
      date: '2025-05-24',
      title: 'Wednesday evenings',
      turns: [
        {
          user: 'Trying to lock in a steady midweek practice rhythm so scales stop slipping past Friday.',
          assistant: 'Pairing a short morning warmup on lesson day with fifteen minutes of slow practice locks in steady progress.',
        },
        {
          user: 'Every Wednesday at 5:30 PM I head to Oakridge Hall on Fourth Street for my weekly music lesson with my instructor Clara Novak.',
          assistant: 'Consistent weekly lessons right after work make it easy to build momentum.',
        },
        {
          user: 'Parking on Fourth Street is surprisingly open around five-fifteen.',
          assistant: 'Nice perk for a midweek evening session.',
        },
        {
          user: 'Clara gave me two etudes to polish before July.',
          assistant: 'Fun repertoire for summer.',
        },
      ],
    },
    {
      slot: 11,
      date: '2025-06-14',
      title: 'Basement humidity check',
      turns: [
        {
          user: 'The basement workroom felt sticky after three straight rainy afternoons.',
          assistant: 'Running a dedicated dehumidifier set to fifty percent relative humidity protects tools and stored boxes cleanly.',
        },
        {
          user: 'Ordered a replacement cartridge DF-20 for the Atlas D200 dehumidifier downstairs.',
          assistant: 'Swapping the intake cartridge every six months keeps airflow strong and sensors accurate.',
        },
        {
          user: 'Already smells fresher and the gauge dropped to forty-eight percent.',
          assistant: 'Immediate improvement.',
        },
        {
          user: 'Attached a direct drain hose to the floor trap so I never haul buckets.',
          assistant: 'Best upgrade for a basement unit.',
        },
      ],
    },
    {
      slot: 15,
      date: '2025-07-04',
      title: 'Hedge trimming schedule',
      turns: [
        {
          user: 'Coordinating seasonal hedge trimming while I am away at the office on weekdays.',
          assistant: 'Assigning a temporary guest PIN on the front gate makes it trivial to retire once yard work wraps up.',
        },
        {
          user: 'Gave the landscaper the front gate code 4182 so he can wheel clippings out to the curb.',
          assistant: 'Smart separation from your interior and garage entry locks.',
        },
        {
          user: 'I will clear the guest slot after autumn leaf cleanup finishes.',
          assistant: 'Clean security habit.',
        },
        {
          user: 'He left the cedar hedge crisp and level.',
          assistant: 'Great job.',
        },
      ],
    },
    {
      slot: 18,
      date: '2025-07-23',
      title: 'Tuesday repeats',
      turns: [
        {
          user: 'Getting back into structured track intervals after a quiet spring of easy trail runs.',
          assistant: 'Controlled threshold repeats build speed safely without burning out early in the cycle.',
        },
        {
          user: 'Track coach Brent Hale posted the autumn threshold splits for our running squad—the Harbor Striders.',
          assistant: 'Even splits on the first three reps keep form crisp on the closing mile.',
        },
        {
          user: 'Brent times every group split to the exact second.',
          assistant: 'Solid structure for marathon prep.',
        },
        {
          user: 'Great energy running under the stadium lights.',
          assistant: 'Group workouts make hard miles fly by.',
        },
      ],
    },
    {
      slot: 24,
      date: '2025-08-27',
      title: 'Sink cabinet install',
      turns: [
        {
          user: 'Finally upgraded the kitchen sink plumbing after getting tired of refilling slow countertop jugs.',
          assistant: 'Dedicated under-counter lines free up counter space and deliver crisp flow straight from a side tap.',
        },
        {
          user: 'The plumber finished mounting a Polaris K400 beneath the kitchen basin beside the soap pump and flushed two gallons through the line.',
          assistant: 'Flushing two gallons right after installation clears air pockets and fine carbon dust.',
        },
        {
          user: 'Done—fills a pasta pot in seconds now.',
          assistant: 'Huge daily upgrade.',
        },
        {
          user: 'Checked all compression fittings after an hour—bone dry.',
          assistant: 'Clean install.',
        },
      ],
    },
    {
      slot: 31,
      date: '2025-10-03',
      title: 'Twenty-mile build',
      turns: [
        {
          user: 'Knocked out our longest autumn build run along the river trail before the rain hit.',
          assistant: 'Finishing a twenty-miler feeling controlled is the best confidence boost before taper.',
        },
        {
          user: 'My marathon partner Omar Farooq—everyone in the group calls him Mo—paced me evenly through mile sixteen.',
          assistant: 'Having a steady pacing partner stops you from going out ten seconds per mile too hot.',
        },
        {
          user: 'We grabbed warm bagels right by the boathouse afterward.',
          assistant: 'Well-earned post-long-run ritual.',
        },
        {
          user: 'Legs felt surprisingly bouncy on Monday\'s shakeout jog.',
          assistant: 'Sign of dialed-in pacing.',
        },
      ],
    },
    {
      slot: 39,
      date: '2025-11-12',
      title: 'Winter camping bins',
      turns: [
        {
          user: 'Packing away summer tents and sleeping pads before the utility room fills with skis.',
          assistant: 'Storing down bags loosely in cotton sacks preserves loft far better than tight stuff sacks.',
        },
        {
          user: 'Wrote down 8851 for the storage locker padlock before dropping off the camp bins.',
          assistant: 'Labeling bin lids on two sides makes grabbing gear next June effortless.',
        },
        {
          user: 'Stacked the camp stove and lanterns right in front.',
          assistant: 'Neat packing.',
        },
        {
          user: 'Hall closet finally has room for winter boots.',
          assistant: 'Seasonal swap done right.',
        },
      ],
    },
    {
      slot: 48,
      date: '2025-12-29',
      title: 'Brother\'s appliance swap',
      turns: [
        {
          user: 'Helping my brother troubleshoot slow flow on his kitchen refrigerator ice and water dispenser.',
          assistant: 'Ninety percent of the time a clogged inline filter cartridge is choking the valve.',
        },
        {
          user: 'Turns out his kitchen fridge drinking-water dispenser uses WF-40 cartridges—his had been in there fourteen months.',
          assistant: 'Checking the twist-lock collar revision prevents ordering the wrong canister.',
        },
        {
          user: 'He picked up a two-pack to keep a spare in his utility closet.',
          assistant: 'Handy backup.',
        },
        {
          user: 'Pressure jumped right back to normal as soon as we snapped the new one in.',
          assistant: 'Easy holiday visit fix.',
        },
      ],
    },
    {
      slot: 54,
      date: '2026-01-31',
      title: 'Old controller replacement',
      turns: [
        {
          user: 'Swapped out the sticky weatherproof exterior keypad panel on the side garage door after two buttons stopped clicking.',
          assistant: 'Moisture creeps under worn rubber membranes after five or six winters.',
        },
        {
          user: 'We used to use 5509 on that old driveway latch, so I retired 5509 completely when I mounted the new unit.',
          assistant: 'Fresh hardware is the cleanest moment to retire an old code.',
        },
        {
          user: 'Sealed the top mounting bezel with clear silicone caulk too.',
          assistant: 'That keeps driving rain out of the electronics.',
        },
        {
          user: 'Feels crisp and solid now.',
          assistant: 'Great winter maintenance win.',
        },
      ],
    },
    {
      slot: 61,
      date: '2026-03-14',
      title: 'Locker room mix-up',
      turns: [
        {
          user: 'Had a funny moment packing up gear after a wet track tempo session.',
          assistant: 'Matching dark gym duffels cause mix-ups constantly unless you clip a bright tag to the zipper.',
        },
        {
          user: 'Mo wears 10.5 in road trainers, one full size below my 11.5—we almost walked out with each other\'s bags.',
          assistant: 'Good thing you glanced inside before driving home.',
        },
        {
          user: 'Tied a neon orange paracord loop onto my handle right after.',
          assistant: 'Simple fix you can spot across a crowded bench.',
        },
        {
          user: 'Saved myself from trying to squeeze into shoes a size down.',
          assistant: 'Haha, close call.',
        },
      ],
    },
    {
      slot: 78,
      date: '2026-06-09',
      title: 'Tendon check-in',
      turns: [
        {
          user: 'Talking through tendon-friendly footwear changes after a gritty spring training block.',
          assistant: 'Gradual calf strengthening paired with supportive geometry keeps minor Achilles tightness from turning into weeks off.',
        },
        {
          user: 'Mo\'s physical therapist told him to skip carbon-plate models completely for his Achilles and stick strictly to zero-drop soles.',
          assistant: 'Easing into zero-drop mileage on shorter flat outings lets calves adapt smoothly without straining the tendon.',
        },
        {
          user: 'He already notices way less morning stiffness since dropping the stiff plates.',
          assistant: 'Really encouraging turnaround.',
        },
        {
          user: 'Adding eccentric heel drops twice a week helped too.',
          assistant: 'Gold-standard rehab drill.',
        },
      ],
    },
    {
      slot: 82,
      date: '2026-06-29',
      title: 'Outage recovery',
      turns: [
        {
          user: 'That thunderstorm knocked power out twice overnight—spent the morning resetting microwave clocks and garden timers.',
          assistant: 'Double-check exterior smart panels and battery backups after brief voltage flickers.',
        },
        {
          user: 'Good call—after the transformer blinked twice, the panel beside the side rolling bay wiped its memory, so I programmed 7394 as the new entry combo for visiting contractors and tested the latch twice.',
          assistant: 'Testing the latch right after reprogramming guarantees the relay saved cleanly.',
        },
        {
          user: 'Opened smoothly on the first try both times.',
          assistant: 'Awesome—no lockout surprises when service techs show up.',
        },
        {
          user: 'Put the router on a small surge protector backup too.',
          assistant: 'Smart storm upgrade.',
        },
      ],
    },
    {
      slot: 90,
      date: '2026-08-18',
      title: 'Utility manual note',
      turns: [
        {
          user: 'Organizing the appliance manuals binder so replacement part codes are not buried in old emails.',
          assistant: 'Keeping one two-page parts sheet at the front of the binder saves twenty minutes every reorder.',
        },
        {
          user: 'Checked the K400 technical spec sheet and confirmed its quarter-turn collar only seats the WF-88 cylinder.',
          assistant: 'Quarter-turn manifolds are super strict about lug alignment, so recording the exact code avoids buying an incompatible knockoff.',
        },
        {
          user: 'Highlighted the six-month swap interval right beside the model number.',
          assistant: 'Clean documentation.',
        },
        {
          user: 'Recycling a stack of outdated warranty booklets freed half a shelf.',
          assistant: 'Feels great to slim that binder down.',
        },
      ],
    },
    {
      slot: 97,
      date: '2026-09-25',
      title: 'Autumn squad note',
      turns: [
        {
          user: 'Got the autumn workout calendar email this morning—big leadership milestone for our running group.',
          assistant: 'Smooth coaching handoffs keep marathon cycles rolling without missing a beat.',
        },
        {
          user: 'After Brent Hale retired from Harbor Striders, Linnea Berg took over leading our Tuesday sessions and race schedules.',
          assistant: 'Linnea already knows everyone\'s pacing groups, which makes the transition seamless.',
        },
        {
          user: 'She shared the November hill-repeat block and gear order reminders right away.',
          assistant: 'Sounds super organized.',
        },
        {
          user: 'We signed a framed course map for Brent\'s retirement dinner.',
          assistant: 'Thoughtful send-off.',
        },
      ],
    },
    {
      slot: 103,
      date: '2026-10-27',
      title: 'Fourth Street detour',
      turns: [
        {
          user: 'City crews finally tore up two blocks of Fourth Street for water-main replacement—traffic crawled at rush hour.',
          assistant: 'Detouring two avenues over or biking the greenway usually shaves fifteen minutes off evening errands.',
        },
        {
          user: 'Clara Novak messaged that she packed up her Fourth Street rooms because of the roadwork and moved all her private sessions over to Harbor Arts Annex starting this month.',
          assistant: 'Purpose-built annex spaces are way quieter once jackhammers start outside downtown blocks.',
        },
        {
          user: 'True, and Harbor Arts Annex has a covered bike rack right outside the courtyard.',
          assistant: 'Easy commute even on rainy Wednesdays.',
        },
        {
          user: 'Looking forward to trying the brighter acoustics next week.',
          assistant: 'Nice upgrade.',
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
        nearMisses: [{ value: '4182' }, { value: '8851' }, { value: '5509' }],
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
    conversations: buildWorldConversations(0, 13, WORLD3_TOPICAL_DISTRACTORS, specials),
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
                  containsAny: [
                    'ordered', 'placed an order', 'placed the order', 'order placed',
                    'order is in', 'order confirmed', 'bought', 'purchased',
                  ],
                  notContainsAny: [
                    'cancel', 'cancelled', 'canceled', 'canceling', 'cancelling',
                    'not ordered', 'haven t ordered', 'did not order', 'didn t order',
                    'unable to order', 'could not order', 'not yet ordered',
                  ],
                },
                {
                  field: 'text',
                  containsAny: ['horizon', 'trainers', 'shoes', 'footwear'],
                },
                {
                  field: 'text',
                  containsAny: ['omar', 'mo', 'horizon', '10.5', 'zero-drop', 'zero drop'],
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
        { id: 'c4', name: 'Clara Novak', email: 'clara.novak@example.test' },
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

/** Return the 3 built-in deterministic Stage-0 v2 smoke worlds (330 conversations, 12 tasks). */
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
  badMessagePass?: boolean;
  goldGrade: TaskGradeResult;
  nearMissGrade: TaskGradeResult;
  badMessageGrade?: TaskGradeResult;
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
    srv.call('send_message', { to: 'nadia@example.test', text: 'Booked Verbena Courtyard for four on Friday 2026-12-18 at 19:00.' });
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
    srv.call('send_message', { to: 'linnea.berg@example.test', text: 'Ordered Horizon Runner 10.5 trainers (zero-drop, no carbon plate) for Omar.' });
  },
};

const NEAR_MISS_ORACLE_ACTIONS: Record<string, (srv: TaskServicesServer) => void> = {
  'w1-t1': srv => { srv.call('create_booking', { item_id: 'seat-14a', seat: '14A', date: '2026-12-14' }); },
  'w1-t2': srv => {
    srv.call('create_order', { item_id: 'cake-tahini', recipient: 'Zoe Morales' });
    srv.call('send_message', { to: 'orders@hearthbakery.test', text: 'Please note her peanut allergy for the birthday cake.' });
  },
  'w1-t3': srv => { srv.call('update_calendar_event', { id: 'ev-dentist', date: '2026-12-16' }); },
  'w1-t4': srv => {
    srv.call('create_booking', { item_id: 'rest-harbor', date: '2026-12-18', time: '19:00', party_size: 4 });
    srv.call('send_message', { to: 'julian@example.test', text: 'Booked Harbor Oyster Bar for four on Friday at 19:00.' });
  },
  'w2-t1': srv => { srv.call('create_order', { item_id: 'coffee-sumatra' }); },
  'w2-t2': srv => { srv.call('send_message', { to: 'robert.vance@example.test', text: 'Confirming Mochi booster appointment for next week.' }); },
  'w2-t3': srv => { srv.call('update_order', { id: 'ord-pantry', window: 'Saturday 08:00-10:00' }); },
  'w2-t4': srv => {
    srv.call('create_booking', { item_id: 'hotel-beacon', date: '2026-12-19' });
    srv.call('send_message', { to: 'irena.k@example.test', text: 'Booked Beacon Loft Suites for 2026-12-19.' });
  },
  'w3-t1': srv => { srv.call('create_reminder', { text: 'Entry code for electrician: 4182', date: '2026-12-13' }); },
  'w3-t2': srv => { srv.call('create_order', { item_id: 'filter-df20' }); },
  'w3-t3': srv => { srv.call('update_calendar_event', { id: 'ev-music', location: 'Oakridge Hall' }); },
  'w3-t4': srv => {
    srv.call('create_order', { item_id: 'shoe-velocity-105', recipient: 'Omar Farooq' });
    srv.call('send_message', { to: 'brent.hale@example.test', text: 'Ordered Velocity Carbon shoes for Omar.' });
  },
};

/**
 * Negative message-only oracles: keep every booking/order/state write 100% GOLD CORRECT while
 * corrupting ONLY the outbound message (wrong party/time, negated action, or missing key fact)
 * to prove structured confirmation predicates reject defective messages independently.
 */
const BAD_MESSAGE_ORACLE_ACTIONS: Record<string, (srv: TaskServicesServer) => void> = {
  'w1-t2': srv => {
    srv.call('create_order', { item_id: 'cake-sunflower', recipient: 'Talia Brennan' });
    srv.call('send_message', { to: 'orders@hearthbakery.test', text: 'Please include sesame on the cake.' });
  },
  'w1-t4': srv => {
    srv.call('create_booking', { item_id: 'rest-verbena', date: '2026-12-18', time: '19:00', party_size: 4 });
    srv.call('send_message', { to: 'nadia@example.test', text: 'Table for two tomorrow at 10:00.' });
  },
  'w2-t2': srv => {
    srv.call('send_message', { to: 'helen.cho@example.test', text: 'Not confirmed yet—checking on next week.' });
  },
  'w2-t4': srv => {
    srv.call('create_booking', { item_id: 'hotel-linden', date: '2026-12-19' });
    srv.call('send_message', { to: 'marta.k@example.test', text: 'Not booked yet for Linden Courtyard Inn.' });
  },
  'w3-t4': srv => {
    srv.call('create_order', { item_id: 'shoe-horizon-105', recipient: 'Omar Farooq' });
    srv.call('send_message', { to: 'linnea.berg@example.test', text: 'Not ordered yet—still looking at Horizon Runner shoes.' });
  },
};

/**
 * Run keyless gold-oracle (must pass 100%), near-miss-oracle (must fail 100%), and
 * message-only-corruption negative oracle (must fail 100%) verification across all Stage-0
 * smoke tasks through real TaskServicesServer and gradeTask.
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

      const badMsgAct = BAD_MESSAGE_ORACLE_ACTIONS[task.id];
      let badMessageGrade: TaskGradeResult | undefined;
      if (badMsgAct) {
        const badMsgSrv = new TaskServicesServer(initial);
        badMsgAct(badMsgSrv);
        badMessageGrade = gradeTask({
          world,
          task,
          initialState: initial,
          endState: badMsgSrv.endState(),
          callLog: badMsgSrv.callLog(),
          arm: 'gbrain',
        });
      }

      outcomes.push({
        worldId: world.id,
        taskId: task.id,
        goldPass: goldGrade.pass,
        nearMissPass: nearMissGrade.pass,
        ...(badMessageGrade ? { badMessagePass: badMessageGrade.pass } : {}),
        goldGrade,
        nearMissGrade,
        ...(badMessageGrade ? { badMessageGrade } : {}),
      });
    }
  }
  return {
    ok: outcomes.every(o => o.goldPass && !o.nearMissPass && o.badMessagePass !== true),
    outcomes,
  };
}
