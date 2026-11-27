import { join } from "node:path";
import type { Config } from "./config.js";
import { RadarrClient, SonarrClient } from "./clients/arr.js";
import { PlexClient } from "./clients/plex.js";
import { SabnzbdClient } from "./clients/sabnzbd.js";
import { SeerrClient } from "./clients/seerr.js";
import { RecommendationStore } from "./recommend/store.js";

/** One person's recommendation queue, keyed by their Plex server account id (owner = 1). */
export interface UserQueue {
  accountId: number;
  store: RecommendationStore;
}

export interface Ctx {
  config: Config;
  radarr?: RadarrClient;
  sonarr?: SonarrClient;
  sabnzbd?: SabnzbdClient;
  plex?: PlexClient;
  seerr?: SeerrClient;
  /** The server owner's queue (the same store as queueFor(1).store). */
  store: RecommendationStore;
  queueFor(accountId: number): UserQueue;
}

export function createContext(config: Config): Ctx {
  const ownerStore = new RecommendationStore(config.dataDir);
  return {
    config,
    radarr: config.radarr && new RadarrClient(config.radarr),
    sonarr: config.sonarr && new SonarrClient(config.sonarr),
    sabnzbd: config.sabnzbd && new SabnzbdClient(config.sabnzbd),
    plex: config.plex && new PlexClient(config.plex),
    seerr: config.seerr && new SeerrClient(config.seerr),
    store: ownerStore,
    queueFor(accountId: number): UserQueue {
      // The owner keeps the original file, so existing queues carry over.
      return accountId === 1
        ? { accountId, store: ownerStore }
        : { accountId, store: new RecommendationStore(join(config.dataDir, "users", String(accountId))) };
    },
  };
}
