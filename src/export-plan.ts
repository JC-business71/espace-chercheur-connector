// Export manuel : où écrire une note reçue d'Espace Chercheur, et faut-il
// l'écrire ? Une copie exportée modifiée localement n'est jamais écrasée.

export type ExportDecision = "create" | "update" | "unchanged" | "conflict";

/** Chemin de la copie, dans le dossier d'export du Vault. */
export function exportPath(exportFolder: string, relativePath: string): string {
  return `${exportFolder}/${relativePath}`;
}

/**
 * @param localHash empreinte du fichier présent dans le Vault (null s'il n'existe pas)
 * @param lastExportedHash empreinte écrite lors du dernier export (null si jamais exporté)
 * @param remoteHash empreinte de la note reçue
 */
export function decideExport(localHash: string | null, lastExportedHash: string | null, remoteHash: string): ExportDecision {
  if (localHash === null) return "create";
  if (localHash === remoteHash) return "unchanged";
  // Fichier modifié depuis le dernier export (ou jamais exporté par nous) : on garde.
  if (lastExportedHash === null || localHash !== lastExportedHash) return "conflict";
  return "update";
}
