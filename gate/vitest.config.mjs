import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// Porte F : vrai code du plugin, Obsidian simulé, serveur Espace Chercheur et
// Supabase LOCAUX. ESPACE_CHERCHEUR : dossier du site (par défaut ../SearchSpace).
const site = process.env.ESPACE_CHERCHEUR ?? fileURLToPath(new URL("../../SearchSpace", import.meta.url));
const env = Object.fromEntries(
  readFileSync(`${site}/.env.local`, "utf8").split(/\r?\n/).filter((l) => /^[A-Z_]+=/.test(l)).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]),
);
if (!/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(env.NEXT_PUBLIC_SUPABASE_URL ?? "")) throw new Error("Supabase local uniquement.");

export default defineConfig({
  root: fileURLToPath(new URL("..", import.meta.url)),
  server: { fs: { strict: false } },
  resolve: { alias: { obsidian: fileURLToPath(new URL("./obsidian.ts", import.meta.url)), "@supabase/supabase-js": `${site}/node_modules/@supabase/supabase-js/dist/index.mjs` } },
  test: { include: ["gate/**/*.gate.ts"], environment: "node", env, testTimeout: 900_000, hookTimeout: 120_000, fileParallelism: false },
});
