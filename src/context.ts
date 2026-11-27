import type { Config } from "./config.js";
import { RadarrClient, SonarrClient } from "./clients/arr.js";
import { PlexClient } from "./clients/plex.js";
import { SabnzbdClient } from "./clients/sabnzbd.js";
import { SeerrClient } from "./clients/seerr.js";
import { RecommendationStore } from "./recommend/store.js";

export interface Ctx {
  config: Config;
  radarr?: RadarrClient;
  sonarr?: SonarrClient;
  sabnzbd?: SabnzbdClient;
  plex?: PlexClient;
  seerr?: SeerrClient;
  store: RecommendationStore;
}

export function createContext(config: Config): Ctx {
  return {
    config,
    radarr: config.radarr && new RadarrClient(config.radarr),
    sonarr: config.sonarr && new SonarrClient(config.sonarr),
    sabnzbd: config.sabnzbd && new SabnzbdClient(config.sabnzbd),
    plex: config.plex && new PlexClient(config.plex),
    seerr: config.seerr && new SeerrClient(config.seerr),
    store: new RecommendationStore(config.dataDir),
  };
}
