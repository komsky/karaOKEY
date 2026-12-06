import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import path from "node:path";

/**
 * Preload the Latin subsets of the webfonts the library paints with, so the first frame does not
 * wait for CSS -> font discovery (other subsets still load on demand via unicode-range).
 */
function preloadFonts(): Plugin {
  // Space Grotesk (titles) also in latin-ext: Polish song titles are common in the library
  const WANT = /^assets\/(inter-latin-(400|500|600|800)|space-grotesk-latin(-ext)?-(500|700))-normal-[\w-]+\.woff2$/;
  return {
    name: "karaokey:preload-fonts",
    apply: "build",
    transformIndexHtml: {
      order: "post",
      handler(_html, ctx) {
        const files = Object.keys(ctx.bundle ?? {}).filter((f) => WANT.test(f)).sort();
        return files.map((f) => ({ tag: "link", attrs: { rel: "preload", as: "font", type: "font/woff2", href: `/${f}`, crossorigin: "" }, injectTo: "head" as const }));
      },
    },
  };
}

export default defineConfig({
  plugins: [react(), preloadFonts()],
  resolve: { alias: { "@": path.resolve(__dirname, "src") } },
  clearScreen: false,
  server: { port: 1420, strictPort: true, host: "127.0.0.1" },
  envPrefix: ["VITE_", "TAURI_"],
  build: {
    target: "es2022",
    sourcemap: true,
    rolldownOptions: {
      output: {
        // React rarely changes between app versions: keep it in its own long-lived chunk
        codeSplitting: { groups: [{ name: "vendor-react", test: /[\\/]node_modules[\\/](\.pnpm[\\/][^\\/]+[\\/]node_modules[\\/])?(react|react-dom|scheduler)[\\/]/ }] },
      },
    },
  },
  test: { environment: "node", include: ["src/**/*.test.ts", "src/**/*.test.tsx"] },
} as any);
