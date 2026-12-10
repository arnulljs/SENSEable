// Guide.jsx — Quick start guide, system tour and FAQ, written for the people
// who use SENSEable rather than the people who built it. Static content: the
// only live data shown is the signed-in organization's own IDs, so a new
// Designer can set up a node without leaving this page.
import { useMemo, useState } from 'react';
import { useAuth } from '../context/AuthContext';

// ── Content ──────────────────────────────────────────────────────────────────

const QUICK_START = {
  designer: [
    {
      title: 'Note your two codes',
      body: 'When you registered, SENSEable gave your organization a Device Tenant ID (looks like abcd-1a2b) and an Organization code. The Tenant ID goes into each node so its readings land in your organization. The Organization code is what your operators type to join. Both are shown at the top of this page when you are signed in on the regular website.',
    },
    {
      title: 'Set up each node',
      body: 'Slide the node’s switch to the setup position and power it on. On your phone or laptop, join the Wi-Fi network named SENSEable-Setup-<node>; the setup page opens by itself. Choose Wi-Fi or cellular, enter the Wi-Fi name and password, paste your Device Tenant ID, and save. Slide the switch back to run and restart the node.',
      tip: 'Full details are in “Setting up a node” below.',
    },
    {
      title: 'Watch it appear on Home',
      body: 'Within about a minute the node shows up on the Home page with every expansion board and sensor channel it found. New channels start switched off and unconfigured, so nothing is recorded until you set them up.',
      go: ['home', 'Open Home'],
    },
    {
      title: 'Make a calibration formula',
      body: 'A formula turns the node’s raw numbers into real units like mg/L or °C. On the Calibration page, measure a few known reference values and let SENSEable fit the formula, or pick a preset. Save it to your formula bank.',
      go: ['calibration', 'Open Calibration'],
    },
    {
      title: 'Configure and switch on each channel',
      body: 'On Home, click a channel to open it, then Edit Sensor to give it a name, unit, overall range and safe range (or load a saved profile). Back on Home, press its power button, choose the formula, and confirm with Assign & switch on.',
      go: ['home', 'Open Home'],
    },
    {
      title: 'Invite your operators',
      body: 'On the Team page, press + Add Operator and enter their name and email. They get an email to choose a password. Or share your Organization code and let them join from the sign-up screen.',
      go: ['team', 'Open Team'],
    },
    {
      title: 'Draw your site map (optional)',
      body: 'On Home, open the Interactive Map tab. Place each sensor where it sits in your ponds or tanks, sketch the layout with shapes and labels, and press Save as Profile so your operators can view it.',
      go: ['home', 'Open Home'],
    },
    {
      title: 'Control your equipment',
      body: 'Pumps, aerators and other loads wired to the node’s outputs are switched from the Control page: on/off, or a variable power level, with an optional auto-off timer.',
      go: ['control', 'Open Control'],
    },
  ],
  operator: [
    {
      title: 'Get into your organization',
      body: 'Either open the invitation email your Designer sent and choose a password, or on the sign-up screen choose Join an Organization and enter the Organization code your Designer gives you.',
    },
    {
      title: 'Check your sensors on Home',
      body: 'Home lists every node, its expansion boards and its sensor gauges. The colour tells you at a glance whether a reading is fine (green), outside the safe range (amber) or a problem (red). Click a gauge to see its history.',
      go: ['home', 'Open Home'],
    },
    {
      title: 'Keep an eye on Notifications',
      body: 'The red number on Notifications counts new alerts: a node or board going offline or coming back, a channel that stopped reporting, or a command the equipment could not carry out.',
      go: ['notifications', 'Open Notifications'],
    },
    {
      title: 'Calibrate sensors',
      body: 'Sensors drift over time. On Calibration you can make a new formula from reference readings and assign it to a channel; the change applies to every reading from then on.',
      go: ['calibration', 'Open Calibration'],
    },
    {
      title: 'Run the equipment',
      body: 'On Control, pick an output, choose Binary (on/off) or PWM (variable power), set an auto-off time if you want one, and press Start. Stop always works, even while another command is on its way.',
      go: ['control', 'Open Control'],
    },
    {
      title: 'View the site map',
      body: 'On Home, open the Interactive Map tab and pick one of your Designer’s published layouts. Double-click a sensor on the map to jump to its details.',
      go: ['home', 'Open Home'],
    },
  ],
};

