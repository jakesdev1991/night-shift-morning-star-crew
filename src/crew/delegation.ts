import { CREW_ROLES } from "./roles.ts";

export function canHandOff(from: string, to: string): boolean {
  const role = CREW_ROLES.find((r) => r.name === from);
  return role ? role.handsOffTo.includes(to) : false;
}
