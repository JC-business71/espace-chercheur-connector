// Chemins d'un Vault : mêmes règles que le serveur Espace Chercheur (et que
// sa base). Aucun chemin absolu, « .. », dossier caché (.obsidian, .trash),
// barre oblique inverse ni caractère de contrôle ; et seulement des noms que
// Windows et Android savent créer (ni « : * ? " < > | », ni point ou espace
// final, ni nom réservé comme CON ou NUL).

const CONTROL = /[\u0000-\u001f\u007f]/;
const NOT_PORTABLE = /[:*?"<>|]/;
const ENDS_BADLY = /[. ]$/;
const RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\.|$)/i;

function unsafeSegment(segment: string): boolean {
  return segment.startsWith(".") || NOT_PORTABLE.test(segment) || ENDS_BADLY.test(segment) || RESERVED.test(segment);
}

function hasUnsafeSegments(path: string): boolean {
  return (
    path.startsWith("/") ||
    path.includes("//") ||
    path.includes("\\") ||
    CONTROL.test(path) ||
    path.split("/").some(unsafeSegment)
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

/** Pièces jointes acceptées (mêmes types que le serveur, qui contrôle le contenu réel). */
const ATTACHMENT = /\.(pdf|docx?|xlsx?|pptx?|jpe?g|png|webp|heic)$/i;
export const MAX_ATTACHMENT_BYTES = 26_214_400;

export function isAttachmentType(path: string): boolean {
  return ATTACHMENT.test(path);
}

export function isSafeAttachmentPath(path: string): boolean {
  return path.length >= 5 && path.length <= 1024 && isAttachmentType(path) && !hasUnsafeSegments(path);
}
