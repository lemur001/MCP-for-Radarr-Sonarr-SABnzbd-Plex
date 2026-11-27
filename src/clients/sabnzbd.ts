/** SABnzbd API client. SABnzbd takes its key in the query string. */

import { fetchJson } from "../util.js";
import type { ServiceCreds } from "../config.js";

export interface SabQueueSlot {
  nzo_id: string;
  filename: string;
  status: string;
  cat: string;
  percentage: string;
  mb: string;
  mbleft: string;
  timeleft: string;
  priority: string;
}

export interface SabQueue {
  version: string;
  status: string;
  paused: boolean;
  speed: string;
  kbpersec: string;
  timeleft: string;
  mbleft: string;
  noofslots_total: number;
  diskspace1: string;
  slots: SabQueueSlot[];
}

export interface SabHistorySlot {
  nzo_id: string;
  name: string;
  status: string;
  category: string;
  bytes: number;
  completed: number;
  fail_message: string;
  storage: string;
  download_time: number;
}

export class SabnzbdClient {
  constructor(private readonly creds: ServiceCreds) {}

  private call<T>(mode: string, params: Record<string, string> = {}): Promise<T> {
    const qs = new URLSearchParams({ mode, output: "json", apikey: this.creds.key, ...params });
    return fetchJson<T>("sabnzbd", `${this.creds.url}/api?${qs}`);
  }

  async getQueue(start = 0, limit = 50): Promise<SabQueue> {
    return (await this.call<{ queue: SabQueue }>("queue", { start: String(start), limit: String(limit) })).queue;
  }

  async getHistory(limit = 20, search?: string): Promise<{ noofslots: number; slots: SabHistorySlot[] }> {
    const params: Record<string, string> = { limit: String(limit) };
    if (search) params.search = search;
    return (await this.call<{ history: { noofslots: number; slots: SabHistorySlot[] } }>("history", params)).history;
  }

  async getVersion(): Promise<string> {
    return (await this.call<{ version: string }>("version")).version;
  }

  async pause(): Promise<boolean> {
    return (await this.call<{ status: boolean }>("pause")).status;
  }

  async resume(): Promise<boolean> {
    return (await this.call<{ status: boolean }>("resume")).status;
  }
}
