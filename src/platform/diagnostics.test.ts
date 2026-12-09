import { describe, expect, it } from "vitest";
import {
  buildClientReport,
  explainModelError,
  fmtBytes,
  fmtEta,
  fmtSpeed,
  redactText,
  redactValue,
  reduceDownload,
  summarizeModels,
  type ModelInfo,
} from "./diagnostics";

const JWT = "eyJhbGciOiAiUlMyNTYifQ.eyJzdWIiOiAiZmFrZS11c2VyIn0.c2lnbmF0dXJlLWZha2U";

describe("formatting", () => {
  it("bytes, speed, eta", () => {
    expect(fmtBytes(913e6)).toBe("913 MB");
    expect(fmtBytes(1.26e9)).toBe("1.26 GB");
    expect(fmtBytes(400_000)).toBe("0.4 MB");
    expect(fmtSpeed(4.2e6)).toBe("4.2 MB/s");
    expect(fmtSpeed(0)).toBe("");
    expect(fmtEta(45)).toBe("45 s left");
    expect(fmtEta(600)).toBe("10 min left");
    expect(fmtEta(null)).toBe("");
  });
});

describe("models", () => {
  const models: ModelInfo[] = [
    { name: "swift-f0", task: "pitch", sizeMb: 0.4, available: true, installed: true },
    { name: "mel-band-roformer-vocals", task: "separation", sizeMb: 913, sizeBytes: 913e6, available: true, installed: false, partialBytes: 13e6 },
    { name: "rmvpe", task: "pitch", sizeMb: 181, available: false, installed: false },
  ];

  it("summarizes what Download all will fetch (minus resumable parts, skipping unavailable)", () => {
    const s = summarizeModels(models);
    expect(s.missing.map((m) => m.name)).toEqual(["mel-band-roformer-vocals"]);
    expect(s.missingBytes).toBe(900e6);
    expect(s.installed).toBe(1);
    expect(s.total).toBe(2);
  });

  it("leaves optional models out of Download all until they are installed", () => {
    const withOpt: ModelInfo[] = [
      ...models,
      { name: "qwen3-asr-0.6b", task: "asr", sizeMb: 1577, available: true, installed: false, optional: true },
      { name: "mdx-net-voc-ft", task: "separation", sizeMb: 67, available: true, installed: true, optional: true },
    ];
    const s = summarizeModels(withOpt);
    expect(s.missing.map((m) => m.name)).toEqual(["mel-band-roformer-vocals"]);
    expect(s.installed).toBe(2);
    expect(s.total).toBe(3);
  });

  it("folds progress events per model", () => {
    let st = reduceDownload({}, { jobId: "m", stage: "download", progress: 0.1, model: "rmvpe", modelBytes: 5e6, modelTotal: 181e6, speed: 2e6, eta: 88 });
    st = reduceDownload(st, { jobId: "m", stage: "download", progress: 0.2, model: "rmvpe", modelBytes: 9e6 });
    expect(st.rmvpe).toMatchObject({ bytes: 9e6, total: 181e6, speed: 2e6, eta: 88 });
    expect(reduceDownload(st, { jobId: "m", stage: "done", progress: 1 })).toBe(st);
  });

  it("explains network errors with the host that failed", () => {
    const msg = explainModelError({ error: "x", errorCode: "network", errorUrl: "https://huggingface.co/a/resolve/main/b" });
    expect(msg).toContain("huggingface.co");
    expect(msg).toContain("firewall");
    expect(explainModelError({})).toBeUndefined();
  });
});

describe("redaction", () => {
  it("removes tokens, cookies and signatures but keeps ordinary text", () => {
    const s = redactText(`Bearer ${JWT} __session=abc123; https://x/y.mp3?X-Amz-Signature=deadbeef&a=1 opaque-suno-value`, ["opaque-suno-value"]);
    for (const bad of [JWT, "abc123", "deadbeef", "opaque-suno-value"]) expect(s).not.toContain(bad);
    expect(s).toContain("a=1");
    expect(redactText("Zażółć gęślą jaźń")).toBe("Zażółć gęślą jaźń");
  });

  it("blanks secret-named keys deeply", () => {
    const v = redactValue({ sunoToken: "tok-123456789", nested: { cookie: "c=1", keep: "ok" }, list: [{ apiKey: "k" }], emptyToken: "" });
    expect(JSON.stringify(v)).not.toContain("tok-123456789");
    expect(v.nested.keep).toBe("ok");
    expect(v.emptyToken).toBe("");
    expect((v.list[0] as { apiKey: string }).apiKey).toBe("[redacted]");
  });

  it("browser report never contains the stored token", () => {
    const text = buildClientReport({ userAgent: "UA", mics: ["USB mic"], importErrors: [{ label: "x", message: `401 for ${JWT}` }] }, {
      sunoToken: "__client=very-secret-client-cookie",
      playerName: "Ania",
    });
    expect(text).not.toContain("very-secret-client-cookie");
    expect(text).not.toContain(JWT);
    expect(text).toContain("Ania");
    expect(text).toContain("USB mic");
  });
});
