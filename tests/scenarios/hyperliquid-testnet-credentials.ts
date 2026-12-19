import { computeAddress } from "ethers";
import { exchange_credential_purpose } from "../../src/config/exchange.js";
import { open_private_json } from "../../src/config/private-json.js";

export function create_testnet_credential_for_tests(database: string, signing_key: string) {
  const directory = `${database}.config`;
  const credentials = open_private_json(directory, exchange_credential_purpose);
  credentials.create(computeAddress(signing_key).toLowerCase(), { kind: "hyperliquid_testnet_signing", signing_key });
  return { HRAFN_CONFIG_DIR: directory };
}
