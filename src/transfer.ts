import { normalizePath, TFile, TFolder, type App } from "obsidian";
import { ApiError, type ApiClient } from "./api";
import { batches } from "./batch";
import { collectNotes, readUtf8, type Collected } from "./collect";
import { decideExport, exportPath } from "./export-plan";
import type { FilePlan } from "./file-plan";
import { isSafeNotePath } from "./paths";
import { randomToken, sha256Hex } from "./pkce";
import { resetSyncState, type ConnectorData, type PendingOperation } from "./settings";

// Phase A : aperçu, import des dossiers choisis, export manuel. Aucune
// résolution silencieuse de conflit : une note modifiée des deux côtés est
// signalée et laissée telle quelle, des deux côtés.

export type Context = {
  app: App;
  api: ApiClient;
  data: ConnectorData;
  save(): Promise<void>;
};

export type PreviewStatus = "new" | "changed" | "unchanged" | "rejected";
export type Preview = {
  collected: Collected;
  statuses: Map<string, { status: PreviewStatus; reason?: string }>;
  totalBytes: number;
  /** Pièces jointes citées ; null si leur envoi est désactivé. */
  files: FilePlan | null;
};

/** Le serveur connaît-il le Vault et ses dossiers choisis ? Sinon, on les lui envoie. */
export async function ensureVault(ctx: Context): Promise<string> {
  // Vérifié à chaque nouvelle connexion : elle peut viser un autre compte, qui
  // ne connaît ni ce Vault ni les versions suivies jusqu'ici.
  if (!ctx.data.vaultId || ctx.data.vaultConnection !== ctx.data.connectionId) {
    const { json } = await ctx.api.call("POST", "/vaults", { vault_key: ctx.data.vaultKey, label: ctx.app.vault.getName().slice(0, 200) });
    const vault = json.vault as { id?: unknown } | undefined;
    if (typeof vault?.id !== "string") throw new ApiError(500, "server_error");
    if (ctx.data.vaultId && ctx.data.vaultId !== vault.id) resetSyncState(ctx.data);
    ctx.data.vaultId = vault.id;
    ctx.data.vaultConnection = ctx.data.connectionId;
    await ctx.save();
  }
  // Dossiers et politique de suppression : renvoyés seulement s'ils ont changé.
  const direction = ctx.data.autoSync && ctx.data.receive ? "two_way" : "import_only";
  const key = JSON.stringify([ctx.data.folders, ctx.data.deletePolicy, direction, ctx.data.attachments]);
  if (ctx.data.foldersSent !== key) {
    await ctx.api.call("PUT", `/vaults/${ctx.data.vaultId}/folders`, {
      folders: ctx.data.folders,
      delete_policy: ctx.data.deletePolicy,
      direction,
      include_attachments: ctx.data.attachments,
    });
    ctx.data.foldersSent = key;
    await ctx.save();
  }
  return ctx.data.vaultId;
}

export async function preview(ctx: Context): Promise<Preview> {
  const vaultId = await ensureVault(ctx);
  const collected = await collectNotes(ctx.app, ctx.data.folders, ctx.data.exportFolder);
  const statuses = new Map<string, { status: PreviewStatus; reason?: string }>();
  for (let i = 0; i < collected.notes.length; i += 200) {
    const chunk = collected.notes.slice(i, i + 200);
    const { json } = await ctx.api.call("POST", "/sync/preview", {
      vault_id: vaultId,
      notes: chunk.map((note) => ({ relative_path: note.path, content_hash: note.hash, size_bytes: note.size })),
    });
    for (const item of (json.notes as { relative_path: string; status: PreviewStatus; reason?: string }[]) ?? []) {
      statuses.set(item.relative_path, { status: item.status, reason: item.reason });
    }
  }
  return { collected, statuses, totalBytes: collected.notes.reduce((sum, note) => sum + note.size, 0), files: null };
}

export type ImportReport = { created: number; updated: number; unchanged: number; conflicts: string[]; rejected: string[] };

