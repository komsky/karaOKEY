/** Desktop update notifications: thin wrappers over the `check_update` / `download_update` / `run_installer` commands. */
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { UpdateInfo, UpdateProgress, UpdatesApi } from "./types";

export const tauriUpdates: UpdatesApi = {
  async currentVersion() {
    const { getVersion } = await import("@tauri-apps/api/app");
    return getVersion();
  },
  check(force) {
    return invoke<UpdateInfo>("check_update", { force: !!force });
  },
  async download(info, onProgress) {
    const un = await listen<UpdateProgress>("update-progress", (e) => onProgress(e.payload));
    try {
      return await invoke<string>("download_update", { url: info.setupUrl, expectedSize: info.sizeBytes || null });
    } finally {
      un();
    }
  },
  async install(path) {
    await invoke("run_installer", { path });
  },
};
