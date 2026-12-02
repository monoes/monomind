/**
 * The multi-hop set (#907): a generated company in which answering a question
 * needs two or three documents, and the second names nothing the question does.
 *
 * Every fact a document states is also a graph edge citing it, as an agent
 * would record it, with the faults extraction has: about a third of the edges
 * are missing (https://arxiv.org/html/2502.11371v3 reports that share of answer
 * entities absent from built graphs) and one in ten cites the wrong document.
 * Everything is derived from hashes, so a run is reproducible.
 */

import { createHash } from 'node:crypto';
import type { Split } from '../../knowledge/eval/golden-set.js';

export interface HopDoc {
  id: string;
  text: string;
}

export interface HopEdge {
  source: string;
  relation: string;
  target: string;
  description: string;
  /** The document the edge cites: where it is stated, except for the faults. */
  cites: string;
}

export interface HopQuestion {
  id: string;
  query: string;
  /** The documents needed, in hop order. */
  support: string[];
  answer: string;
  split: Split;
}

const SERVICES = (
  'Kestrel Marlin Osprey Tamarin Lynx Heron Wombat Ibex Quokka Caracal Mantis Narwhal ' +
  'Pangolin Serval Tapir Urchin Vireo Walrus Axolotl Bittern Civet Dunlin Egret Fennec'
).split(' ');
const STORES = (
  'Amber Basalt Cobalt Dolomite Ember Flint Garnet Hematite Indigo Jasper Kyanite Larimar ' +
  'Mica Nephrite Obsidian Pumice Quartz Rhodonite Sienna Topaz Umber Verdite Wollastonite Zircon'
).split(' ');
const TEAMS = 'Falcon Granite Harbor Juniper Meridian Nimbus Paragon Solstice'.split(' ');
const PEOPLE = [
  'Ines Albrecht',
  'Tomas Quintero',
  'Priya Natarajan',
  'Olu Adebayo',
  'Marta Kowalska',
  'Ren Takahashi',
  'Lucia Ferrante',
  'Dmitri Vasiliev',
];
const CITIES = 'Lisbon Tallinn Osaka Montevideo Leeds Nairobi Ghent Hobart'.split(' ');
const REGIONS = 'eu-west-3 us-east-2 ap-south-1 sa-east-1 af-south-1 me-central-1'.split(' ');
const FUNCTIONS = (
  'checkout,invoicing,search indexing,notification delivery,image resizing,session handling,' +
  'fraud scoring,shipment tracking,price calculation,report export,catalogue sync,' +
  'refund processing,loyalty points,email rendering,rate limiting,audit collection,' +
  'tax lookup,recommendation ranking,upload scanning,subscription renewal,' +
  'currency conversion,inventory counting,webhook relay,password recovery'
).split(',');

const hash = (text: string): number =>
  createHash('sha256').update(`multihop-907::${text}`).digest().readUInt32BE(0);
const pick = <T>(list: T[], key: string): T => list[hash(key) % list.length];

const GENERAL = [
  [
    'backups-policy',
    'Backup policy',
    'Every database must have backups, and restores are rehearsed each quarter by its team.',
  ],
  [
    'regions-policy',
    'Region choice',
    'New data stores are hosted in the region closest to most of their users.',
  ],
  [
    'oncall',
    'On-call duty',
    'Each team has a lead who arranges the on-call rota and hands over on Mondays.',
  ],
  ['offices', 'Offices', 'Staff may work from any company office; desks are booked a week ahead.'],
  ['ownership', 'Ownership', 'A service without a maintaining team is not deployed to production.'],
  [
    'storage-review',
    'Storage review',
    'Before a service gets its own storage, the design review checks the expected size.',
  ],
  [
    'retention',
    'Retention',
    'Retention periods for backups are set per data store and reviewed yearly.',
  ],
  [
    'incidents',
    'Incidents',
    'During an incident the lead of the owning team decides whether to fail over.',
  ],
  ['naming', 'Naming', 'Services are named after animals and data stores after minerals.'],
  ['access', 'Access requests', 'Access to a database is granted by the team that maintains it.'],
];

interface World {
  docs: HopDoc[];
  edges: HopEdge[];
  questions: HopQuestion[];
  unanswerable: string[];
}