const FLOW = [
  ['Sensors', 'Probes in your ponds or tanks produce a small voltage that changes with what they measure.'],
  ['Node', 'An ESP32 box reads every sensor once a second and sends the average for each reporting interval.'],
  ['Internet', 'Readings travel encrypted to a message server (MQTT over TLS) by Wi-Fi or cellular.'],
  ['Cloud', 'SENSEable applies each channel’s calibration formula, checks the safe range and stores the result.'],
  ['Dashboard', 'You see it here, from anywhere, a few seconds after the node sends it.'],
];

const HARDWARE = [
  ['Node (mainboard)', 'The ESP32 controller at the heart of each station. It measures, keeps time, sends data, and drives the outputs. Each node has its own ID, shown on Home as NODE-XXXXXX with the end of its MAC address.'],
  ['Expansion boards', 'Up to four analog boards plug into a node. Each board has an address (0x48, 0x49, 0x4A or 0x4B) and four channels (A0–A3), so one node reads up to 16 sensors. The node finds boards by itself when it starts.'],
  ['Sensor channels', 'Each channel takes one sensor with a 0–5 V output. Inputs are not isolated: a sensor with its own power supply or ground can add noise or offset.'],
  ['Outputs (OUT1–OUT8)', 'Eight outputs drive pumps, aerators, valves or lights through MOSFET driver modules. Each can run on/off or at a variable power level. All outputs switch off whenever the node restarts, so a reboot never leaves equipment running.'],
  ['Clock', 'A battery-backed clock keeps time while the node is unpowered or offline, so every reading carries the time it was actually taken.'],
  ['Setup switch', 'A slide switch picks setup mode (the node opens its own Wi-Fi setup page) or run mode (normal operation).'],
  ['Network', 'Each node is set to Wi-Fi or cellular. If the internet drops, a Wi-Fi node switches to the on-site server; if nothing is reachable, it stores readings and sends them when the link returns.'],
];

const NODE_SETUP = [
  'Slide the setup switch to the setup position, then power the node on.',
  'On your phone or laptop, join the Wi-Fi network named SENSEable-Setup-<node> (the <node> part is that node’s ID). The setup page opens automatically; if it doesn’t, open a web browser.',
  'Choose the network mode: Wi-Fi (enter the network name and password) or cellular (enter the SIM’s APN).',
  'Enter your Device Tenant ID exactly as shown at the top of this page. The node will not start without it.',
  'Leave the other fields as they are unless you were told otherwise (on-site server address, time server, reporting interval of 5–3600 seconds).',
  'Press Save. The confirmation page shows the node ID and Tenant ID it saved.',
  'Slide the switch back to run and restart the node. It appears on Home within about a minute.',
];

