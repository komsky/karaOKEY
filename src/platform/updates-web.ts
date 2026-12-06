/**
 * Browser build: there is nothing to install, so update checks only answer from a test mock
 * (`window.__KARAOKEY_UPDATE_MOCK__`, set by Playwright before the app loads). Without it: no update.
 */
import { version as pkgVersion } from "../../package.json";
import type { UpdateInfo, UpdatesApi } from "./types";

export interface WebUpdateMock {
  /** pretend the running app is this version (default: package.json) */
  currentVersion?: string;
  /** what check() answers; "offline" rejects */
  info?: Partial<UpdateInfo> | "offline";
  /** simulated download time, ms (default 600) */
  downloadMs?: number;
}

declare global {
  interface Window {
    __KARAOKEY_UPDATE_MOCK__?: WebUpdateMock;
    /** set by the mock install() so tests can assert it ran */
    __KARAOKEY_UPDATE_INSTALLED__?: string;
  }
}

const mock = (): WebUpdateMock | undefined => (typeof window !== "undefined" ? window.__KARAOKEY_UPDATE_MOCK__ : undefined);

export function createWebUpdates(): UpdatesApi {
  return {
    async currentVersion() {
      return mock()?.currentVersion ?? pkgVersion;
    },
    async check() {
      const m = mock();
      const current = m?.currentVersion ?? pkgVersion;
      if (m?.info === "offline") throw new Error("offline");
      const info = m?.info;
      if (!info) return { available: false, version: current, currentVersion: current, notes: "", setupUrl: "", sizeBytes: 0, publishedAt: "" };
      return { available: true, version: current, notes: "", setupUrl: "", sizeBytes: 0, publishedAt: "", ...info, currentVersion: current };
    },
    async download(info, onProgress) {
      const total = info.sizeBytes || 1_000_000;
      const ms = mock()?.downloadMs ?? 600;
      const steps = 6;
      for (let i = 1; i <= steps; i++) {
        await new Promise((r) => setTimeout(r, ms / steps));
        onProgress({ received: Math.round((total * i) / steps), total });
      }
      return `Downloads/${info.setupUrl.split("/").pop() || "KaraOKEY-setup.exe"}`;
    },
    async install(path) {
      if (typeof window !== "undefined") window.__KARAOKEY_UPDATE_INSTALLED__ = path;
    },
  };
}
