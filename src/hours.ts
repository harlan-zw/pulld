/** The hour when the shop opens, and the hour when it closes. */
export const OPENS = 9
export const CLOSES = 17

/** Says if the shop is open at this hour of the day. */
export function isOpen(hour: number): boolean {
  return hour >= OPENS && hour < CLOSES
}

/** How many hours the shop is open each day. */
export function hoursOpen(): number {
  return CLOSES - OPENS
}
