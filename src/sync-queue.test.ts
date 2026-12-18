import { describe, expect, it } from "vitest";
import { applyResult, deletionCount, enqueueChange, enqueueDelete, enqueueRename, reconcile, resolveOps, type QueuedOp, type Synced } from "./sync-queue";

const keys = () => {
  let n = 0;
  return () => `k${(n += 1)}`;
};
const inScope = (path: string) => path.startsWith("R/");
const synced: Synced = { "R/a.md": { noteId: "id-a", version: 3, hash: "ha" } };

describe("file d'envoi", () => {
  it("regroupe les modifications successives d'une même note", () => {
    const k = keys();
    const q = enqueueChange(enqueueChange([], "R/a.md", k), "R/a.md", k);
    expect(q).toEqual([{ kind: "upsert", path: "R/a.md", key: "k1" }]);
  });

  it("renomme une note déjà envoyée, puis envoie sa modification sous le nouveau nom", () => {
    const k = keys();
    let q = enqueueChange([], "R/a.md", k);
    q = enqueueRename(q, synced, "R/a.md", "R/b.md", inScope, k);
    expect(q.map((op) => op.kind)).toEqual(["rename", "upsert"]);
    const { resolved } = resolveOps(q, synced);
    expect(resolved[0]).toMatchObject({ noteId: "id-a" });
    expect(resolved[1]).toMatchObject({ baseVersion: 3, op: { path: "R/b.md" } });
  });

  it("enchaîne a → b → c en un seul renommage", () => {
    const k = keys();
    let q = enqueueRename([], synced, "R/a.md", "R/b.md", inScope, k);
    q = enqueueRename(q, synced, "R/b.md", "R/c.md", inScope, k);
    expect(q).toEqual([{ kind: "rename", from: "R/a.md", path: "R/c.md", key: "k2" }]);
    // Retour au nom d'origine : plus rien à envoyer.
    expect(enqueueRename(q, synced, "R/c.md", "R/a.md", inScope, k)).toEqual([]);
  });

  it("renommée sous un nom refusé (« : », CON…) : ni renommage ni suppression", () => {
    const k = keys();
    const refused = (path: string) => path.includes(":");
    const inScopeSafe = (path: string) => inScope(path) && !refused(path);
    expect(enqueueRename([], synced, "R/a.md", "R/Q: a.md", inScopeSafe, k, refused)).toEqual([]);
    // Renommage en attente puis nom refusé : l'attente est abandonnée.
    let q = enqueueRename([], synced, "R/a.md", "R/b.md", inScopeSafe, k, refused);
    q = enqueueRename(q, synced, "R/b.md", "R/Q: b.md", inScopeSafe, k, refused);
    expect(q).toEqual([]);
  });

  it("sortie des dossiers choisis = suppression ; note inconnue entrée = création", () => {
    const k = keys();
    expect(enqueueRename([], synced, "R/a.md", "Perso/a.md", inScope, k)).toEqual([{ kind: "delete", path: "R/a.md", key: "k1" }]);
    expect(enqueueRename([], synced, "Perso/x.md", "R/x.md", inScope, k)).toEqual([{ kind: "upsert", path: "R/x.md", key: "k2" }]);
    expect(enqueueRename([], synced, "Perso/x.md", "Perso/y.md", inScope, k)).toEqual([]);
  });

  it("suppression : note jamais envoyée oubliée ; note renommée supprimée sous son nom d'origine", () => {
    const k = keys();
    expect(enqueueDelete(enqueueChange([], "R/new.md", k), synced, "R/new.md", k)).toEqual([]);
    const renamed = enqueueRename([], synced, "R/a.md", "R/b.md", inScope, k);
    expect(enqueueDelete(renamed, synced, "R/b.md", k)).toEqual([{ kind: "delete", path: "R/a.md", key: "k3" }]);
    const twice = enqueueDelete(enqueueDelete([], synced, "R/a.md", k), synced, "R/a.md", k);
    expect(deletionCount(twice)).toBe(1);
  });

  it("résolution : la suppression porte la version connue ; opération sans objet écartée", () => {
    const q: QueuedOp[] = [
      { kind: "delete", path: "R/a.md", key: "k1" },
      { kind: "rename", from: "R/zz.md", path: "R/y.md", key: "k2" },
    ];
    const { resolved, dropped } = resolveOps(q, synced);
    expect(resolved).toEqual([{ op: q[0], noteId: "id-a", baseVersion: 3 }]);
    expect(dropped).toEqual([q[1]]);
  });

  it("met à jour l'état local selon la réponse du serveur", () => {
    const up = { kind: "upsert", path: "R/n.md", key: "k", hash: "hn" } as const;
    expect(applyResult({}, up, { status: "created", note_id: "id-n", version: 1 })).toEqual({ "R/n.md": { noteId: "id-n", version: 1, hash: "hn" } });
    expect(applyResult({}, up, { status: "conflict" })).toEqual({});
    const rename = { kind: "rename", from: "R/a.md", path: "R/b.md", key: "k" } as const;
    expect(applyResult(synced, rename, { status: "renamed", version: 3 })).toEqual({ "R/b.md": synced["R/a.md"] });
    expect(applyResult(synced, rename, { status: "conflict", detail: "path_taken" })).toEqual({});
    const del = { kind: "delete", path: "R/a.md", key: "k" } as const;
    expect(applyResult(synced, del, { status: "kept" })).toEqual({});
    expect(applyResult(synced, del, { status: "conflict" })).toEqual(synced);
  });

  it("rapprochement : modifiée hors Obsidian, disparue, dossier décoché ignoré", () => {
    const k = keys();
    const state: Synced = { ...synced, "R/b.md": { noteId: "id-b", version: 1, hash: "hb" }, "Old/c.md": { noteId: "id-c", version: 1, hash: "hc" } };
    const local = new Map([["R/a.md", "ha-modifiée"]]);
    expect(reconcile([], state, local, inScope, k)).toEqual([
      { kind: "upsert", path: "R/a.md", key: "k1" },
      { kind: "delete", path: "R/b.md", key: "k2" },
    ]);
  });
});
