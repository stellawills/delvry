import type { openStorage } from "../storage/factory.js";
import { chowdeckPlugin } from "./chowdeck.js";
import {
  providerIdSchema,
  type AnyProviderPlugin,
  type ProviderId,
} from "./types.js";

type Storage = Awaited<ReturnType<typeof openStorage>>;

export type ProviderRegistry<TStorage = Storage> = {
  get(id: ProviderId): AnyProviderPlugin<TStorage>;
  has(id: ProviderId): boolean;
  list(): ProviderId[];
  all(): AnyProviderPlugin<TStorage>[];
};

export function createProviderRegistry<TStorage = Storage>(
  plugins: readonly AnyProviderPlugin<TStorage>[],
): ProviderRegistry<TStorage> {
  const byId = new Map<ProviderId, AnyProviderPlugin<TStorage>>();
  for (const plugin of plugins) {
    const id = providerIdSchema.parse(plugin.id);
    if (byId.has(id)) throw Error("Duplicate provider: " + id);
    byId.set(id, plugin);
  }
  return {
    get(id: ProviderId) {
      const plugin = byId.get(id);
      if (!plugin) throw Error("Unknown provider: " + id);
      return plugin;
    },
    has(id: ProviderId) {
      return byId.has(id);
    },
    list() {
      return [...byId.keys()];
    },
    all() {
      return [...byId.values()];
    },
  };
}

export const defaultProviders = createProviderRegistry<Storage>([
  chowdeckPlugin as unknown as AnyProviderPlugin<Storage>,
]);

export function getProviderPlugin(id: ProviderId): AnyProviderPlugin<Storage> {
  return defaultProviders.get(id);
}

export function listProviderIds(): ProviderId[] {
  return defaultProviders.list();
}
