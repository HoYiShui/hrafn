import { z } from "zod";
import { ingress_operations } from "../runtime/ingress.js";
import { get_database_info } from "./db-connection.js";
import { define_operation, type DbOperations } from "./db-operation.js";

export { define_operation, type DbOperation, type DbOperations } from "./db-operation.js";

export const database_operations = {
  get_database_info: define_operation("read", z.undefined(), get_database_info),
  ...ingress_operations,
} satisfies DbOperations;
