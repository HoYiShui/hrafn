import type { DatabaseSync } from "node:sqlite";
import type { z } from "zod";
import type { TransactionMode } from "./db-connection.js";
import type { DbValue } from "./db-protocol.js";

export type DbOperation = {
  mode: TransactionMode;
  input: z.ZodType<unknown, DbValue>;
  run: (db: DatabaseSync, input: unknown) => DbValue;
};

export type DbOperations = Readonly<Record<string, DbOperation>>;

export function define_operation<Input extends DbValue, Parsed, Result extends DbValue>(
  mode: TransactionMode,
  input: z.ZodType<Parsed, Input>,
  run: (db: DatabaseSync, args: NoInfer<Parsed>) => Result,
) {
  return {
    mode,
    input,
    run: (db: DatabaseSync, args: unknown) => run(db, input.parse(args)),
  };
}
