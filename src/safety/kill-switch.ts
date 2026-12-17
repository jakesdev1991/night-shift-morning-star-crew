export function killSwitchEngaged(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.NIGHT_SHIFT_KILL_SWITCH === "1";
}
