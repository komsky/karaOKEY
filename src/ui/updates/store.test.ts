import { beforeEach, describe, expect, it, vi } from "vitest";
import type { UpdateInfo, UpdatesApi } from "../../platform/types";

const settings = new Map<string, unknown>();
const fake = {
  current: "0.1.8",
  check: vi.fn<UpdatesApi["check"]>(),
  download: vi.fn<UpdatesApi["download"]>(),
  install: vi.fn<UpdatesApi["install"]>(),
};

vi.mock("../../platform", () => ({
  platform: {
    getSetting: async (k: string, fb: unknown) => (settings.has(k) ? settings.get(k) : fb),
    setSetting: async (k: string, v: unknown) => void settings.set(k, v),
    updates: {
      currentVersion: async () => fake.current,
      check: (f?: boolean) => fake.check(f),
      download: (i: UpdateInfo, p: Parameters<UpdatesApi["download"]>[1]) => fake.download(i, p),
      install: (p: string) => fake.install(p),
    },
  },
}));

const { useUpdates, LAST_RUN_KEY, AUTO_CHECK_KEY } = await import("./store");

const INFO: UpdateInfo = {
  available: true,
  version: "0.1.9",
  currentVersion: "0.1.8",
  notes: "- New",
  setupUrl: "https://github.com/komsky/karaOKEY/releases/download/nightly/KaraOKEY_0.1.9_x64-setup.exe",
  sizeBytes: 100,
  publishedAt: "2026-12-06T18:20:11Z",
};
const initial = useUpdates.getState();

beforeEach(() => {
  settings.clear();
  fake.current = "0.1.8";
  fake.check.mockReset();
  fake.download.mockReset();
  fake.install.mockReset();
  useUpdates.setState(initial, true);
});

describe("updates store", () => {
  it("fresh install: remembers the version, no What's new", async () => {
    await useUpdates.getState().init();
    expect(useUpdates.getState().whatsNew).toBeNull();
    expect(settings.get(LAST_RUN_KEY)).toBe("0.1.8");
    expect(useUpdates.getState().autoCheck).toBe(true);
  });

  it("after an update: What's new once, then remembered", async () => {
    settings.set(LAST_RUN_KEY, "0.1.6");
    settings.set(AUTO_CHECK_KEY, false);
    await useUpdates.getState().init();
    expect(useUpdates.getState().whatsNew).toEqual({ from: "0.1.6", to: "0.1.8" });
    expect(useUpdates.getState().autoCheck).toBe(false);
    useUpdates.getState().closeWhatsNew();
    expect(useUpdates.getState().whatsNew).toBeNull();
    expect(settings.get(LAST_RUN_KEY)).toBe("0.1.8");
  });

  it("background check is silent when offline; a manual check reports it", async () => {
    fake.check.mockRejectedValue(new Error("offline"));
    expect(await useUpdates.getState().check(false)).toBeNull();
    expect(useUpdates.getState().checkError).toBeNull();
    await useUpdates.getState().check(true);
    expect(fake.check).toHaveBeenLastCalledWith(true);
    expect(useUpdates.getState().checkError).toBe("offline");
  });

  it("Later hides this version; download then install", async () => {
    fake.check.mockResolvedValue(INFO);
    await useUpdates.getState().check();
    useUpdates.getState().openDialog();
    useUpdates.getState().later();
    expect(useUpdates.getState()).toMatchObject({ dialogOpen: false, dismissed: "0.1.9" });

    fake.download.mockImplementation(async (_i, onProgress) => {
      onProgress({ received: 50, total: 100 });
      expect(useUpdates.getState().phase).toBe("downloading");
      expect(useUpdates.getState().progress).toEqual({ received: 50, total: 100 });
      return "C:/Users/x/Downloads/KaraOKEY_0.1.9_x64-setup.exe";
    });
    await useUpdates.getState().download();
    expect(useUpdates.getState().phase).toBe("ready");
    await useUpdates.getState().install();
    expect(fake.install).toHaveBeenCalledWith("C:/Users/x/Downloads/KaraOKEY_0.1.9_x64-setup.exe");
  });

  it("a failed download shows the error and can be retried", async () => {
    fake.check.mockResolvedValue(INFO);
    await useUpdates.getState().check();
    fake.download.mockRejectedValueOnce(new Error("download incomplete"));
    await useUpdates.getState().download();
    expect(useUpdates.getState()).toMatchObject({ phase: "error", downloadError: "download incomplete" });
    fake.download.mockResolvedValueOnce("p");
    await useUpdates.getState().download();
    expect(useUpdates.getState().phase).toBe("ready");
  });
});
