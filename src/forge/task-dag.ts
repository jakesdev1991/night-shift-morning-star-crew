/**
 * Task DAG planning for Forge.coordinate (PR8). Pure, deterministic:
 * validates duplicate ids, unknown dependencies and cycles (reporting the
 * cycle path), computes a topological order plus execution waves, and
 * reports which tasks are ready given completed/running sets.
 */
export interface TaskSpec {
  id: string;
  title?: string;
  dependsOn?: string[];
}

export interface PlannedTask {
  id: string;
  title?: string;
  dependsOn: string[];
  order: number;
}

export interface TaskPlan {
  tasks: PlannedTask[];
  waves: string[][];
  order: string[];
}

export function planTaskDag(specs: TaskSpec[]): TaskPlan {
  const byId = new Map<string, TaskSpec>();
  for (const spec of specs) {
    if (typeof spec.id !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,80}$/.test(spec.id)) {
      throw new Error(`invalid task id: ${JSON.stringify(spec.id)}`);
    }
    if (byId.has(spec.id)) throw new Error(`duplicate task id: ${spec.id}`);
    byId.set(spec.id, spec);
  }
  for (const spec of specs) {
    for (const dep of spec.dependsOn ?? []) {
      if (dep === spec.id) throw new Error(`task ${spec.id} depends on itself`);
      if (!byId.has(dep)) throw new Error(`task ${spec.id} depends on unknown task ${dep}`);
    }
  }
  // Kahn's algorithm with deterministic ordering (insertion order of specs).
  const index = new Map(specs.map((s, i) => [s.id, i]));
  const indegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  for (const spec of specs) {
    const deps = [...new Set(spec.dependsOn ?? [])];
    indegree.set(spec.id, deps.length);
    for (const dep of deps) {
      const list = dependents.get(dep) ?? [];
      list.push(spec.id);
      dependents.set(dep, list);
    }
  }
  const ready = specs.filter((s) => (indegree.get(s.id) ?? 0) === 0).map((s) => s.id);
  const order: string[] = [];
  const waves: string[][] = [];
  while (ready.length > 0) {
    ready.sort((a, b) => (index.get(a) ?? 0) - (index.get(b) ?? 0));
    waves.push([...ready]);
    const nextReady: string[] = [];
    for (const id of ready) {
      order.push(id);
      for (const dep of dependents.get(id) ?? []) {
        const remaining = (indegree.get(dep) ?? 0) - 1;
        indegree.set(dep, remaining);
        if (remaining === 0) nextReady.push(dep);
      }
    }
    ready.length = 0;
    ready.push(...nextReady);
  }
  if (order.length !== specs.length) {
    // Find a concrete cycle among the remaining nodes for an actionable error.
    const remaining = specs.filter((s) => !order.includes(s.id)).map((s) => s.id);
    const cycle = findCycle(remaining, new Map(specs.map((s) => [s.id, (s.dependsOn ?? []).filter((d) => remaining.includes(d))])));
    throw new Error(`task dependency cycle detected: ${cycle.join(" -> ")}`);
  }
  return {
    tasks: specs.map((s, i) => ({
      id: s.id,
      ...(s.title ? { title: s.title } : {}),
      dependsOn: [...new Set(s.dependsOn ?? [])],
      order: order.indexOf(s.id),
    })),
    waves,
    order,
  };
}

function findCycle(nodes: string[], edges: Map<string, string[]>): string[] {
  const state = new Map<string, 0 | 1 | 2>();
  const stack: string[] = [];
  const visit = (node: string): string[] | null => {
    state.set(node, 1);
    stack.push(node);
    for (const next of edges.get(node) ?? []) {
      if (state.get(next) === 1) {
        const start = stack.indexOf(next);
        return [...stack.slice(start), next];
      }
      if ((state.get(next) ?? 0) === 0) {
        const found = visit(next);
        if (found) return found;
      }
    }
    stack.pop();
    state.set(node, 2);
    return null;
  };
  for (const node of nodes) {
    if ((state.get(node) ?? 0) === 0) {
      const found = visit(node);
      if (found) return found;
    }
  }
  return nodes.slice(0, 1);
}

export function readyTasks(specs: TaskSpec[], completed: string[], running: string[] = []): string[] {
  const done = new Set(completed);
  const busy = new Set(running);
  const known = new Set(specs.map((s) => s.id));
  for (const id of [...done, ...busy]) {
    if (!known.has(id)) throw new Error(`unknown task id: ${id}`);
  }
  planTaskDag(specs); // validate the DAG even when querying readiness
  return specs
    .filter((s) => !done.has(s.id) && !busy.has(s.id))
    .filter((s) => (s.dependsOn ?? []).every((d) => done.has(d)))
    .map((s) => s.id);
}
