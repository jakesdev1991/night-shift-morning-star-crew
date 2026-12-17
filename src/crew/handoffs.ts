export interface Handoff {
  from: string;
  to: string;
  job: string;
  at: string;
}

export function makeHandoff(from: string, to: string, job: string): Handoff {
  return { from, to, job, at: new Date().toISOString() };
}
