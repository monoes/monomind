/**
 * Call edges of Python, Go, Java, Rust, C#, C and C++ (#916), judged against the calls of
 * the corpus under `langs/` listed here by hand: the type checker that judges
 * TypeScript reads none of them. Each corpus also holds calls that must yield no
 * edge (of a parameter or a closure, into the standard library, in a comment or
 * a string, of a same-named method of another type), which precision counts.
 */

import type Database from 'better-sqlite3';
import type { Metrics } from './gate.js';
import { ratio } from './score.js';

/** Where each language's corpus is, and its calls: `file#caller` → `file#callee`. */
interface LanguageCorpus {
  root: string;
  /** `@line` marks a callee whose file declares its name twice. */
  calls: [string, string][];
}

export const LANGUAGES: Record<string, LanguageCorpus> = {
  python: {
    root: 'langs/python/',
    calls: [
      ['garden/soil.py#moisten', 'garden/soil.py#absorb'],
      ['garden/soil.py#rake', 'garden/soil.py#till'],
      ['garden/plants.py#sprout', 'garden/plants.py#grow'],
      ['garden/plants.py#mature', 'garden/plants.py#sprout'],
      ['garden/plants.py#plant_row', 'garden/soil.py#Soil'],
      ['garden/plants.py#plant_row', 'garden/soil.py#moisten'],
      // A method on the result of a call: missed.
      ['garden/plants.py#plant_row', 'garden/soil.py#absorb'],
      ['garden/plants.py#plant_row', 'garden/soil.py#till'],
      ['garden/plants.py#plant_row', 'garden/plants.py#Plant'],
      ['garden/main.py#tend', 'garden/plants.py#Tree'],
      ['garden/main.py#tend', 'garden/plants.py#mature'],
      ['garden/main.py#tend', 'garden/plants.py#grow'],
      ['garden/main.py#tend', 'garden/plants.py#plant_row'],
      ['garden/main.py#tend', 'garden/soil.py#rake'],
      // A method does not see its class's `bed`: the module's, not the `Sieve`.
      ['garden/beds.py#soak', 'garden/soil.py#absorb'],
      ['garden/beds.py#beds.py', 'garden/soil.py#Soil'],
      ['garden/beds.py#beds.py', 'garden/beds.py#Sieve'],
    ],
  },
  go: {
    root: 'langs/go/',
    calls: [
      ['soil/soil.go#Moisten', 'soil/soil.go#absorb'],
      ['soil/rake.go#Rake', 'soil/soil.go#Till'],
      ['plants/plants.go#Sprout', 'plants/plants.go#grow'],
      ['plants/plants.go#Row', 'soil/soil.go#Moisten'],
      ['plants/plants.go#Row', 'soil/soil.go#Till'],
      ['plants/plants.go#Row', 'soil/soil.go#NewBed'],
      // A method on the result of a call: missed.
      ['plants/plants.go#Row', 'soil/soil.go#Drain'],
      ['plants/plants.go#Row', 'plants/plants.go#Sprout'],
      ['plants/plants.go#Row', 'soil/rake.go#Rake'],
      ['plants/weed.go#Sprout', 'plants/weed.go#grow'],
      ['cmd/main.go#main', 'plants/plants.go#Row'],
      ['cmd/main.go#tend', 'cmd/main.go#water'],
      // A variable of one block says nothing about its namesake in the next.
      ['plants/beds.go#sift', 'plants/beds.go#Shake@6'],
      ['plants/beds.go#sift', 'plants/beds.go#Lift'],
    ],
  },
  java: {
    root: 'langs/java/src/main/java/garden/',
    calls: [
      ['soil/Bed.java#moisten', 'soil/Bed.java#absorb'],
      ['soil/Rake.java#rake', 'soil/Bed.java#till'],
      ['plants/Plant.java#sprout', 'plants/Plant.java#grow'],
      ['plants/Tree.java#Tree', 'soil/Bed.java#Bed'],
      ['plants/Tree.java#mature', 'plants/Plant.java#sprout'],
      ['plants/Tree.java#mature', 'plants/Plant.java#grow'],
      ['plants/Tree.java#water', 'soil/Bed.java#moisten'],
      ['plants/Tree.java#water', 'soil/Bed.java#Bed'],
      // A method on the result of `new`: missed.
      ['plants/Tree.java#water', 'soil/Bed.java#drain'],
      ['plants/Tree.java#water', 'soil/Rake.java#rake'],
      ['plants/Tree.java#water', 'soil/Bed.java#till'],
      // A variable of one loop says nothing about its namesake in the next.
      ['plants/Shed.java#sift', 'plants/Shed.java#shake@7'],
      ['plants/Shed.java#sift', 'plants/Shed.java#lift'],
    ],
  },
  rust: {
    root: 'langs/rust/',
    calls: [
      ['src/main.rs#main', 'src/plants.rs#new'],
      ['src/main.rs#main', 'src/plants.rs#sprout'],
      // A method on the result of a call: missed.
      ['src/main.rs#main', 'src/plants.rs#wilt'],
      ['src/main.rs#main', 'src/soil.rs#till'],
      ['src/main.rs#main', 'src/soil.rs#rake'],
      ['src/main.rs#main', 'src/main.rs#tend'],
      ['src/soil.rs#rake', 'src/soil.rs#till'],
      ['src/soil.rs#moisten', 'src/soil.rs#absorb'],
      ['src/plants.rs#sprout', 'src/plants.rs#grow@20'],
      ['src/plants.rs#water', 'src/soil.rs#moisten'],
      ['src/plants.rs#water', 'src/plants.rs#grow@20'],
      ['src/plants.rs#weed', 'src/plants.rs#grow@29'],
      // A trait method on a value of a generic type.
      ['src/plants.rs#measure', 'src/plants.rs#height'],
      // A `let` that shadows says nothing about the calls before it.
      ['src/sieves.rs#sift', 'src/sieves.rs#shake@6'],
      ['src/sieves.rs#sift', 'src/sieves.rs#lift'],
    ],
  },
  csharp: {
    root: 'langs/csharp/Garden/',
    calls: [
      ['Soil/Bed.cs#Moisten', 'Soil/Bed.cs#Absorb'],
      ['Soil/Rake.cs#Dig', 'Soil/Bed.cs#Till'],
      ['Plants/Plant.cs#Sprout', 'Plants/Plant.cs#Grow'],
      ['Plants/Tree.cs#Tree', 'Soil/Bed.cs#Bed'],
      ['Plants/Tree.cs#Mature', 'Plants/Plant.cs#Sprout'],
      ['Plants/Tree.cs#Mature', 'Plants/Plant.cs#Grow'],
      ['Plants/Tree.cs#Water', 'Soil/Bed.cs#Moisten'],
      ['Plants/Tree.cs#Water', 'Soil/Bed.cs#Bed'],
      // A method on the result of `new`: missed.
      ['Plants/Tree.cs#Water', 'Soil/Bed.cs#Drain'],
      ['Plants/Tree.cs#Water', 'Soil/Rake.cs#Dig'],
      ['Plants/Tree.cs#Water', 'Soil/Bed.cs#Till'],
      // A variable of one loop says nothing about its namesake in the next.
      ['Plants/Shed.cs#Sift', 'Plants/Shed.cs#Shake@9'],
      ['Plants/Shed.cs#Sift', 'Plants/Shed.cs#Lift'],
    ],
  },
  c: {
    root: 'langs/c/src/',
    calls: [
      ['soil.c#moisten', 'soil.c#absorb'],
      // Declared in soil.h, defined in soil.c.
      ['rake.c#rake', 'soil.c#till'],
      ['plants.c#sprout', 'plants.c#grow'],
      ['plants.c#water', 'soil.c#moisten'],
      ['plants.c#water', 'soil.h#level'],
      // The static grow() of its own file, not plants.c's.
      ['weed.c#weed', 'weed.c#grow'],
      ['main.c#tend', 'plants.c#sprout'],
      ['main.c#tend', 'soil.c#till'],
      ['main.c#main', 'main.c#tend'],
      ['main.c#main', 'plants.c#water'],
      // A call through a function pointer: missed.
      ['main.c#main', 'soil.c#moisten'],
    ],
  },
  cpp: {
    root: 'langs/cpp/',
    calls: [
      ['src/soil.cpp#Bed::moisten', 'src/soil.cpp#Bed::absorb'],
      ['src/soil.cpp#rake', 'src/soil.cpp#Bed::till'],
      ['include/plant.hpp#sprout', 'include/plant.hpp#grow'],
      ['src/plant.cpp#Tree::mature', 'include/plant.hpp#sprout'],
      ['src/plant.cpp#Tree::mature', 'include/plant.hpp#grow'],
      ['src/plant.cpp#Tree::water', 'src/soil.cpp#Bed::moisten'],
      ['src/plant.cpp#Tree::water', 'include/soil.hpp#Bed'],
      // A method on the result of a call: missed.
      ['src/plant.cpp#Tree::water', 'include/soil.hpp#drain'],
      ['src/plant.cpp#Tree::water', 'src/soil.cpp#rake'],
      ['src/plant.cpp#Tree::water', 'src/soil.cpp#Bed::till'],
      // A variable of one loop says nothing about its namesake in the next.
      ['src/shed.cpp#sift', 'src/shed.cpp#shake@4'],
      ['src/shed.cpp#sift', 'src/shed.cpp#lift'],
      ['src/main.cpp#tend', 'src/plant.cpp#Tree::mature'],
      ['src/main.cpp#tend', 'src/plant.cpp#Tree::water'],
      ['src/main.cpp#main', 'src/main.cpp#tend'],
    ],
  },
};

