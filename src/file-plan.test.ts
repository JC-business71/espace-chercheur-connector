import { describe, expect, it } from "vitest";
import { citedPaths, planFiles } from "./file-plan";
import { copyPath, isSyncCopy } from "./incoming";
import { isInFolders, MAX_ATTACHMENT_BYTES } from "./paths";
import { isStorageUrl } from "./server-url";

describe("pièces jointes à envoyer", () => {
  it("seulement les fichiers cités par une note des dossiers cochés", () => {
    const links = { "R/A.md": { "R/a.png": 2, "R/B.md": 1, "Privé/x.pdf": 1 }, "Privé/C.md": { "R/jamais.png": 1 } };
    expect([...citedPaths(links, (note) => note.startsWith("R/"))]).toEqual(["R/a.png", "Privé/x.pdf"]);
  });
  it("les autres sont écartées avec leur motif", () => {
    const files = [
      { path: "R/a.PNG", size: 10 },
      { path: "Privé/x.pdf", size: 10 },
      { path: "R/v.mp4", size: 10 },
      { path: "R/s.svg", size: 10 },
      { path: "R/macro.xlsm", size: 10 },
      { path: "R/gros.pdf", size: MAX_ATTACHMENT_BYTES + 1 },
      { path: "R/vide.pdf", size: 0 },
      { path: "R/lien.pdf", size: 10 },
      { path: "R/.caché/y.pdf", size: 10 },
    ];
    const plan = planFiles(files, (path) => isInFolders(path, ["R"]), (path) => path !== "R/lien.pdf");
    expect(plan.eligible).toEqual(["R/a.PNG"]);
    expect(Object.fromEntries(plan.excluded.map((item) => [item.path, item.reason]))).toEqual({
      "Privé/x.pdf": "dossier", "R/v.mp4": "type", "R/s.svg": "type", "R/macro.xlsm": "type",
      "R/gros.pdf": "taille", "R/vide.pdf": "taille", "R/lien.pdf": "lien", "R/.caché/y.pdf": "chemin",
    });
  });
  it("copie de conflit d'un fichier : extension gardée, jamais envoyée", () => {
    const copy = copyPath("R/plan.v2.pdf", "conflit", new Date(2026, 11, 16), () => false);
    expect(copy).toBe("R/plan.v2 (conflit Espace Chercheur 16-12-2026).pdf");
    expect(isSyncCopy(copy)).toBe(true);
    expect(isSyncCopy("R/plan.v2.pdf")).toBe(false);
  });
  it("adresse de stockage : HTTPS, ou machine locale", () => {
    expect(isStorageUrl("https://exemple.test/x")).toBe(true);
    expect(isStorageUrl("http://127.0.0.1:54321/x")).toBe(true);
    expect(isStorageUrl("http://exemple.test/x")).toBe(false);
    expect(isStorageUrl(undefined)).toBe(false);
  });
});
