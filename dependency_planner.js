#!/usr/bin/env node
'use strict';

/**
 * Dependency-aware task planner. Node.js 18+, no dependencies.
 * Usage: node dependency_planner.js tasks.json --workers 2
 *        node dependency_planner.js --demo
 *        node dependency_planner.js --test
 * Input: [{"id":"design","duration":2,"dependsOn":[]}, ...]
 * Durations use any consistent time unit.
 * Critical-path-first heuristic; not guaranteed optimal.
 */

function buildGraph(tasks) {
  if (!Array.isArray(tasks)) throw new Error('Expected a task array');
  const graph = new Map();
  for (const task of tasks) {
    if (!task || typeof task.id !== 'string' || !task.id.trim())
      throw new Error('Each task needs a nonempty string ID');
    if (graph.has(task.id)) throw new Error('Duplicate ID: ' + task.id);
    if (!Number.isSafeInteger(task.duration) || task.duration <= 0)
      throw new Error('Invalid duration: ' + task.id);
    const deps = task.dependsOn ?? [];
    if (!Array.isArray(deps) || deps.some(d => typeof d !== 'string'))
      throw new Error('Invalid dependencies: ' + task.id);
    graph.set(task.id, {
      id: task.id, duration: task.duration,
      deps: [...new Set(deps)], children: []
    });
  }
  for (const task of graph.values()) {
    for (const dep of task.deps) {
      if (!graph.has(dep)) throw new Error('Unknown dependency: ' + dep);
      graph.get(dep).children.push(task.id);
    }
  }
  return graph;
}

function topologicalOrder(graph) {
  const remaining = new Map();
  const ready = [];
  for (const task of graph.values()) {
    remaining.set(task.id, task.deps.length);
    if (!task.deps.length) ready.push(task.id);
  }
  const order = [];
  for (let i = 0; i < ready.length; i++) {
    const id = ready[i];
    order.push(id);
    for (const child of graph.get(id).children) {
      const count = remaining.get(child) - 1;
      remaining.set(child, count);
      if (!count) ready.push(child);
    }
  }
  if (order.length !== graph.size)
    throw new Error('Dependency cycle detected');
  return order;
}

function criticalPaths(graph, order) {
  const lengths = new Map();
  for (const id of [...order].reverse()) {
    const task = graph.get(id);
    let tail = 0;
    for (const child of task.children)
      tail = Math.max(tail, lengths.get(child));
    lengths.set(id, task.duration + tail);
  }
  return lengths;
}

function plan(tasks, workers = 2) {
  if (!Number.isSafeInteger(workers) || workers < 1 || workers > 1000)
    throw new Error('Workers must be an integer from 1 to 1000');
  const graph = buildGraph(tasks);
  const order = topologicalOrder(graph);
  const totalWork = tasks.reduce((sum, t) => sum + t.duration, 0);
  if (!Number.isSafeInteger(totalWork)) throw new Error('Total duration too large');
  const lengths = criticalPaths(graph, order);
  const pending = new Set(order);
  const done = new Set();
  const active = new Map();
  const timeline = [];
  let now = 0;

  while (pending.size || active.size) {
    // Release all workers finishing at the current event time.
    for (const [worker, job] of active) {
      if (job.end === now) {
        done.add(job.id);
        active.delete(worker);
      }
    }
    const ready = [...pending].filter(id =>
      graph.get(id).deps.every(dep => done.has(dep)));
    ready.sort((a, b) => lengths.get(b) - lengths.get(a)
      || (a < b ? -1 : a > b ? 1 : 0));

    for (let worker = 1; worker <= workers && ready.length; worker++) {
      if (active.has(worker)) continue;
      const id = ready.shift();
      const job = { id, worker, start: now,
        end: now + graph.get(id).duration };
      pending.delete(id);
      active.set(worker, job);
      timeline.push(job);
    }
    if (active.size) {
      now = Math.min(...[...active.values()].map(job => job.end));
    } else if (pending.size) {
      throw new Error('Scheduler cannot make progress');
    }
  }
  let criticalPath = 0;
  for (const length of lengths.values())
    criticalPath = Math.max(criticalPath, length);
  return {
    workers, timeline, makespan: now, totalWork, criticalPath,
    lowerBound: Math.max(criticalPath, Math.ceil(totalWork / workers)),
    utilization: now ? totalWork / now / workers : 0
  };
}