export function multihopWorld(): World {
  const docs: HopDoc[] = [];
  const stated: HopEdge[] = [];
  const add = (id: string, title: string, sentences: string[]) =>
    docs.push({ id, text: `# ${title}\n\n${sentences.join(' ')}\n` });
  const edge = (cites: string, source: string, relation: string, target: string, d: string) =>
    stated.push({ cites, source, relation, target, description: d });

  const storeOf = (i: number) => STORES[(i * 7 + 3) % STORES.length];
  const teamOf = (store: string) => pick(TEAMS, `team-of-${store}`);
  const regionOf = (store: string) => pick(REGIONS, `region-of-${store}`);
  const daysOf = (store: string) => `${21 + STORES.indexOf(store) * 3} days`;
  const leadOf = (team: string) => PEOPLE[TEAMS.indexOf(team)];
  const cityOf = (person: string) => CITIES[(PEOPLE.indexOf(person) * 3 + 1) % CITIES.length];

  SERVICES.forEach((service, i) => {
    const store = storeOf(i);
    const id = `service-${service.toLowerCase()}`;
    const says = pick(
      [
        `${service} keeps its records in ${store}.`,
        `All state of ${service} lives in the ${store} database.`,
        `${service} writes to ${store} and reads nothing else.`,
      ],
      id,
    );
    add(id, `${service} service`, [
      `The ${service} service handles ${FUNCTIONS[i]}.`,
      says,
      pick(
        [
          'It is deployed twice a week.',
          'It exposes a small HTTP API.',
          'It scales on queue depth.',
        ],
        `${id}-x`,
      ),
    ]);
    edge(id, service, 'stores_data_in', store, `${service} keeps its records in ${store}`);
  });

  for (const store of STORES) {
    const id = `store-${store.toLowerCase()}`;
    const team = teamOf(store);
    const region = regionOf(store);
    add(id, `${store} database`, [
      pick(
        [`${store} is hosted in ${region}.`, `The ${store} cluster runs in ${region}.`],
        `${id}-r`,
      ),
      pick([`Team ${team} maintains it.`, `It is looked after by the ${team} team.`], `${id}-t`),
      `Its backups are kept for ${daysOf(store)}.`,
    ]);
    edge(id, store, 'hosted_in', region, `${store} is hosted in ${region}`);
    edge(id, team, 'maintains', store, `Team ${team} maintains ${store}`);
    edge(
      id,
      store,
      'keeps_backups_for',
      daysOf(store),
      `Backups of ${store} are kept for ${daysOf(store)}`,
    );
  }

  for (const team of TEAMS) {
    const id = `team-${team.toLowerCase()}`;
    const lead = leadOf(team);
    add(id, `Team ${team}`, [`${lead} leads team ${team}.`, 'The team meets on Thursdays.']);
    edge(id, lead, 'leads', team, `${lead} leads team ${team}`);
  }
  for (const person of PEOPLE) {
    const id = `person-${person.split(' ')[1].toLowerCase()}`;
    const city = cityOf(person);
    add(id, person, [`${person} works from the ${city} office.`, 'Mentoring is on Fridays.']);
    edge(id, person, 'works_from', city, `${person} works from the ${city} office`);
  }
  for (const [id, title, text] of GENERAL) add(id, title, [text]);

  // Faults: a third of the edges never recorded, one in ten citing elsewhere.
  const edges = stated
    .filter((e) => hash(`drop ${e.source} ${e.relation}`) % 3 !== 0)
    .map((e) =>
      hash(`wrong ${e.source} ${e.relation}`) % 10 === 0
        ? { ...e, cites: pick(docs, `cite ${e.source} ${e.relation}`).id }
        : e,
    );

  const asked: Omit<HopQuestion, 'split'>[] = [];
  const ask = (id: string, query: string, support: string[], answer: string) =>
    asked.push({ id, query, support, answer });
  const doc = (kind: string, name: string) => `${kind}-${name.toLowerCase()}`;
  const personDoc = (p: string) => doc('person', p.split(' ')[1]);

  SERVICES.forEach((service, i) => {
    const store = storeOf(i);
    const support = [doc('service', service), doc('store', store)];
    ask(
      `region-${service}`,
      pick(
        [
          `In which region is the data store used by ${service} hosted?`,
          `Where does the database behind the ${service} service run?`,
        ],
        `q-region-${service}`,
      ),
      support,
      regionOf(store),
    );
    ask(
      `backups-${service}`,
      pick(
        [
          `How long are backups kept for the storage that ${service} depends on?`,
          `What is the backup retention of the database ${service} writes to?`,
        ],
        `q-backups-${service}`,
      ),
      support,
      daysOf(store),
    );
  });
  for (const store of STORES) {
    const team = teamOf(store);
    const lead = leadOf(team);
    ask(
      `lead-${store}`,
      pick(
        [
          `Who leads the team that maintains ${store}?`,
          `Which person is in charge of the group looking after the ${store} database?`,
        ],
        `q-lead-${store}`,
      ),
      [doc('store', store), doc('team', team)],
      lead,
    );
    ask(
      `office-${store}`,
      pick(
        [
          `From which office does the lead of the team owning ${store} work?`,
          `In what city sits the lead responsible for the ${store} database?`,
        ],
        `q-office-${store}`,
      ),
      [doc('store', store), doc('team', team), personDoc(lead)],
      cityOf(lead),
    );
  }
  // Half and half by hash: the held-out report needs as many questions as tuning.
  const ordered = [...asked].sort((a, b) => hash(`split ${a.id}`) - hash(`split ${b.id}`));
  const dev = new Set(ordered.slice(0, Math.ceil(ordered.length / 2)).map((q) => q.id));
  const questions = asked.map((q) => ({ ...q, split: (dev.has(q.id) ? 'dev' : 'test') as Split }));

  const unanswerable = [
    'Which region hosts the data store used by Okapi?',
    'Who leads the team that maintains Malachite?',
    'What is the airspeed of an unladen swallow?',
    'How do I renew a passport for a child?',
    'Which wine goes with grilled sardines?',
    'When was the cathedral roof last repaired?',
  ];
  return { docs, edges, questions, unanswerable };
}