interface EdgeRow {
  from: string;
  to: string;
  line: number | null;
}

/** `calls.<language>.precision` and `.recall` over every `CALLS` edge from the language's files. */
export function languageMetrics(db: Database.Database): Metrics {
  const rows = db
    .prepare(
      `SELECT DISTINCT s.file_path || '#' || s.name AS "from",
              t.file_path || '#' || t.name AS "to", t.start_line AS line
       FROM edges e JOIN nodes s ON s.id = e.source_id JOIN nodes t ON t.id = e.target_id
       WHERE e.relation = 'CALLS' AND s.file_path LIKE 'langs/%'`,
    )
    .all() as EdgeRow[];
  const metrics: Metrics = {};
  for (const [language, { root, calls }] of Object.entries(LANGUAGES)) {
    const edges = rows.filter((r) => r.from.startsWith(root));
    const holds = ([from, to]: [string, string], edge: EdgeRow): boolean => {
      const [callee, line] = to.split('@');
      return (
        edge.from === root + from &&
        edge.to === root + callee &&
        (line === undefined || edge.line === Number(line))
      );
    };
    const confirmed = edges.filter((edge) => calls.some((call) => holds(call, edge)));
    const found = calls.filter((call) => edges.some((edge) => holds(call, edge)));
    metrics[`calls.${language}.precision`] = ratio(confirmed.length, edges.length);
    metrics[`calls.${language}.recall`] = ratio(found.length, calls.length);
  }
  return metrics;
}