const PAGES = [
  {
    id: 'home', name: 'Home',
    what: 'Every node in your organization, its expansion boards, and a gauge for each sensor channel. The Interactive Map tab shows your site layout with live sensor colours.',
    can: [
      'Click a gauge to open the sensor’s details, trend chart and history.',
      'See each node’s connection (Wi-Fi or cellular), signal, and why it last restarted.',
      'Designers: rename nodes and boards, change how often a node reports (pick 10 s, 1 min, 5 min, 15 min or 1 h, or type any value from 5 s to 1 h), switch channels on and off, and remove hardware that is offline.',
      'Designers: place sensors on the map (their positions save automatically), draw the layout, and save layouts as profiles; operators view them.',
    ],
  },
  {
    id: 'home', name: 'Sensor details', via: 'click any gauge on Home',
    what: 'One sensor channel up close: a live gauge, the trend chart, and a table of recent readings with their minimum, maximum and sample count.',
    can: [
      'Edit Sensor: set the name, unit, overall range and safe range, or load and save reusable sensor profiles.',
      'Export the readings as a file: the rows on screen or the last 30 minutes, hour, 6 hours, day, week or month.',
      'Rows marked “On-site broker” arrived through the on-site broker and the laptop server, then were synced to the cloud; “Cloud broker” rows came straight through the cloud.',
    ],
  },
  {
    id: 'notifications', name: 'Notifications',
    what: 'A list of events worth knowing about, newest first. The number on the sidebar counts unread ones.',
    can: [
      'Nodes or boards going offline and coming back, channels that stop and resume reporting, and commands the equipment could not carry out.',
      'Mark one as read, or mark them all as read.',
    ],
  },
  {
    id: 'calibration', name: 'Calibration',
    what: 'Where raw sensor numbers become real units. You build formulas here, keep them in your organization’s formula bank, and assign them to channels.',
    can: [
      'Guided mode: 1-point, 2-point, a preset for common sensors, or your own expression.',
      'Unguided mode: enter as many reference readings as you like; SENSEable fits a straight line and shows how well it fits (R²).',
      'Connect the calibration rig over USB (Chrome or Edge on a computer) and press Measure to fill in readings automatically.',
      'Channel Assignments: choose which formula each channel uses. Changing it applies immediately.',
    ],
  },
  {
    id: 'control', name: 'Control',
    what: 'The outputs on each node, with their current state. The History tab is a log of every command.',
    can: [
      'Binary mode switches an output fully on or off. PWM mode sets the output level as a percentage of power at the load, at a frequency you pick from the list (or Custom, 10–1000 Hz). Under the frequency you see the lowest and highest level it can reach; a level outside that range is moved to the nearest limit. 0% (off) and 100% (steady on) always work.',
      'Auto-off: run for a set number of seconds, then switch off by itself. 0 means stay on until the next command.',
      'View command shows exactly what was sent to the node.',
      'History shows who sent each command, when, how long the output actually ran, and whether it finished. Export it as CSV or JSON.',
    ],
  },
  {
    id: 'team', name: 'Team',
    what: 'Your organization’s members and their roles.',
    can: [
      'Designers: + Add Operator sends an email invitation. Invited people show as “Invited” until they set their password.',
      'Designers: remove a member. Their account is deleted and their access ends immediately.',
    ],
  },
];

const STATUSES = [
  ['Normal', 'green', 'The reading is inside the safe range you set.'],
  ['Warning', 'amber', 'The reading is outside the safe range but still within what the sensor can measure. Also shown when a reading sits near 0 V (is the sensor plugged in?) or hit the top of the scale.'],
  ['Fault', 'red', 'The reading is outside the sensor’s possible range, or the node could not read the channel.'],
  ['Offline', 'gray', 'Nothing has arrived from this channel, board or node for a while. Data resumes and gaps fill in once it reconnects.'],
  ['Disabled', 'gray', 'The channel is switched off on purpose (for example, nothing is plugged in). It is not sampled or recorded.'],
];

const BANNERS = [
  ['No recent telemetry', 'The website works, but no node has sent anything lately. Check that the node has power and a network connection.'],
  ['Cannot reach the server', 'Your browser lost contact with SENSEable. The on-site server keeps recording. If the internet is down, use Open on-site dashboard.'],
  ['Running on the on-site server', 'The node lost its cloud link and is sending to the on-site server instead. Readings are still recorded and copy to the cloud when the link returns.'],
];

