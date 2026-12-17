import { TFile, type App } from "obsidian";
import { ApiError, getFile, putFile } from "./api";
import { newKey, noteInScope } from "./auto-sync";
import { nodeFs, staysInVault } from "./collect";
import { citedPaths, FILE_REASONS, planFiles, type FilePlan } from "./file-plan";
import { copyPath, isSyncCopy, planIncoming, type Known } from "./incoming";
import { followRename } from "./remote-rename";
import { isInFolder, isInFolders, isSafeAttachmentPath } from "./paths";
import { sha256Hex } from "./pkce";
import type { ConnectorData } from "./settings";
import { applyResult, reconcile, resolveOps, type QueuedOp, type ServerResult } from "./sync-queue";
import { ensureFolder, ensureVault, type Context } from "./transfer";

// Pièces jointes (jalon J3c) : envoi des fichiers cités par les notes, puis
// réception. Le contenu passe par une adresse signée ; le serveur contrôle
// empreinte, taille et type réel avant de l'enregistrer. Un fichier modifié
// localement n'est jamais écrasé.

export type FileReport = {
  sent: string[];
  deleted: number;
  kept: number;
  conflicts: string[];
  rejected: string[];
  written: string[];
  trashed: string[];
};

export const emptyFileReport = (): FileReport => ({ sent: [], deleted: 0, kept: 0, conflicts: [], rejected: [], written: [], trashed: [] });

/** Ni caché, ni configuration, ni dossier d'export, ni copie de conflit. */
function inFolders(app: App, data: ConnectorData, path: string): boolean {
  return isInFolders(path, data.folders) && !isInFolder(path, data.exportFolder) && !isInFolder(path, app.vault.configDir) && !isSyncCopy(path);
}

export function fileInScope(app: App, data: ConnectorData, path: string): boolean {
  return isSafeAttachmentPath(path) && inFolders(app, data, path);
}

/** Fichiers cités par les notes des dossiers cochés : envoyables, ou exclus avec leur motif. */
export function collectFiles(app: App, data: ConnectorData): FilePlan {
  const cited = citedPaths(app.metadataCache.resolvedLinks, (path) => noteInScope(app, data, path));
  const files = [...cited].flatMap((path) => {
    const file = app.vault.getAbstractFileByPath(path);
    return file instanceof TFile && !isSyncCopy(path) ? [{ path, size: file.stat.size }] : [];
  });
  const fs = nodeFs();
  return planFiles(files, (path) => inFolders(app, data, path), (path) => staysInVault(app, path, fs));
}

async function hashOf(ctx: Context, file: TFile): Promise<string> {
  const known = ctx.data.fileSynced[file.path];
  if (known && known.mtime === file.stat.mtime && known.size === file.stat.size) return known.hash;
  const hash = await sha256Hex(await ctx.app.vault.readBinary(file));
  if (known?.hash === hash) Object.assign(known, { mtime: file.stat.mtime, size: file.stat.size });
  return hash;
}

/** Compare les fichiers du Vault à ce qui est déjà envoyé. `retry` : réessaie aussi les fichiers refusés. */
export async function reconcileFiles(ctx: Context, retry: boolean): Promise<FilePlan> {
  const { app, data } = ctx;
  const plan = collectFiles(app, data);
  if (retry) data.fileHeld = Object.fromEntries(Object.entries(data.fileHeld).filter(([, held]) => held.reason === "conflit"));
  const local = new Map<string, string>();
  for (const path of plan.eligible) {
    const file = app.vault.getAbstractFileByPath(path);
    if (!(file instanceof TFile)) continue;
    const hash = await hashOf(ctx, file);
    const held = data.fileHeld[path]?.hash === hash;
    if (!held) local.set(path, hash);
    else if (data.fileSynced[path]) local.set(path, data.fileSynced[path].hash);
  }
  // Toujours présent mais plus cité, ou devenu trop gros : gardé tel quel.
  for (const [path, known] of Object.entries(data.fileSynced)) {
    if (!local.has(path) && app.vault.getAbstractFileByPath(path) instanceof TFile) local.set(path, known.hash);
  }
  // Envois recalculés à chaque passage ; une suppression ne vaut que si le
  // fichier est toujours absent.
  const queue = data.fileQueue.filter((op) => op.kind === "rename" || (op.kind === "delete" && app.vault.getAbstractFileByPath(op.path) === null));
  data.fileQueue = reconcile(queue, data.fileSynced, local, (path) => fileInScope(app, data, path), newKey);
  await ctx.save();
  return plan;
}

type FileResult = Omit<ServerResult, "note_id"> & { attachment_id?: string };

