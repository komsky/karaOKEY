/** All-time achievements per singer (persisted). Tonight's come from the party history (src/party/achievements.ts). */
import { create } from "zustand";
import { persist, createJSONStorage } from "zustand/middleware";
import type { AchId } from "../party/achievements";

/** singers are matched across nights by name (case and spacing ignored) */
export const singerKey = (name: string) => name.trim().toLowerCase().replace(/\s+/g, " ");

interface AchState {
  /** singerKey -> achievement -> first unlocked (epoch ms) */
  byName: Record<string, Partial<Record<AchId, number>>>;
  /** record unlocks; returns the ones that are new all-time */
  grant(list: { name: string; id: AchId }[], at: number): Set<string>;
}

export const useAchievements = create<AchState>()(
  persist(
    (set, get) => ({
      byName: {},
      grant(list, at) {
        const byName = { ...get().byName };
        const fresh = new Set<string>();
        for (const u of list) {
          const k = singerKey(u.name);
          if (!k) continue;
          const mine = { ...(byName[k] ?? {}) };
          if (mine[u.id] === undefined) {
            mine[u.id] = at;
            fresh.add(`${k}:${u.id}`);
          }
          byName[k] = mine;
        }
        set({ byName });
        return fresh;
      },
    }),
    { name: "karaokey:achievements", storage: createJSONStorage(() => localStorage) },
  ),
);

export function allTimeFor(name: string): AchId[] {
  return Object.keys(useAchievements.getState().byName[singerKey(name)] ?? {}) as AchId[];
}