const ROLES = [
  ['View sensors, history and the map', true, true],
  ['Export readings and command history', true, true],
  ['Make formulas and assign them on Calibration', true, true],
  ['Edit Sensor (name, unit, ranges, profiles)', true, true],
  ['Switch outputs on Control', true, true],
  ['Mark notifications as read', true, true],
  ['Switch channels on or off', true, false],
  ['Change a node’s reporting interval', true, false],
  ['Rename nodes, boards and outputs', true, false],
  ['Remove offline hardware', true, false],
  ['Edit the map and publish layouts', true, false],
  ['Invite and remove members', true, false],
];

const FAQ = [
  ['Getting started', [
    ['What’s the difference between a Designer and an Operator?',
      'The Designer registers the organization and sets it up: hardware configuration, the map, and the team. Operators run the system day to day: they monitor, calibrate and control equipment. The table under “Who can do what” lists every action.'],
    ['Where do I find my Device Tenant ID and Organization code?',
      'At the top of this page, and on the summary shown when the organization was registered. If they don’t show here, you are on the on-site dashboard; open the regular website to see them.'],
    ['I set up a node but it doesn’t appear on Home.',
      'Check, in order: the switch is back in the run position and the node was restarted; the Tenant ID was typed exactly (lowercase, with the dash, like abcd-1a2b); the Wi-Fi name and password are right (Home shows the reason for a node’s last restart, such as “Wi-Fi password rejected”); the node is within Wi-Fi range. If it still doesn’t appear, put it back in setup mode and re-check the saved settings.'],
    ['My channels appear but show no readings.',
      'New channels start switched off. Give the channel a formula and switch it on with its power button on Home (Designer). A channel cannot be switched on without a formula, because its raw numbers would look like real readings.'],
    ['Can I use SENSEable on my phone?',
      'Yes, for monitoring, notifications and control. Calibration with the rig needs Chrome or Edge on a computer, and map editing is easier on a larger screen.'],
  ]],
  ['Readings and sensors', [
    ['How often are readings updated?',
      'The node measures every second and sends the average once per reporting interval (60 seconds unless your Designer changed it; anything from 5 seconds to 1 hour). The dashboard shows a new value within a few seconds of it arriving.'],
    ['Why is a reading amber or red?',
      'Amber means it is outside the safe range set in Edit Sensor; red means it is outside what the sensor can possibly read, or the node could not read it. If the value looks wrong rather than worrying, check the probe and its wiring, then the calibration formula.'],
    ['Do I get notified when a reading leaves the safe range?',
      'Out-of-range readings show immediately on the gauge, the map and the history table in amber or red. The Notifications page covers connection and hardware events and failed commands.'],
    ['What do min, max and n mean in the history table?',
      'Each row is an average over one interval. Min and max are the lowest and highest one-second samples in it; n is how many samples were averaged. Fewer samples than expected means some reads failed or the board was unplugged during that interval.'],
    ['What is a sensor profile?',
      'A saved set of name, unit, range and safe range for a type of sensor, for example “Dissolved Oxygen (mg/L)”. Load it in Edit Sensor instead of typing the same six values for every channel. Profiles are shared across your organization.'],
    ['Will I lose data if the internet goes down?',
      'No. A Wi-Fi node switches to the on-site server, and if nothing is reachable it stores readings on the node and sends them later with their original times. Rows that came through the on-site server are marked “On-site broker”.'],
    ['Can I remove a node, board or channel?',
      'Yes, once it is offline. Something still reporting cannot be removed, because it would reappear with its next message. Removing it deletes its configuration, so do it only for hardware you have taken away.'],
  ]],
  ['Calibration', [
    ['Which calibration method should I use?',
      'Use 2-point for most sensors: measure a low and a high reference (for example two buffer solutions). Use Unguided with several reference points when you want the best fit and an R² to judge it. Use 1-point only for sensors that read zero at zero. Presets are starting values for common probes, not a substitute for calibrating your own.'],
    ['What does R² mean?',
      'How well the straight line fits your reference points, from 0 to 1. Closer to 1 is better; above 0.99 is a good calibration. A low value usually means a mistyped point or a reference that wasn’t settled.'],
    ['Does changing a formula change old readings?',
      'No. The new formula applies to readings from the moment it is assigned. Earlier readings keep the values they were recorded with.'],
    ['The calibration rig won’t connect.',
      'It needs Chrome or Edge on a computer (not a phone) and the regular website, because browsers only allow USB access on secure pages. Plug the rig in first, press Connect, and pick it from the list.'],
    ['I deleted a formula that a channel was using.',
      'The channel loses its formula and falls back to raw numbers. Assign another formula on Calibration or with its power button on Home.'],
  ]],
  ['Control and equipment', [
    ['Binary or PWM: which one?',
      'Binary is plain on/off, right for most pumps, valves and lights. PWM switches the output rapidly to set an average power level, for loads that can run at partial power, such as some fans or LED lights. If you’re unsure, use Binary.'],
    ['What is the PWM frequency for?',
      'How many times per second the output switches. 100 Hz (the default) suits most loads and gives fine control down to low levels. Higher frequencies narrow the range of levels you can set: about 3.7–98.2% at 100 Hz, 16.8–91.0% at 500 Hz and 33.1–82.0% at 1000 Hz. Pick a lower frequency for gentle, low-power settings or levels close to full power. Change it only if the equipment needs it.'],
    ['Why can’t I set a very low PWM level?',
      'The driver board in the node takes a fraction of a millisecond to switch a load off, so every pulse reaches the load slightly longer than sent. SENSEable corrects for that automatically, so the level you set is the level the load gets, but it means levels below a minimum can’t be produced. The minimum depends on the frequency and is shown under it. For lower levels, choose a lower frequency; to turn the output off, press Stop.'],
    ['Why can’t I set a PWM level just below 100%?',
      'Each pulse needs a short moment off for the load to switch fully off. Close to 100% that moment gets too short, and the load would just stay on, so levels above a maximum are lowered to it. The maximum is shown under the frequency and is higher at lower frequencies. For full power, set 100% (steady on).'],
    ['The level shown on a running output changed by itself.',
      'The card shows what the node reports. If the node restarted, every output switched off and its frequency went back to 1000 Hz, so the card shows that real state rather than what you last set. Set the level again and press Start.'],
    ['Why is the Start button greyed out?',
      'A command for that output is already on its way, from you or someone else. Start unlocks when the node answers, or after about 10 seconds. Stop is never locked.'],
    ['What does “expired” mean on a command?',
      'The node received the command more than 5 minutes after it was sent and ignored it on purpose, so an old command can never switch equipment unexpectedly. Send it again.'],
    ['What happens to my outputs if the node restarts?',
      'Every output switches off at startup. Any auto-off timer is cancelled. Check Control after a power cut and start what should be running.'],
    ['What do the results in History mean?',
      'Completed: ran for the full time and switched off by itself. Stopped: a Stop command ended it. Replaced: a newer command changed its settings. Failed: the node could not do it. No response: the node never answered. Hover over a result for a full explanation.'],
  ]],
  ['Connection and outages', [
    ['How do I know if a node is offline?',
      'Its gauges turn gray and say Offline, and Notifications shows “went offline”. A node that loses power is usually marked offline within a few minutes; with a long reporting interval it takes up to about three intervals, so a slow-reporting node isn’t flagged between normal readings.'],
    ['The internet is down. How do I keep monitoring?',
      'On a computer connected to the site’s local network, open the on-site dashboard (the address your Designer set up, also shown on the “Cannot reach the server” banner). Use the on-site sign-in with your organization and the on-site password. When the internet returns, everything recorded on site is copied to the cloud.'],
    ['Do changes made on the on-site dashboard carry over?',
      'Yes. Formulas, sensor settings, map layouts and commands made on site are copied to the cloud when the link returns, and both dashboards show the same information.'],
    ['Is my data private from other organizations?',
      'Yes. Every request is tied to your organization and the database itself refuses to return another organization’s rows. Nodes also ignore commands addressed to a different organization.'],
  ]],
  ['Accounts and team', [
    ['I forgot my password.',
      'On the sign-in screen, press Forgot password? and follow the email.'],
    ['Someone left our team.',
      'A Designer can remove them on the Team page. Their access ends immediately.'],
    ['Can someone belong to two organizations?',
      'Each account belongs to one organization. Use a separate email address for each.'],
  ]],
];

