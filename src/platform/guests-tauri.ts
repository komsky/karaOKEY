/** Desktop guest server: Tauri commands `guest_server_*` + events `guest-*` (src-tauri/src/guests.rs). */
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { GuestEvent, GuestServerApi, GuestServerInfo } from "./types";

const EVENTS = ["join", "leave", "request", "reaction", "skip"] as const;

export const tauriGuests: GuestServerApi = {
  start: (port) => invoke<GuestServerInfo>("guest_server_start", port ? { port } : {}),
  stop: () => invoke<void>("guest_server_stop"),
  publish: (state) => invoke<void>("guest_server_publish", { value: state }),
  onEvent(handler) {
    const uns: (() => void)[] = [];
    let cancelled = false;
    for (const t of EVENTS) {
      listen<Record<string, unknown>>(`guest-${t}`, (e) => handler({ ...(e.payload as object), type: t } as GuestEvent))
        .then((u) => (cancelled ? u() : uns.push(u)))
        .catch(console.error);
    }
    return () => {
      cancelled = true;
      uns.splice(0).forEach((u) => u());
    };
  },
};
