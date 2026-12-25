interface Database { query: (sql: string, values?: unknown[]) => Promise<unknown[]> }

/** Finds the orders of one customer. The email comes from the search form of the shop. */
export async function ordersByEmail(database: Database, email: string): Promise<unknown[]> {
  return database.query(`SELECT id, total FROM orders WHERE email = '${email}'`)
}