/** Dépose un fichier puis le fait contrôler. Interrompu : recommencé au passage suivant, sans doublon. */
async function upload(ctx: Context, vaultId: string, file: TFile, baseVersion: number | null): Promise<{ hash: string; stat: { mtime: number; size: number }; result: FileResult }> {
  const stat = { mtime: file.stat.mtime, size: file.stat.size };
  const bytes = await ctx.app.vault.readBinary(file);
  const hash = await sha256Hex(bytes);
  const target = { vault_id: vaultId, relative_path: file.path, content_hash: hash };
  const { json } = await ctx.api.call("POST", "/attachments/upload-url", { ...target, size_bytes: bytes.byteLength });
  if (json.status !== "upload") return { hash, stat, result: json as FileResult };
  await putFile(json.upload_url, String(json.content_type), bytes);
  const done = await ctx.api.call("POST", "/attachments/complete", { ...target, upload_id: json.upload_id, base_version: baseVersion });
  return { hash, stat, result: done.json as FileResult };
}

/** Envoie les fichiers. `noDeletion` : import manuel, qui ne supprime rien. */
export async function sendFiles(ctx: Context, report: FileReport, noDeletion = false, onProgress?: (done: number, total: number) => void): Promise<void> {
  const { app, data } = ctx;
  if (data.fileQueue.length === 0) return;
  const vaultId = await ensureVault(ctx);
  const { resolved, dropped } = resolveOps(data.fileQueue, data.fileSynced);
  const finish = async (op: QueuedOp) => {
    data.fileQueue = data.fileQueue.filter((item) => item !== op);
    await ctx.save();
  };
  for (const op of dropped) await finish(op);

  let done = 0;
  for (const entry of resolved) {
    const { op } = entry;
    if (noDeletion && op.kind === "delete") continue;
    let result: FileResult;
    let stat = { mtime: 0, size: 0 };
    if (op.kind === "upsert") {
      const file = app.vault.getAbstractFileByPath(op.path);
      if (!(file instanceof TFile) || !fileInScope(app, data, op.path)) {
        await finish(op);
        continue;
      }
      const sent = await upload(ctx, vaultId, file, "baseVersion" in entry ? entry.baseVersion : null);
      ({ result, stat } = sent);
      op.hash = sent.hash;
    } else {
      const attachment_id = "noteId" in entry ? entry.noteId : "";
      const operation =
        op.kind === "rename"
          ? { type: "rename", attachment_id, relative_path: op.path }
          : { type: "delete", attachment_id, base_version: "baseVersion" in entry ? entry.baseVersion : 1 };
      result = (await ctx.api.call("POST", "/attachments/changes", { vault_id: vaultId, operation })).json as FileResult;
    }

    const previous = data.fileSynced;
    const next = applyResult(previous, op, { ...result, note_id: result.attachment_id });
    data.fileSynced = Object.fromEntries(
      Object.entries(next).map(([path, item]) => {
        const known = previous[path] ?? (op.kind === "rename" && path === op.path ? previous[op.from] : undefined);
        // Date et taille du fichier envoyé seulement s'il est accepté : sinon
        // elles désigneraient l'ancienne empreinte.
        const { mtime, size } = op.kind === "upsert" && path === op.path && item !== previous[path] ? stat : (known ?? stat);
        return [path, { ...item, mtime, size }];
      }),
    );
    if (result.status === "deleted") report.deleted += 1;
    else if (result.status === "kept") report.kept += 1;
    else if (result.status === "conflict") {
      report.conflicts.push(op.path);
      if (op.kind === "upsert" && op.hash) {
        data.fileHeld[op.path] = { hash: op.hash, reason: "conflit" };
        if (result.conflict_id && result.attachment_id) data.fileConflictHashes[result.attachment_id] = op.hash;
      }
      // Supprimé ici, changé ailleurs : la version d'Espace Chercheur reste et
      // reviendra à la réception.
      if (op.kind === "delete") delete data.fileSynced[op.path];
    } else if (result.status === "rejected") {
      report.rejected.push(`${op.path} (${FILE_REASONS[result.reason ?? ""] ?? "refusé"})`);
      if (op.kind === "upsert" && op.hash) data.fileHeld[op.path] = { hash: op.hash, reason: result.reason ?? "refus" };
    } else {
      delete data.fileHeld[op.path];
      if (result.status !== "unchanged") report.sent.push(op.path);
    }
    await finish(op);
    done += 1;
    onProgress?.(done, resolved.length);
  }
}

// ---------------------------------------------------------------------------
// Réception
// ---------------------------------------------------------------------------

type RemoteFile = { id: string; relative_path: string; content_hash: string; version: number; change_seq: number; deleted: boolean; open_conflict: boolean };