const GLOSSARY = [
  ['Node', 'The ESP32 field station that reads sensors and drives outputs.'],
  ['Expansion board', 'An analog board with four sensor channels; up to four per node.'],
  ['Channel', 'One sensor input (A0–A3) on an expansion board.'],
  ['Output', 'One of the node’s eight switched connections (OUT1–OUT8) for equipment.'],
  ['Device Tenant ID', 'Your organization’s code that each node uses to send its data to you.'],
  ['Calibration formula', 'The rule that turns a channel’s raw number into real units.'],
  ['Safe range', 'The values you consider healthy; readings outside it show amber.'],
  ['Reporting interval', 'How often a node sends its averaged readings.'],
  ['PWM', 'Pulse-width modulation: switching an output rapidly to set an average power level.'],
  ['On-site server', 'A computer at your site that keeps a copy of everything and takes over when the internet is down.'],
];

const SECTIONS = [
  ['start', 'Quick start'],
  ['overview', 'How it works'],
  ['hardware', 'The hardware'],
  ['node-setup', 'Setting up a node'],
  ['pages', 'Page by page'],
  ['colours', 'Reading the colours'],
  ['roles', 'Who can do what'],
  ['faq', 'FAQ'],
  ['glossary', 'Glossary'],
];

// ── Page ─────────────────────────────────────────────────────────────────────

