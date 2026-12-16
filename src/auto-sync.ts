import { TFile, type App } from "obsidian";
import { batches } from "./batch";
import { collectNotes, nodeFs, readUtf8, staysInVault } from "./collect";
import { isSyncCopy } from "./incoming";
import { isInFolder, isInFolders, isSafeNotePath, MAX_NOTE_BYTES } from "./paths";
import { randomToken, sha256Hex } from "./pkce";
import type { ConnectorData } from "./settings";
import { applyResult, deletionCount, reconcile, resolveOps, type QueuedOp, type ResolvedOp, type ServerResult } from "./sync-queue";
import { ensureVault, type Context } from "./transfer";

// Phase B (jalon J3a) : envoi automatique des modifications, renommages et
// suppressions des dossiers choisis. Le serveur applique la politique de
// suppression du dossier ; aucun conflit n'est résolu en silence.

/** Au-delà, les suppressions attendent une confirmation explicite. */
export const MASS_DELETE_THRESHOLD = 20;

export const newKey = () => randomToken(24);

/** Note concernée par l'envoi : Markdown, dossiers choisis, hors export et configuration. */
export function noteInScope(app: App, data: ConnectorData, path: string): boolean {
  return (
    path.endsWith(".md") &&
    isSafeNotePath(path) &&
    !isSyncCopy(path) &&
    isInFolders(path, data.folders) &&
    !isInFolder(path, data.exportFolder) &&
    !isInFolder(path, app.vault.configDir)
  );
}

/** Rapproche l'état local du Vault (modifs faites Obsidian fermé, notes disparues). */
export async function reconcileVault(ctx: Context): Promise<void> {
  const collected = await collectNotes(ctx.app, ctx.data.folders, ctx.data.exportFolder);
  const local = new Map(collected.notes.map((note) => [note.path, note.hash]));
  // Une note exclue localement (trop grosse, encodage) n'est pas « disparue ».
  for (const rejected of collected.rejected) {
    const known = ctx.data.synced[rejected.path];
    if (known) local.set(rejected.path, known.hash);
  }
  ctx.data.queue = reconcile(ctx.data.queue, ctx.data.synced, local, (path) => noteInScope(ctx.app, ctx.data, path), newKey);
  await ctx.save();
}

/** `succeeded` : notes envoyées, renommées ou déjà à jour côté serveur. */
export type SendReport = { succeeded: string[]; deleted: number; kept: number; conflicts: string[]; rejected: string[] };

type Item = { resolved: ResolvedOp; payload: Record<string, unknown>; size: number };

const CONFLICT_DETAIL: Record<string, string> = { path_taken: "nom déjà pris", missing: "absente d'Espace Chercheur" };

/**
 * Envoie la file. Renvoie "mass_delete" sans rien envoyer si trop de
 * suppressions attendent et que l'utilisateur ne les a pas confirmées.
 */
