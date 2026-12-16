import { TFile } from "obsidian";
import type { QueuedOp } from "./sync-queue";
import { ensureFolder, type Context } from "./transfer";

/**
 * Renommage ou déplacement fait sur un autre appareil : appliqué ici si rien
 * n'attend pour ce fichier et si le nouveau nom est libre. Les liens des
 * autres notes ne sont pas réécrits : ils arrivent avec leurs notes.
 */
export async function followRename<T>(
  ctx: Context,
  from: string,
  remote: { relative_path: string; deleted: boolean },
  synced: Record<string, T>,
  queue: readonly QueuedOp[],
  inScope: (path: string) => boolean,
): Promise<boolean> {
  const to = remote.relative_path;
  if (remote.deleted || from === to || !inScope(to)) return false;
  if (queue.some((op) => op.path === from || op.path === to || (op.kind === "rename" && op.from === from))) return false;
  const file = ctx.app.vault.getAbstractFileByPath(from);
  if (!(file instanceof TFile) || ctx.app.vault.getAbstractFileByPath(to) !== null) return false;
  const slash = to.lastIndexOf("/");
  if (slash > 0) await ensureFolder(ctx.app, to.slice(0, slash));
  await ctx.app.vault.rename(file, to);
  // L'événement « renommé » trouvera la note déjà suivie sous son nouveau nom.
  synced[to] = synced[from]!;
  delete synced[from];
  return true;
}
