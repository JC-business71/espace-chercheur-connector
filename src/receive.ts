import { TFile } from "obsidian";
import { newKey, noteInScope } from "./auto-sync";
import { readUtf8 } from "./collect";
import { copyPath, planIncoming, type Known, type RemoteNote } from "./incoming";
import { sha256Hex } from "./pkce";
import { followRename } from "./remote-rename";
import { enqueueChange } from "./sync-queue";
import { ensureFolder, ensureVault, type Context } from "./transfer";

// Réception (phase C, jalon J3b) : applique au Vault les modifications faites
// dans Espace Chercheur, page par page, puis envoie l'accusé de réception.
// Un fichier modifié localement n'est jamais écrasé (copie de conflit à
// côté) ; les suppressions vont dans la corbeille du Vault, jamais au-delà.

export type ReceiveReport = { written: string[]; created: string[]; trashed: string[]; conflicts: string[]; kept: string[]; failed: string[] };

const PAGE = 50;
const stripBom = (text: string) => text.replace(/^﻿/, "");

function knownFor(ctx: Context, noteId: string): Known | null {
  for (const [path, entry] of Object.entries(ctx.data.synced)) {
    if (entry.noteId === noteId) return { path, version: entry.version, hash: entry.hash };
  }
  return null;
}

async function applyIncoming(ctx: Context, remote: RemoteNote, report: ReceiveReport) {
  const before = knownFor(ctx, remote.id);
  if (before && (await followRename(ctx, before.path, remote, ctx.data.synced, ctx.data.queue, (p) => noteInScope(ctx.app, ctx.data, p)))) report.written.push(remote.relative_path);
  const known = knownFor(ctx, remote.id);
  const path = known?.path ?? remote.relative_path;
  const existing = ctx.app.vault.getAbstractFileByPath(path);
  const file = existing instanceof TFile ? existing : null;
  const localContent = file ? await readUtf8(ctx.app, file) : null;
  // Fichier présent mais illisible en UTF-8 : jamais remplacé.
  const localHash = file ? (localContent === null ? "illisible" : await sha256Hex(localContent)) : null;
  const pending = ctx.data.queue.some((op) => op.path === path || (op.kind === "rename" && op.from === path));
  const action = planIncoming({
    remote,
    known,
    localHash,
    pending,
    conflictHash: ctx.data.conflictHashes[remote.id] ?? null,
    copied: ctx.data.conflictCopied[remote.id] === true,
    inScope: noteInScope(ctx.app, ctx.data, remote.relative_path),
  });
  const remember = () => {
    ctx.data.synced[action.kind === "skip" ? path : action.path] = { noteId: remote.id, version: remote.version, hash: remote.content_hash };
  };

  switch (action.kind) {
    case "skip":
      return;
    case "adopt":
      remember();
      settle(ctx, remote.id, action.path);
      return;
    case "forget":
      delete ctx.data.synced[action.path];
      if (file) report.kept.push(action.path);
      return;
    case "trash":
      delete ctx.data.synced[action.path];
      if (file) {
        await ctx.app.vault.trash(file, false);
        report.trashed.push(action.path);
      }
      return;
    case "create": {
      if (remote.content === null) return;
      const slash = action.path.lastIndexOf("/");
      if (slash > 0) await ensureFolder(ctx.app, action.path.slice(0, slash));
      // Enregistrée avant la création (l'événement « create » ne doit pas la
      // renvoyer), oubliée si la création échoue : sinon le plugin la croirait
      // supprimée ici et pourrait la mettre à la corbeille d'Espace Chercheur.
      remember();
      try {
        await ctx.app.vault.create(action.path, remote.content);
      } catch {
        delete ctx.data.synced[action.path];
        report.failed.push(action.path);
        return;
      }
      settle(ctx, remote.id, action.path);
      report.created.push(action.path);
      return;
    }
    case "write": {
      if (remote.content === null || !file || localContent === null) return;
      const exists = (candidate: string) => ctx.app.vault.getAbstractFileByPath(candidate) !== null;
      // Résolution d'un conflit : l'ancien texte d'Obsidian est gardé à côté.
      if (action.backupLocal) await ctx.app.vault.create(copyPath(action.path, "version", new Date(), exists), localContent);
      const previous = known;
      remember();
      try {
        await ctx.app.vault.process(file, (current) => {
          // Modifié pendant la réception : on n'écrase pas.
          if (stripBom(current) !== stripBom(localContent)) throw new Error("modifié");
          return remote.content as string;
        });
      } catch {
        if (previous) ctx.data.synced[action.path] = { noteId: remote.id, version: previous.version, hash: previous.hash };
        else delete ctx.data.synced[action.path];
        return;
      }
      settle(ctx, remote.id, action.path);
      if (!report.written.includes(action.path)) report.written.push(action.path);
      return;
    }
    case "conflict": {
      if (remote.content === null || localHash === null) return;
      const exists = (candidate: string) => ctx.app.vault.getAbstractFileByPath(candidate) !== null;
      await ctx.app.vault.create(copyPath(action.path, "conflit", new Date(), exists), remote.content);
      ctx.data.conflictCopied[remote.id] = true;
      // Le serveur doit connaître la version d'Obsidian pour ouvrir le conflit ;
      // sa réponse enregistre l'empreinte du conflit (envoi suivant).
      ctx.data.queue = enqueueChange(ctx.data.queue, action.path, newKey);
      report.conflicts.push(action.path);
      return;
    }
    case "copy": {
      if (remote.content === null) return;
      const exists = (candidate: string) => ctx.app.vault.getAbstractFileByPath(candidate) !== null;
      const slash = action.path.lastIndexOf("/");
      if (slash > 0) await ensureFolder(ctx.app, action.path.slice(0, slash));
      await ctx.app.vault.create(copyPath(action.path, "conflit", new Date(), exists), remote.content);
      ctx.data.conflictCopied[remote.id] = true;
      report.conflicts.push(action.path);
      return;
    }
  }
}

/** Conflit terminé (version retenue appliquée) : plus d'état local. */
function settle(ctx: Context, noteId: string, path: string) {
  delete ctx.data.conflictHashes[noteId];
  delete ctx.data.conflictCopied[noteId];
  ctx.data.conflicts = ctx.data.conflicts.filter((entry) => entry !== path && !entry.startsWith(`${path} (`));
}

export async function receiveChanges(ctx: Context): Promise<ReceiveReport> {
  const report: ReceiveReport = { written: [], created: [], trashed: [], conflicts: [], kept: [], failed: [] };
  const vaultId = await ensureVault(ctx);
  for (;;) {
    const from = ctx.data.pullCursor;
    const { json } = await ctx.api.call("GET", `/sync/pull?vault_id=${vaultId}&cursor=${from}&limit=${PAGE}`);
    const notes = (json.notes ?? []) as RemoteNote[];
    for (const remote of notes) await applyIncoming(ctx, remote, report);
    const next = typeof json.next_cursor === "number" ? json.next_cursor : from;
    ctx.data.pullCursor = next;
    await ctx.save();
    // Accusé seulement après des écritures vérifiées, et si le curseur avance.
    if (next > from) await ctx.api.call("POST", "/sync/ack", { vault_id: vaultId, cursor: next });
    if (!json.has_more || next === from) return report;
  }
}
