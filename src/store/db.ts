/** Production SQLite driver, connection lifecycle and transactions are not implemented. */
export function open_database(): never {
  throw new Error("store database not implemented: production SQLite driver is not selected");
}