export async function sendQueue(ctx: Context, allowMassDelete: boolean): Promise<SendReport | "mass_delete"> {
  const report: SendReport = { succeeded: [], deleted: 0, kept: 0, conflicts: [], rejected: [] };
  // Notes et pièces jointes comptées ensemble.
  const deletions = deletionCount(ctx.data.queue) + (ctx.data.attachments ? deletionCount(ctx.data.fileQueue) : 0);
  if (!allowMassDelete && ctx.data.deletePolicy !== "keep_remote" && deletions > MASS_DELETE_THRESHOLD) return "mass_delete";
  if (ctx.data.queue.length === 0) return report;

  const vaultId = await ensureVault(ctx);
  const { resolved, dropped } = resolveOps(ctx.data.queue, ctx.data.synced);
  const done = new Set<QueuedOp>(dropped);
  const fs = nodeFs();
  const items: Item[] = [];

  for (const entry of resolved) {
    const { op } = entry;
    if (entry.op.kind === "upsert") {
      const file = ctx.app.vault.getAbstractFileByPath(op.path);
      if (!(file instanceof TFile) || !noteInScope(ctx.app, ctx.data, op.path) || !staysInVault(ctx.app, op.path, fs)) {
        done.add(op);
        continue;
      }
      const content = file.stat.size > MAX_NOTE_BYTES ? null : await readUtf8(ctx.app, file);
      if (content === null || content.includes("\u0000")) {
        report.rejected.push(op.path);
        done.add(op);
        continue;
      }
      const hash = await sha256Hex(content);
      if ("baseVersion" in entry && entry.baseVersion !== null && ctx.data.synced[op.path]?.hash === hash) {
        done.add(op); // Déjà à jour (pas de boucle d'envoi).
        continue;
      }
      // Déjà en conflit avec ce même contenu : le serveur l'a ; le renvoyer
      // rouvrirait un conflit juste après sa résolution dans Espace Chercheur.
      const noteId = ctx.data.synced[op.path]?.noteId;
      if (noteId && ctx.data.conflictHashes[noteId] === hash) {
        done.add(op);
        continue;
      }
      // Contenu changé depuis une tentative précédente : nouvelle clé.
      if (entry.op.hash !== undefined && entry.op.hash !== hash) entry.op.key = newKey();
      entry.op.hash = hash;
      items.push({
        resolved: entry,
        size: content.length * 3,
        payload: {
          type: "upsert",
          idempotency_key: entry.op.key,
          relative_path: op.path,
          content,
          base_version: "baseVersion" in entry ? entry.baseVersion : null,
          local_modified_at: new Date(file.stat.mtime).toISOString(),
        },
      });
    } else if (entry.op.kind === "rename" && "noteId" in entry) {
      items.push({ resolved: entry, size: 300, payload: { type: "rename", idempotency_key: op.key, note_id: entry.noteId, relative_path: op.path } });
    } else if (entry.op.kind === "delete" && "noteId" in entry && "baseVersion" in entry && entry.baseVersion !== null) {
      items.push({ resolved: entry, size: 300, payload: { type: "delete", idempotency_key: op.key, note_id: entry.noteId, base_version: entry.baseVersion } });
    }
  }
  // Clés et empreintes enregistrées AVANT l'envoi : une reprise rejoue les mêmes.
  ctx.data.queue = ctx.data.queue.filter((op) => !done.has(op));
  await ctx.save();

  for (const batch of batches(items, (item) => item.size)) {
    const { json } = await ctx.api.call("POST", "/sync/push", { vault_id: vaultId, operations: batch.map((item) => item.payload) });
    const results = (json.results ?? []) as ServerResult[];
    batch.forEach((item, index) => {
      const result = results[index];
      if (!result) return;
      const { op } = item.resolved;
      ctx.data.synced = applyResult(ctx.data.synced, op, result);
      if (result.status === "deleted") report.deleted += 1;
      else if (result.status === "kept") report.kept += 1;
      else if (result.status === "conflict") {
        report.conflicts.push(result.detail ? `${op.path} (${CONFLICT_DETAIL[result.detail] ?? result.detail})` : op.path);
        // Conflit de contenu enregistré par le serveur : empreinte locale gardée
        // pour reconnaître, après la résolution, le fichier à remplacer.
        if (op.kind === "upsert" && result.conflict_id && result.note_id && op.hash) ctx.data.conflictHashes[result.note_id] = op.hash;
        // Supprimée ici, modifiée ailleurs : elle reste dans Espace Chercheur et
        // reviendra à la réception.
        if (op.kind === "delete") delete ctx.data.synced[op.path];
      }
      else if (result.status === "rejected") report.rejected.push(op.path);
      else report.succeeded.push(op.path);
      done.add(op);
    });
    ctx.data.queue = ctx.data.queue.filter((op) => !done.has(op));
    await ctx.save();
  }
  return report;
}

/** Annule les suppressions en attente : notes et fichiers restent dans Espace Chercheur, sans lien. */
export function dropDeletions(data: ConnectorData): number {
  const deletions = data.queue.filter((op) => op.kind === "delete");
  for (const op of deletions) delete data.synced[op.path];
  data.queue = data.queue.filter((op) => op.kind !== "delete");
  const files = data.fileQueue.filter((op) => op.kind === "delete");
  for (const op of files) delete data.fileSynced[op.path];
  data.fileQueue = data.fileQueue.filter((op) => op.kind !== "delete");
  return deletions.length + files.length;
}
