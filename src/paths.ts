// Chemins d'un Vault : mêmes règles que le serveur Espace Chercheur (et que
// sa base). Aucun chemin absolu, « .. », dossier caché (.obsidian, .trash),
// barre oblique inverse ni caractère de contrôle.

const CONTROL = /[\u0000-\u001f\u007f]/;

function hasUnsafeSegments(path: string): boolean {
  return (
    path.startsWith("/") ||
    path.includes("//") ||
    path.includes("\\") ||
    CONTROL.test(path) ||
    path.split("/").some((segment) => segment.startsWith("."))
  );
}

export function isSafeFolderPath(path: string): boolean {
  if (path.length > 1024) return false;
  if (path === "") return true;
  return !path.endsWith("/") && !hasUnsafeSegments(path);
}

export function isSafeNotePath(path: string): boolean {
  return path.length >= 4 && path.length <= 1024 && path.endsWith(".md") && !hasUnsafeSegments(path);
}

export function isInFolders(path: string, folders: readonly string[]): boolean {
  return folders.some((folder) => folder === "" || path.startsWith(`${folder}/`));
}

/** Le fichier est-il dans le dossier d'export (jamais réimporté) ? */
export function isInFolder(path: string, folder: string): boolean {
  return folder !== "" && (path === folder || path.startsWith(`${folder}/`));
}

export const MAX_NOTE_BYTES = 1_048_576;
