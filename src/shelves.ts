/** The shelves of the shop, from left to right. */
export const SHELVES = ["bread", "fruit", "tea"] as const

export type Shelf = typeof SHELVES[number]

/** The place of a shelf, from 1. */
export function placeOf(shelf: Shelf): number {
  return SHELVES.indexOf(shelf) + 1
}
