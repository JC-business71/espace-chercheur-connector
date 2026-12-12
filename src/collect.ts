import { FileSystemAdapter, Platform, type App, type TFile } from "obsidian";
import { isInFolder, isInFolders, isSafeNotePath, MAX_NOTE_BYTES } from "./paths";
import { isSyncCopy } from "./incoming";
import { sha256Hex } from "./pkce";

// Notes des dossiers choisis, et SEULEMENT elles. Exclus : le dossier de
// configuration (.obsidian), la corbeille et tout dossier caché, le dossier
// d'export, les liens symboliques qui sortent du Vault. Les fichiers non pris
// en charge (images, PDF, canvas…) sont signalés, jamais envoyés ni modifiés.

export type LocalNote = { path: string; file: TFile; hash: string; size: number; mtime: number };
export type LocalRejection = { path: string; reason: "chemin" | "taille" | "encodage" | "lien" };
export type Collected = { notes: LocalNote[]; rejected: LocalRejection[]; unsupported: string[] };

type FsLike = { realpathSync(path: string): string };

/** Module fs de Node, sur ordinateur seulement (absent sur mobile). */
export function nodeFs(): FsLike | null {
  if (!Platform.isDesktopApp) return null;
  const load = (globalThis as { require?: (id: string) => unknown }).require;
  try {
    return load ? (load("fs") as FsLike) : null;
  } catch {
    return null;
  }
}

/** Faux si le fichier est un lien symbolique qui mène hors du Vault. */
export function staysInVault(app: App, path: string, fs: FsLike | null): boolean {
  const adapter = app.vault.adapter;
  if (!fs || !(adapter instanceof FileSystemAdapter)) return true;
  try {
    const base = fs.realpathSync(adapter.getBasePath());
    const real = fs.realpathSync(adapter.getFullPath(path));
    return real === base || real.startsWith(`${base}/`) || real.startsWith(`${base}\\`);
  } catch {
    return false;
  }
}

/** Contenu exact du fichier en UTF-8 ; null s'il n'est pas de l'UTF-8 valide. */
export async function readUtf8(app: App, file: TFile): Promise<string | null> {
  const bytes = await app.vault.readBinary(file);
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return null;
  }
}

export async function collectNotes(app: App, folders: readonly string[], exportFolder: string): Promise<Collected> {
  const result: Collected = { notes: [], rejected: [], unsupported: [] };
  if (folders.length === 0) return result;
  const fs = nodeFs();
  const configDir = app.vault.configDir;

  for (const file of app.vault.getFiles()) {
    const path = file.path;
    if (!isInFolders(path, folders)) continue;
    if (isInFolder(path, configDir) || path.split("/").some((part) => part.startsWith("."))) continue;
    if (isInFolder(path, exportFolder)) continue;
    // Copies de conflit et sauvegardes créées par le plugin : jamais envoyées.
    if (isSyncCopy(path)) continue;
    if (file.extension !== "md") {
      result.unsupported.push(path);
      continue;
    }
    if (!isSafeNotePath(path)) {
      result.rejected.push({ path, reason: "chemin" });
      continue;
    }
    if (file.stat.size > MAX_NOTE_BYTES) {
      result.rejected.push({ path, reason: "taille" });
      continue;
    }
    if (!staysInVault(app, path, fs)) {
      result.rejected.push({ path, reason: "lien" });
      continue;
    }
    const content = await readUtf8(app, file);
    // Pas d'UTF-8 valide, ou caractère nul (refusé par la base) : exclue.
    if (content === null || content.includes("\u0000")) {
      result.rejected.push({ path, reason: "encodage" });
      continue;
    }
    result.notes.push({ path, file, hash: await sha256Hex(content), size: new TextEncoder().encode(content).byteLength, mtime: file.stat.mtime });
  }
  result.notes.sort((a, b) => a.path.localeCompare(b.path));
  return result;
}