/** Import des notes des dossiers choisis, par lots ; reprend un import interrompu avec les mêmes clés. */
export async function importNotes(ctx: Context, onProgress: (done: number, total: number) => void): Promise<ImportReport> {
  const vaultId = await ensureVault(ctx);
  const collected = await collectNotes(ctx.app, ctx.data.folders, ctx.data.exportFolder);
  const report: ImportReport = { created: 0, updated: 0, unchanged: 0, conflicts: [], rejected: collected.rejected.map((r) => r.path) };

  // Plan : seulement les notes dont le contenu diffère du dernier import.
  // Une opération déjà prévue pour le même contenu garde sa clé (reprise).
  const previous = new Map(ctx.data.pending.map((op) => [`${op.path}\u0000${op.hash}`, op]));
  const plan: PendingOperation[] = [];
  for (const note of collected.notes) {
    const synced = ctx.data.synced[note.path];
    if (synced?.hash === note.hash) {
      report.unchanged += 1;
      continue;
    }
    plan.push(
      previous.get(`${note.path}\u0000${note.hash}`) ?? {
        path: note.path,
        hash: note.hash,
        key: randomToken(24),
        baseVersion: synced?.version ?? null,
      },
    );
  }
  ctx.data.pending = plan;
  await ctx.save();

  const files = new Map(collected.notes.map((note) => [note.path, note.file]));
  const sizes = new Map(collected.notes.map((note) => [note.path, note.size]));
  let done = 0;
  for (const batch of batches(plan, (op) => sizes.get(op.path) ?? 0)) {
    const operations = [];
    for (const op of batch) {
      const content = await readUtf8(ctx.app, files.get(op.path)!);
      if (content === null) continue;
      // Modifiée depuis la préparation : nouvelle opération, nouvelle clé.
      const hash = await sha256Hex(content);
      if (hash !== op.hash) Object.assign(op, { hash, key: randomToken(24) });
      operations.push({
        idempotency_key: op.key,
        relative_path: op.path,
        content,
        base_version: op.baseVersion,
        local_modified_at: new Date(files.get(op.path)!.stat.mtime).toISOString(),
      });
    }
    if (operations.length === 0) continue;

    const { json } = await ctx.api.call("POST", "/sync/push", { vault_id: vaultId, operations });
    const results = (json.results ?? []) as { relative_path: string; status: string; note_id?: string; version?: number }[];
    for (const result of results) {
      const op = batch.find((item) => item.path === result.relative_path);
      if (!op) continue;
      if ((result.status === "created" || result.status === "updated" || result.status === "unchanged") && result.note_id && result.version) {
        ctx.data.synced[op.path] = { noteId: result.note_id, version: result.version, hash: op.hash };
        if (result.status === "created") report.created += 1;
        else if (result.status === "updated") report.updated += 1;
        else report.unchanged += 1;
      } else if (result.status === "conflict") {
        report.conflicts.push(op.path);
      } else {
        report.rejected.push(op.path);
      }
    }
    const sent = new Set(batch.map((op) => op.path));
    ctx.data.pending = ctx.data.pending.filter((op) => !sent.has(op.path));
    await ctx.save();
    done += batch.length;
    onProgress(done, plan.length);
  }
  return report;
}

export type ExportReport = { created: number; updated: number; unchanged: number; conflicts: string[]; skipped: number };

export async function ensureFolder(app: App, folder: string) {
  const parts = folder.split("/");
  for (let i = 1; i <= parts.length; i += 1) {
    const path = parts.slice(0, i).join("/");
    const existing = app.vault.getAbstractFileByPath(path);
    if (existing instanceof TFolder) continue;
    if (existing) throw new Error(`« ${path} » existe déjà et n'est pas un dossier.`);
    await app.vault.createFolder(path);
  }
}

/** Export manuel : copies des notes d'Espace Chercheur dans le dossier d'export du Vault. */
export async function exportNotes(ctx: Context, restart: boolean): Promise<ExportReport> {
  const vaultId = await ensureVault(ctx);
  const report: ExportReport = { created: 0, updated: 0, unchanged: 0, conflicts: [], skipped: 0 };
  let cursor = restart ? 0 : ctx.data.exportCursor;

  for (;;) {
    const { json } = await ctx.api.call("GET", `/sync/pull?vault_id=${vaultId}&cursor=${cursor}&limit=50`);
    const notes = (json.notes ?? []) as { relative_path: string; content: string | null; content_hash: string; version: number; deleted: boolean }[];
    for (const note of notes) {
      const target = normalizePath(exportPath(ctx.data.exportFolder, note.relative_path));
      if (note.deleted || note.content === null || !isSafeNotePath(target)) {
        report.skipped += 1;
        continue;
      }
      // Intégrité : le contenu reçu correspond à son empreinte.
      if ((await sha256Hex(note.content)) !== note.content_hash) {
        report.skipped += 1;
        continue;
      }
      const existing = ctx.app.vault.getAbstractFileByPath(target);
      const local = existing instanceof TFile ? await readUtf8(ctx.app, existing) : null;
      if (existing && !(existing instanceof TFile)) {
        report.conflicts.push(target);
        continue;
      }
      const decision = decideExport(local === null ? null : await sha256Hex(local), ctx.data.exported[target]?.hash ?? null, note.content_hash);

      if (decision === "create") {
        await ensureFolder(ctx.app, target.split("/").slice(0, -1).join("/"));
        await ctx.app.vault.create(target, note.content);
        report.created += 1;
      } else if (decision === "update" && existing instanceof TFile) {
        // N'écrit que si le fichier est toujours celui qui vient d'être lu.
        let replaced = false;
        await ctx.app.vault.process(existing, (current) => {
          if (current !== local) return current;
          replaced = true;
          return note.content ?? current;
        });
        if (replaced) report.updated += 1;
        else report.conflicts.push(target);
        if (!replaced) continue;
      } else if (decision === "unchanged") {
        report.unchanged += 1;
      } else {
        report.conflicts.push(target);
        continue;
      }
      ctx.data.exported[target] = { hash: note.content_hash, version: note.version };
    }
    cursor = typeof json.next_cursor === "number" ? json.next_cursor : cursor;
    ctx.data.exportCursor = cursor;
    await ctx.save();
    if (json.has_more !== true || notes.length === 0) break;
  }
  return report;
}