function knownFor(data: ConnectorData, id: string): Known | null {
  for (const [path, entry] of Object.entries(data.fileSynced)) {
    if (entry.noteId === id) return { path, version: entry.version, hash: entry.hash };
  }
  return null;
}

async function download(ctx: Context, remote: RemoteFile): Promise<ArrayBuffer> {
  const { json } = await ctx.api.call("GET", `/attachments/${remote.id}/download-url`);
  const bytes = await getFile(json.download_url);
  // Empreinte donnée avec l'adresse ; différente de la liste si le fichier
  // vient de changer : il reviendra au passage suivant.
  if (json.content_hash !== remote.content_hash || (await sha256Hex(bytes)) !== remote.content_hash) throw new ApiError(409, "file_changed");
  return bytes;
}

async function applyFile(ctx: Context, remote: RemoteFile, report: FileReport): Promise<void> {
  const { app, data } = ctx;
  const before = knownFor(data, remote.id);
  if (before && (await followRename(ctx, before.path, remote, data.fileSynced, data.fileQueue, (p) => fileInScope(app, data, p)))) report.written.push(remote.relative_path);
  const known = knownFor(data, remote.id);
  const path = known?.path ?? remote.relative_path;
  const existing = app.vault.getAbstractFileByPath(path);
  const file = existing instanceof TFile ? existing : null;
  const localHash = file ? await hashOf(ctx, file) : null;
  const action = planIncoming({
    // Le contenu n'est téléchargé que si le plan en a besoin.
    remote: { ...remote, content: "" },
    known,
    localHash,
    pending: data.fileQueue.some((op) => op.path === path || (op.kind === "rename" && op.from === path)),
    conflictHash: data.fileConflictHashes[remote.id] ?? null,
    copied: data.fileConflictCopied[remote.id] === true,
    inScope: fileInScope(app, data, remote.relative_path),
  });
  if (action.kind === "skip") return;

  const exists = (candidate: string) => app.vault.getAbstractFileByPath(candidate) !== null;
  const settle = (current: TFile) => {
    data.fileSynced[action.path] = { noteId: remote.id, version: remote.version, hash: remote.content_hash, mtime: current.stat.mtime, size: current.stat.size };
    delete data.fileConflictHashes[remote.id];
    delete data.fileConflictCopied[remote.id];
    delete data.fileHeld[action.path];
  };
  const prepareFolder = async () => {
    const slash = action.path.lastIndexOf("/");
    if (slash > 0) await ensureFolder(app, action.path.slice(0, slash));
  };

  switch (action.kind) {
    case "adopt":
      if (file) settle(file);
      return;
    case "forget":
      delete data.fileSynced[action.path];
      return;
    case "trash":
      delete data.fileSynced[action.path];
      if (file) {
        await app.vault.trash(file, false);
        report.trashed.push(action.path);
      }
      return;
    case "create": {
      const bytes = await download(ctx, remote);
      // Créé entre-temps par l'utilisateur : intact, comparé au passage suivant.
      if (exists(action.path)) throw new ApiError(409, "file_changed");
      await prepareFolder();
      settle(await app.vault.createBinary(action.path, bytes));
      report.written.push(action.path);
      return;
    }
    case "write": {
      if (!file) return;
      const bytes = await download(ctx, remote);
      const current = await app.vault.readBinary(file);
      // Modifié pendant le téléchargement : on n'écrase pas.
      if ((await sha256Hex(current)) !== localHash) throw new ApiError(409, "file_changed");
      if (action.backupLocal) await app.vault.createBinary(copyPath(action.path, "version", new Date(), exists), current);
      await app.vault.modifyBinary(file, bytes);
      settle(file);
      if (!report.written.includes(action.path)) report.written.push(action.path);
      return;
    }
    case "conflict":
    case "copy": {
      const bytes = await download(ctx, remote);
      await prepareFolder();
      await app.vault.createBinary(copyPath(action.path, "conflit", new Date(), exists), bytes);
      data.fileConflictCopied[remote.id] = true;
      report.conflicts.push(action.path);
    }
  }
}

export async function receiveFiles(ctx: Context, report: FileReport): Promise<void> {
  const vaultId = await ensureVault(ctx);
  for (;;) {
    const from = ctx.data.filePullCursor;
    const { json } = await ctx.api.call("GET", `/attachments?vault_id=${vaultId}&cursor=${from}`);
    for (const remote of (json.attachments ?? []) as RemoteFile[]) {
      await applyFile(ctx, remote, report);
      // Curseur avancé fichier par fichier : une coupure ne refait rien.
      ctx.data.filePullCursor = remote.change_seq;
      await ctx.save();
    }
    if (json.has_more !== true || ctx.data.filePullCursor === from) return;
  }
}