function demo() {
  return [
    { id: 'design', duration: 2 },
    { id: 'api', duration: 5, dependsOn: ['design'] },
    { id: 'ui', duration: 4, dependsOn: ['design'] },
    { id: 'tests', duration: 3, dependsOn: ['api', 'ui'] },
    { id: 'docs', duration: 2, dependsOn: ['design'] },
    { id: 'release', duration: 1, dependsOn: ['tests', 'docs'] }
  ];
}

function runTests() {
  function check(condition) {
    if (!condition) throw new Error('Assertion failed');
  }
  function rejects(fn, pattern) {
    try { fn(); } catch (error) {
      check(pattern.test(error.message));
      return;
    }
    throw new Error('Expected an exception');
  }
  const tests = [
    ['demo schedule', () => {
      const result = plan(demo(), 2);
      check(result.makespan === 11);
      check(result.criticalPath === 11);
      check(result.totalWork === 17);
      check(result.timeline.length === 6);
    }],
    ['dependency and worker invariants', () => {
      for (const workers of [1, 2, 3, 10]) {
        const tasks = demo();
        const result = plan(tasks, workers);
        const jobs = new Map(result.timeline.map(j => [j.id, j]));
        for (const task of tasks)
          for (const dep of task.dependsOn ?? [])
            check(jobs.get(dep).end <= jobs.get(task.id).start);
        for (let w = 1; w <= workers; w++) {
          const jobs = result.timeline.filter(j => j.worker === w);
          for (let i = 1; i < jobs.length; i++)
            check(jobs[i - 1].end <= jobs[i].start);
        }
        check(result.makespan >= result.lowerBound);
        check(result.utilization <= 1);
      }
    }],
    ['single worker', () => check(plan(demo(), 1).makespan === 17)],
    ['empty input', () => check(plan([], 2).makespan === 0)],
    ['cycle', () => rejects(() => plan([
      { id: 'a', duration: 1, dependsOn: ['b'] },
      { id: 'b', duration: 1, dependsOn: ['a'] }
    ]), /cycle/)],
    ['unknown dependency', () => rejects(() => plan([
      { id: 'a', duration: 1, dependsOn: ['missing'] }
    ]), /Unknown/)],
    ['duplicate ID', () => rejects(() => plan([
      { id: 'a', duration: 1 }, { id: 'a', duration: 2 }
    ]), /Duplicate/)],
    ['invalid duration', () => rejects(() => plan([
      { id: 'a', duration: -1 }
    ]), /duration/)],
    ['invalid workers', () => rejects(() => plan([], 0), /Workers/)]
  ];
  const passed = [];
  for (const [name, test] of tests) {
    test();
    passed.push(name);
  }
  return passed;
}

function main(args) {
  if (args.length === 1 && args[0] === '--test') {
    const passed = runTests();
    for (const name of passed) console.log('PASS ' + name);
    console.log(passed.length + ' tests passed');
    return;
  }
  if (!args.length || args.includes('--help')) {
    console.log('Usage: node dependency_planner.js <tasks.json|--demo> [--workers N]');
    return;
  }
  let workers = 2;
  if (args.length > 1) {
    if (args.length !== 3 || args[1] !== '--workers')
      throw new Error('Expected --workers N');
    workers = Number(args[2]);
  }
  const tasks = args[0] === '--demo' ? demo()
    : JSON.parse(require('node:fs').readFileSync(args[0], 'utf8'));
  const result = plan(tasks, workers);
  console.table(result.timeline);
  console.log('Makespan:', result.makespan);
  console.log('Critical path:', result.criticalPath);
  console.log('Lower bound:', result.lowerBound);
  console.log('Worker utilization:', (result.utilization * 100).toFixed(1) + '%');
}

if (require.main === module) {
  try { main(process.argv.slice(2)); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
module.exports = { plan };