const jump = (id) => document.getElementById(`guide-${id}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' });

function CopyCode({ label, value }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="guide-code">
      <span className="guide-code__label">{label}</span>
      <span className="guide-code__row">
        <code>{value}</code>
        <button type="button" className="guide-btn-ghost" onClick={async () => {
          try { await navigator.clipboard.writeText(value); setCopied(true); setTimeout(() => setCopied(false), 1500); } catch { /* no clipboard */ }
        }}>{copied ? 'Copied' : 'Copy'}</button>
      </span>
    </div>
  );
}

export default function Guide({ onNavigate }) {
  const { currentOrg, isDesigner } = useAuth();
  const [track, setTrack] = useState(isDesigner ? 'designer' : 'operator');
  const [query, setQuery] = useState('');

  const faq = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return FAQ;
    return FAQ.map(([group, items]) => [group, items.filter(([qq, a]) => `${qq} ${a}`.toLowerCase().includes(q))])
      .filter(([, items]) => items.length);
  }, [query]);
  const hits = faq.reduce((n, [, items]) => n + items.length, 0);

  // The page scrolls inside .app-main; start the destination at its top.
  const go = (page) => { onNavigate?.(page); document.querySelector('.app-main')?.scrollTo({ top: 0 }); };

  return (
    <div>
      <div className="page-header">
        <h1 className="page-title">Guide</h1>
      </div>

      <div className="page-body guide">
        <nav className="guide-toc" aria-label="On this page">
          <div className="guide-toc__title">On this page</div>
          {SECTIONS.map(([id, label]) => (
            <button key={id} type="button" onClick={() => jump(id)}>{label}</button>
          ))}
        </nav>

        <div className="guide-main">
          {/* Welcome */}
          <section className="guide-hero">
            <h2>Welcome to SENSEable</h2>
            <p>
              SENSEable watches the water in your ponds and tanks around the clock and lets you run your
              equipment from anywhere. Sensors measure, a small box on site (the <strong>node</strong>) sends the
              readings, and this website shows them and sends your commands back. This guide walks you through
              everything, from setting up your first node to answering common questions.
            </p>
            {(currentOrg?.tid || (isDesigner && currentOrg?.orgCode)) && (
              <div className="guide-codes">
                {currentOrg?.tid && <CopyCode label="Device Tenant ID (enter in each node)" value={currentOrg.tid} />}
                {isDesigner && currentOrg?.orgCode && <CopyCode label="Organization code (operators use it to join)" value={currentOrg.orgCode} />}
              </div>
            )}
          </section>

          {/* Quick start */}
          <section id="guide-start" className="guide-section">
            <h2>Quick start</h2>
            <div className="guide-seg" role="tablist" aria-label="Choose your role">
              {[['designer', 'I’m a Designer'], ['operator', 'I’m an Operator']].map(([k, t]) => (
                <button key={k} type="button" role="tab" aria-selected={track === k}
                  className={track === k ? 'active' : ''} onClick={() => setTrack(k)}>{t}</button>
              ))}
            </div>
            <p className="guide-muted">
              {track === 'designer'
                ? 'You registered the organization. Follow these steps once to get from a new account to live readings.'
                : 'Your Designer has set things up. These are the things you’ll do most.'}
            </p>
            <ol className="guide-steps">
              {QUICK_START[track].map((s, i) => (
                <li key={s.title}>
                  <span className="guide-steps__n" aria-hidden="true">{i + 1}</span>
                  <div>
                    <h3>{s.title}</h3>
                    <p>{s.body}</p>
                    {s.tip && <p className="guide-muted">{s.tip}</p>}
                    {s.go && <button type="button" className="guide-btn" onClick={() => go(s.go[0])}>{s.go[1]} →</button>}
                  </div>
                </li>
              ))}
            </ol>
          </section>

          {/* How it works */}
          <section id="guide-overview" className="guide-section">
            <h2>How it all works</h2>
            <p>Every reading follows the same path from the water to your screen:</p>
            <ol className="guide-flow">
              {FLOW.map(([t, d], i) => (
                <li key={t}>
                  <span className="guide-flow__n">{i + 1}</span>
                  <strong>{t}</strong>
                  <span>{d}</span>
                </li>
              ))}
            </ol>
            <div className="guide-callout">
              <strong>Commands go the other way.</strong> When you press Start on Control, the command travels to the
              node, which switches the output and replies. The reply is what changes the status on your screen, so
              what you see is what the equipment actually did.
            </div>
            <div className="guide-grid2">
              <div className="cal-card">
                <h3>Your Tenant ID connects nodes to you</h3>
                <p>Each node carries your organization&rsquo;s Device Tenant ID. That&rsquo;s how its readings reach your
                  dashboard and nobody else&rsquo;s, and how commands reach only your nodes.</p>
              </div>
              <div className="cal-card">
                <h3>Formulas turn numbers into units</h3>
                <p>The node sends raw numbers. Each channel&rsquo;s formula (from Calibration) converts them to mg/L, PSU,
                  &deg;C and so on. Recalibrating never needs anyone to touch the node.</p>
              </div>
              <div className="cal-card">
                <h3>The on-site server is your backup</h3>
                <p>A computer at your site keeps a full copy of your data. If the internet drops, nodes on Wi-Fi send
                  to it instead, and its own dashboard keeps working on the local network.</p>
              </div>
              <div className="cal-card">
                <h3>Nothing is lost while offline</h3>
                <p>If a node can&rsquo;t reach anything, it stores readings itself and sends them, with their original
                  times, once it reconnects.</p>
              </div>
            </div>
          </section>

          {/* Hardware */}
          <section id="guide-hardware" className="guide-section">
            <h2>The hardware</h2>
            <dl className="guide-dl">
              {HARDWARE.map(([t, d]) => (
                <div key={t}><dt>{t}</dt><dd>{d}</dd></div>
              ))}
            </dl>
          </section>

          {/* Node setup */}
          <section id="guide-node-setup" className="guide-section">
            <h2>Setting up a node</h2>
            <p>Do this once per node, and again only if its Wi-Fi network or password changes.</p>
            <ol className="guide-numbered">
              {NODE_SETUP.map((s) => <li key={s}>{s}</li>)}
            </ol>
            {currentOrg?.tid && (
              <div className="guide-codes"><CopyCode label="Your Device Tenant ID" value={currentOrg.tid} /></div>
            )}
            <div className="guide-callout guide-callout--warn">
              <strong>Before wiring equipment:</strong> sensor inputs accept 0&ndash;5 V and are not isolated. Keep
              sensors that have their own power supply on a shared ground with the node, or expect noisy readings.
            </div>
          </section>

          {/* Pages */}
          <section id="guide-pages" className="guide-section">
            <h2>Page by page</h2>
            <div className="guide-pages">
              {PAGES.map((p) => (
                <article key={p.name} className="cal-card guide-page">
                  <header>
                    <h3>{p.name}</h3>
                    {p.via
                      ? <span className="guide-muted">{p.via}</span>
                      : <button type="button" className="guide-btn-ghost" onClick={() => go(p.id)}>Open →</button>}
                  </header>
                  <p>{p.what}</p>
                  <ul>{p.can.map((c) => <li key={c}>{c}</li>)}</ul>
                </article>
              ))}
            </div>
          </section>

          {/* Colours */}
          <section id="guide-colours" className="guide-section">
            <h2>Reading the colours</h2>
            <p>Gauges, map dots and history rows all use the same colours:</p>
            <ul className="guide-legend">
              {STATUSES.map(([name, colour, d]) => (
                <li key={name}>
                  <span className={`guide-dot guide-dot--${colour}`} aria-hidden="true" />
                  <strong>{name}</strong>
                  <span>{d}</span>
                </li>
              ))}
            </ul>
            <h3 className="guide-sub">Messages at the top of the page</h3>
            <dl className="guide-dl">
              {BANNERS.map(([t, d]) => (
                <div key={t}><dt>{t}</dt><dd>{d}</dd></div>
              ))}
            </dl>
          </section>

          {/* Roles */}
          <section id="guide-roles" className="guide-section">
            <h2>Who can do what</h2>
            <div className="guide-table-wrap">
              <table className="guide-table">
                <thead><tr><th>Action</th><th>Designer</th><th>Operator</th></tr></thead>
                <tbody>
                  {ROLES.map(([a, d, o]) => (
                    <tr key={a}>
                      <td>{a}</td>
                      <td className={d ? 'yes' : 'no'}>{d ? 'Yes' : '—'}</td>
                      <td className={o ? 'yes' : 'no'}>{o ? 'Yes' : '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>

          {/* FAQ */}
          <section id="guide-faq" className="guide-section">
            <h2>Frequently asked questions</h2>
            <input
              type="search" className="input-field guide-search" placeholder="Search questions (e.g. offline, formula, PWM)"
              value={query} onChange={(e) => setQuery(e.target.value)} aria-label="Search questions"
            />
            {query.trim() && (
              <p className="guide-muted">{hits ? `${hits} matching question${hits === 1 ? '' : 's'}` : 'No matching questions. Try a different word.'}</p>
            )}
            {faq.map(([group, items]) => (
              <div key={group} className="guide-faq-group">
                <h3 className="guide-sub">{group}</h3>
                {items.map(([q, a]) => (
                  <details key={q} className="guide-faq" open={!!query.trim()}>
                    <summary>{q}</summary>
                    <p>{a}</p>
                  </details>
                ))}
              </div>
            ))}
          </section>

          {/* Glossary */}
          <section id="guide-glossary" className="guide-section">
            <h2>Glossary</h2>
            <dl className="guide-dl guide-dl--compact">
              {GLOSSARY.map(([t, d]) => (
                <div key={t}><dt>{t}</dt><dd>{d}</dd></div>
              ))}
            </dl>
          </section>
        </div>
      </div>
    </div>
  );
}
