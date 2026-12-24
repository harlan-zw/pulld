/** Adds the VAT to a price in cents. The rate is a percentage, such as 20. */
export function withVat(price: number, rate: number): number {
  return price + price * rate
}
