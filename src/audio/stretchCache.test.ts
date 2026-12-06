import { describe, expect, it } from "vitest";
import { ByteBudgetLru, audioBufferBytes } from "./stretchCache";

describe("ByteBudgetLru", () => {
  it("evicts least recently used entries over the budget", () => {
    const evicted: string[] = [];
    const c = new ByteBudgetLru<string>(100);
    c.add("a", 40, () => evicted.push("a"));
    c.add("b", 40, () => evicted.push("b"));
    c.touch("a");
    c.add("c", 40, () => evicted.push("c"));
    expect(evicted).toEqual(["b"]);
    expect(c.total).toBe(80);
    expect(c.has("a") && c.has("c")).toBe(true);
  });

  it("never evicts pinned entries, even over budget", () => {
    const evicted: string[] = [];
    const c = new ByteBudgetLru<string>(100);
    c.add("big", 150, () => evicted.push("big"), () => true);
    expect(evicted).toEqual([]);
    c.add("x", 10, () => evicted.push("x"));
    expect(evicted).toEqual(["x"]);
    expect(c.total).toBe(150);
  });

  it("remove forgets without calling evict; re-adding replaces the size", () => {
    const evicted: string[] = [];
    const c = new ByteBudgetLru<string>(100);
    c.add("a", 30, () => evicted.push("a"));
    c.add("a", 50, () => evicted.push("a2"));
    expect(c.total).toBe(50);
    expect(c.remove("a")).toBe(true);
    expect(c.remove("a")).toBe(false);
    expect(c.total).toBe(0);
    expect(evicted).toEqual([]);
  });

  it("counts float32 bytes of an AudioBuffer", () => {
    expect(audioBufferBytes({ length: 48000, numberOfChannels: 2 })).toBe(384000);
    expect(audioBufferBytes(undefined)).toBe(0);
  });
});
