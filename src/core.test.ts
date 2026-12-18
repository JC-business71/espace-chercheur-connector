import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { batches, MAX_OPERATIONS_PER_BATCH } from "./batch";
import { decideExport, exportPath } from "./export-plan";
import { isInFolder, isInFolders, isSafeFolderPath, isSafeNotePath } from "./paths";
import { codeChallenge, randomToken, sameSecret, sha256Hex } from "./pkce";
import { normalizeServerUrl } from "./server-url";

describe("chemins", () => {
  it.each(["Recherche/Revue.md", "Thèse/Été 2026/Plan.md"])("note acceptée : %s", (p) => expect(isSafeNotePath(p)).toBe(true));
  it.each(["../x.md", "/x.md", ".obsidian/x.md", "a/.trash/x.md", "a\\x.md", "a//x.md", "x.canvas", "a\nb.md"])(
    "note refusée : %s",
    (p) => expect(isSafeNotePath(p)).toBe(false),
  );
  it.each(["Q: plan.md", "a/b?.md", 'dit "oui".md', "a|b.md", "Dossier./n.md", "Dossier /n.md", "CON.md", "a/nul/b.md", "Lpt9.txt.md"])(
    "nom impossible sous Windows ou Android, refusé : %s",
    (p) => expect(isSafeNotePath(p)).toBe(false),
  );
  it.each(["Console.md", "aux-notes.md", "Notes v1.2/a.md"])("nom portable accepté : %s", (p) => expect(isSafeNotePath(p)).toBe(true));
  it.each(["", "Recherche", "A/B"])("dossier accepté : « %s »", (p) => expect(isSafeFolderPath(p)).toBe(true));
  it.each(["/A", "A/", ".git", "A/../B"])("dossier refusé : %s", (p) => expect(isSafeFolderPath(p)).toBe(false));
  it("dossiers choisis sans préfixe trompeur ; dossier d'export exclu", () => {
    expect(isInFolders("Recherche/a.md", ["Recherche"])).toBe(true);
    expect(isInFolders("Recherches/a.md", ["Recherche"])).toBe(false);
    expect(isInFolder("Espace Chercheur/a.md", "Espace Chercheur")).toBe(true);
    expect(isInFolder("Espace Chercheur 2/a.md", "Espace Chercheur")).toBe(false);
  });
});

describe("PKCE et empreintes", () => {
  it("défi S256 conforme à la RFC 7636 (exemple de l'annexe B)", async () => {
    expect(await codeChallenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk")).toBe("E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
  });
  it("jetons aléatoires en base64url", () => {
    const token = randomToken(32);
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(randomToken(32)).not.toBe(token);
  });
  it("même empreinte que le serveur (SHA-256 de l'UTF-8), y compris BOM, CRLF et accents", async () => {
    const note = "﻿---\r\ntags: [thèse]\r\n---\r\n# Été\r\nVoir [[Méthode]].\r\n";
    expect(await sha256Hex(note)).toBe(createHash("sha256").update(note, "utf8").digest("hex"));
  });
  it("le contenu traverse JSON octet pour octet", () => {
    const note = "---\ntitle: \"Revue\"\ntags:\n  - a/b\n---\n%% commentaire %%\n![[img.png|300]] #tag `code` \\ \u0000x";
    expect(JSON.parse(JSON.stringify({ content: note })).content).toBe(note);
  });
  it("comparaison d'état", () => {
    expect(sameSecret("abc", "abc")).toBe(true);
    expect(sameSecret("abc", "abd")).toBe(false);
    expect(sameSecret("abc", "ab")).toBe(false);
  });
});

describe("lots d'import", () => {
  it("bornés en nombre", () => {
    const result = batches(Array.from({ length: 60 }, (_, i) => i), () => 10);
    expect(result.map((b) => b.length)).toEqual([MAX_OPERATIONS_PER_BATCH, MAX_OPERATIONS_PER_BATCH, 10]);
  });
  it("bornés en taille, une grosse note seule dans son lot", () => {
    const result = batches([1_000_000, 1_000_000, 1_000_000, 10], (n) => n);
    expect(result).toEqual([[1_000_000, 1_000_000], [1_000_000, 10]]);
  });
});

describe("adresse du serveur", () => {
  it.each([
    ["https://espace-chercheur.vercel.app/", "https://espace-chercheur.vercel.app"],
    ["http://localhost:3000", "http://localhost:3000"],
  ])("acceptée : %s", (input, origin) => expect(normalizeServerUrl(input)).toBe(origin));
  it.each(["http://exemple.org", "ftp://x", "https://a:b@x.org", "https://x.org/?q=1", "pas une adresse"])("refusée : %s", (input) =>
    expect(normalizeServerUrl(input)).toBeNull(),
  );
});

describe("export manuel", () => {
  it("place la copie dans le dossier d'export", () => {
    expect(exportPath("Espace Chercheur", "Recherche/Revue.md")).toBe("Espace Chercheur/Recherche/Revue.md");
  });
  it("n'écrase jamais une copie modifiée localement", () => {
    expect(decideExport(null, null, "r")).toBe("create");
    expect(decideExport("r", "x", "r")).toBe("unchanged");
    expect(decideExport("a", "a", "r")).toBe("update");
    expect(decideExport("b", "a", "r")).toBe("conflict");
    expect(decideExport("b", null, "r")).toBe("conflict");
  });
});

describe("accords", () => {
  it("0 et 1 au singulier, pluriel à partir de 2", async () => {
    const { plural } = await import("./plural");
    expect(plural(0, "note")).toBe("0 note");
    expect(plural(1, "copie modifiée", "copies modifiées")).toBe("1 copie modifiée");
    expect(plural(3, "mise à jour", "mises à jour")).toBe("3 mises à jour");
  });
});
