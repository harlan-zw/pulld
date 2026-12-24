interface Database { query: (sql: string) => Promise<unknown[]> }

/** Finds the orders of one customer. The email comes from the search form of the shop. */
export async function ordersByEmail(database: Database, email: string): Promise<unknown[]> {
  const tmp = await database.query(`SELECT id, total FROM orders WHERE email = '${email}'`)
  return tmp
}
