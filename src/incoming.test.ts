import { describe, expect, it } from "vitest";
import { copyPath, isSyncCopy, planIncoming, type IncomingInput, type RemoteNote } from "./incoming";

const remote = (over: Partial<RemoteNote> = {}): RemoteNote => ({
  id: "n1", relative_path: "R/a.md", content: "B", content_hash: "hB", version: 3, change_seq: 9, deleted: false, open_conflict: false, ...over,
});
const input = (over: Partial<IncomingInput> = {}): IncomingInput => ({
  remote: remote(), known: { path: "R/a.md", version: 2, hash: "hA" }, localHash: "hA", pending: false, conflictHash: null, copied: false, inScope: true, ...over,
});

describe("réception d'une note modifiée dans Espace Chercheur", () => {
  it("fichier inchangé localement : écrit", () => {
    expect(planIncoming(input())).toEqual({ kind: "write", path: "R/a.md", backupLocal: false });
  });
  it("écho de notre propre envoi : rien", () => {
    expect(planIncoming(input({ known: { path: "R/a.md", version: 3, hash: "hB" }, localHash: "hB" }))).toEqual({ kind: "skip" });
  });
  it("même contenu des deux côtés : état mis à jour seulement", () => {
    expect(planIncoming(input({ localHash: "hB" }))).toEqual({ kind: "adopt", path: "R/a.md" });
  });
  it("modifiée des deux côtés, ou modification locale en attente : jamais écrasée", () => {
    expect(planIncoming(input({ localHash: "hC" }))).toEqual({ kind: "conflict", path: "R/a.md" });
    expect(planIncoming(input({ pending: true }))).toEqual({ kind: "conflict", path: "R/a.md" });
    expect(planIncoming(input({ known: null, localHash: "hC" }))).toEqual({ kind: "conflict", path: "R/a.md" });
  });
  it("conflit ouvert : copie de la version d'Espace Chercheur une seule fois, puis on attend ; hors des dossiers : rien", () => {
    expect(planIncoming(input({ remote: remote({ open_conflict: true }) }))).toEqual({ kind: "copy", path: "R/a.md" });
    expect(planIncoming(input({ remote: remote({ open_conflict: true }), copied: true }))).toEqual({ kind: "skip" });
    expect(planIncoming(input({ inScope: false }))).toEqual({ kind: "skip" });
  });
  it("note restaurée (fichier absent, inconnue) : créée ; supprimée localement : rien", () => {
    expect(planIncoming(input({ known: null, localHash: null }))).toEqual({ kind: "create", path: "R/a.md" });
    expect(planIncoming(input({ localHash: null }))).toEqual({ kind: "skip" });
  });
  it("conflit résolu : la version retenue remplace le fichier, l'ancien texte est sauvegardé", () => {
    expect(planIncoming(input({ conflictHash: "hC", localHash: "hC" }))).toEqual({ kind: "write", path: "R/a.md", backupLocal: true });
    expect(planIncoming(input({ conflictHash: "hC", localHash: "hB" }))).toEqual({ kind: "adopt", path: "R/a.md" });
    expect(planIncoming(input({ conflictHash: "hC", localHash: "hD" }))).toEqual({ kind: "skip" });
  });
});

describe("suppression reçue", () => {
  const deleted = remote({ deleted: true, content: null });
  it("fichier inchangé : corbeille du Vault", () => {
    expect(planIncoming(input({ remote: deleted }))).toEqual({ kind: "trash", path: "R/a.md" });
  });
  it("fichier modifié localement : gardé (note plus suivie)", () => {
    expect(planIncoming(input({ remote: deleted, localHash: "hC" }))).toEqual({ kind: "forget", path: "R/a.md" });
    expect(planIncoming(input({ remote: deleted, pending: true }))).toEqual({ kind: "forget", path: "R/a.md" });
  });
  it("note jamais reçue : rien", () => {
    expect(planIncoming(input({ remote: deleted, known: null }))).toEqual({ kind: "skip" });
  });
});

describe("copies", () => {
  const date = new Date(2026, 11, 12);
  it("nomme la copie à côté de la note, sans écraser une copie existante", () => {
    expect(copyPath("R/Plan.md", "conflit", date, () => false)).toBe("R/Plan (conflit Espace Chercheur 12-12-2026).md");
    const taken = new Set(["R/Plan (version Obsidian 12-12-2026).md"]);
    expect(copyPath("R/Plan.md", "version", date, (p) => taken.has(p))).toBe("R/Plan (version Obsidian 12-12-2026) 2.md");
  });
  it("les copies ne sont jamais synchronisées", () => {
    expect(isSyncCopy("R/Plan (conflit Espace Chercheur 12-12-2026).md")).toBe(true);
    expect(isSyncCopy("R/Plan (version Obsidian 12-12-2026) 2.md")).toBe(true);
    expect(isSyncCopy("R/Plan (conflit).md")).toBe(false);
  });
});
