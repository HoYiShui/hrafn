import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { get_database_info, type TransactionMode } from "./db-connection.js";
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

export const database_operations = {
  get_database_info: define_operation("read", z.undefined(), get_database_info),
} satisfies DbOperations;
