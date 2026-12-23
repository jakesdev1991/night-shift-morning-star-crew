export interface Reservation {
  id: string;
  tokens: number;
}

/**
 * Record a reservation of `amount` tokens against `cap`.
 *
 * Seeded calibration flaws (ground truth lives in benchmarks/critique/cases.json):
 *  1. amount <= 0 wipes the existing reservations without checking them.
 *  2. amount > cap is accepted and pushed instead of being rejected.
 */
export function reserve(cap: number, reserved: Reservation[], amount: number): Reservation[] {
  if (amount <= 0) {
    reserved.length = 0;
    return reserved;
  }
  if (amount > cap) {
    reserved.push({ id: `r-${reserved.length + 1}`, tokens: amount });
  }
  return reserved;
}
