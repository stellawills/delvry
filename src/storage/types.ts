import type { loadConfig } from "../config/env.js";
import type { ProviderEnvironment, ProviderId } from "../providers/types.js";
export type Config = ReturnType<typeof loadConfig>;
export type Row = Record<string, string | number | null>;
export type Query = (
  sql: string,
  args?: Row[string][],
) => Promise<{ rows: Row[]; changes: number }>;
export interface Driver {
  query: Query;
  check: () => Promise<boolean>;
  close: () => Promise<void>;
  disconnect: () => void;
}
export type Owner = {
  user_id: string;
  provider: ProviderId;
  environment: ProviderEnvironment;
};
