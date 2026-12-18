// File d'envoi automatique (phase B) : logique pure, sans API Obsidian.
// Les événements du Vault (modification, renommage, suppression) deviennent
// des opérations persistantes ; les clés d'idempotence permettent de rejouer
// un envoi interrompu sans doublon. Aucun contenu de note n'est gardé ici :
// le texte est relu au moment de l'envoi.

import type { SyncedNote } from "./settings";

export type Synced = Record<string, SyncedNote>;

export type QueuedOp =
  | { kind: "upsert"; path: string; key: string; hash?: string }
  | { kind: "rename"; from: string; path: string; key: string }
  | { kind: "delete"; path: string; key: string };

export type KeyFactory = () => string;

/** Modification ou création d'une note des dossiers choisis. */
export function enqueueChange(queue: QueuedOp[], path: string, newKey: KeyFactory): QueuedOp[] {
  // Une modification déjà en attente suffit : le texte sera relu à l'envoi.
  if (queue.some((op) => op.kind === "upsert" && op.path === path)) return queue;
  return [...queue, { kind: "upsert", path, key: newKey() }];
}

/**
 * Renommage ou déplacement. `inScope` dit si le chemin est dans les dossiers
 * choisis ; `refused` si le nouveau nom est impossible ailleurs (« : », CON…) :
 * la note est alors gardée telle quelle dans Espace Chercheur, jamais supprimée.
 */
export function enqueueRename(
  queue: QueuedOp[],
  synced: Synced,
  from: string,
  to: string,
  inScope: (path: string) => boolean,
  newKey: KeyFactory,
  refused: (path: string) => boolean = () => false,
): QueuedOp[] {
  const toInScope = inScope(to);
  let next: QueuedOp[] = [];
  let chained: Extract<QueuedOp, { kind: "rename" }> | null = null;
  // Modification en attente de l'ancien chemin : envoyée APRÈS le renommage.
  let moved: QueuedOp | null = null;

  for (const op of queue) {
    if (op.kind === "upsert" && op.path === from) {
      moved = { kind: "upsert", path: to, key: newKey() };
      continue;
    }
    if (op.kind === "rename" && op.path === from) {
      // Renommages successifs (a → b → c) : un seul renommage a → c.
      chained = op;
      continue;
    }
    next.push(op);
  }

  const original = chained ? chained.from : from;
  const tracked = chained !== null || synced[from] !== undefined;
  if (tracked) {
    if (toInScope) {
      if (original !== to) next.push({ kind: "rename", from: original, path: to, key: newKey() });
      if (moved) next.push(moved);
    } else if (refused(to)) {
      // Nom refusé : rien n'est envoyé (ni renommage ni suppression).
    } else {
      // Sortie des dossiers choisis : traitée comme une suppression.
      next.push({ kind: "delete", path: original, key: newKey() });
    }
  } else if (toInScope) {
    next.push(moved ?? { kind: "upsert", path: to, key: newKey() });
  }
  return next;
}

/** Suppression locale. Une note jamais envoyée est simplement oubliée. */
export function enqueueDelete(queue: QueuedOp[], synced: Synced, path: string, newKey: KeyFactory): QueuedOp[] {
  let renamedFrom: string | null = null;
  const next = queue.filter((op) => {
    if (op.kind === "upsert" && op.path === path) return false;
    if (op.kind === "rename" && op.path === path) {
      renamedFrom = op.from;
      return false;
    }
    return true;
  });
  const target = renamedFrom ?? (synced[path] ? path : null);
  if (target === null || next.some((op) => op.kind === "delete" && op.path === target)) return next;
  return [...next, { kind: "delete", path: target, key: newKey() }];
}

export function deletionCount(queue: readonly QueuedOp[]): number {
  return queue.filter((op) => op.kind === "delete").length;
}

/** Opération prête à l'envoi : identifiant et version distants résolus. */
export type ResolvedOp =
  | { op: Extract<QueuedOp, { kind: "upsert" }>; baseVersion: number | null }
  | { op: Extract<QueuedOp, { kind: "rename" }>; noteId: string }
  | { op: Extract<QueuedOp, { kind: "delete" }>; noteId: string; baseVersion: number };

/**
 * Résout les opérations dans l'ordre, en simulant les renommages : une
 * modification qui suit un renommage repose sur la même version distante.
 * Les opérations devenues sans objet sont écartées (`dropped`).
 */
export function resolveOps(queue: readonly QueuedOp[], synced: Synced): { resolved: ResolvedOp[]; dropped: QueuedOp[] } {
  const sim: Synced = { ...synced };
  const resolved: ResolvedOp[] = [];
  const dropped: QueuedOp[] = [];
  for (const op of queue) {
    if (op.kind === "upsert") {
      resolved.push({ op, baseVersion: sim[op.path]?.version ?? null });
    } else if (op.kind === "rename") {
      const note = sim[op.from];
      if (!note) {
        dropped.push(op);
        continue;
      }
      resolved.push({ op, noteId: note.noteId });
      sim[op.path] = note;
      delete sim[op.from];
    } else {
      const note = sim[op.path];
      if (!note) {
        dropped.push(op);
        continue;
      }
      resolved.push({ op, noteId: note.noteId, baseVersion: note.version });
      delete sim[op.path];
    }
  }
  return { resolved, dropped };
}

export type ServerResult = {
  status: "created" | "updated" | "unchanged" | "renamed" | "deleted" | "kept" | "conflict" | "rejected";
  note_id?: string;
  version?: number;
  detail?: string;
  reason?: string;
  conflict_id?: string;
};

/** Met à jour l'état local après la réponse du serveur. Renvoie le nouvel état. */
export function applyResult(synced: Synced, op: QueuedOp, result: ServerResult): Synced {
  const next = { ...synced };
  if (op.kind === "upsert") {
    if ((result.status === "created" || result.status === "updated" || result.status === "unchanged") && result.note_id && result.version && op.hash) {
      next[op.path] = { noteId: result.note_id, version: result.version, hash: op.hash };
    }
  } else if (op.kind === "rename") {
    const note = next[op.from];
    if (note && (result.status === "renamed" || result.status === "unchanged")) {
      next[op.path] = { ...note, version: result.version ?? note.version };
    }
    // Renommage refusé : on oublie l'ancien chemin plutôt que de risquer de
    // supprimer la note au prochain passage (conflit signalé à l'utilisateur).
    delete next[op.from];
  } else if (result.status === "deleted" || result.status === "kept" || result.status === "unchanged") {
    delete next[op.path];
  }
  return next;
}

/**
 * Rapprochement au démarrage : notes modifiées hors d'Obsidian (ou pendant
 * qu'il était fermé) et notes disparues. `local` = empreintes actuelles des
 * notes des dossiers choisis.
 */
export function reconcile(queue: QueuedOp[], synced: Synced, local: ReadonlyMap<string, string>, inScope: (path: string) => boolean, newKey: KeyFactory): QueuedOp[] {
  let next = queue;
  for (const [path, hash] of local) {
    if (synced[path]?.hash !== hash) next = enqueueChange(next, path, newKey);
  }
  const renamedFrom = new Set(next.flatMap((op) => (op.kind === "rename" ? [op.from] : [])));
  for (const path of Object.keys(synced)) {
    // Un dossier décoché n'entraîne aucune suppression.
    if (!local.has(path) && inScope(path) && !renamedFrom.has(path)) next = enqueueDelete(next, synced, path, newKey);
  }
  return next;
}
