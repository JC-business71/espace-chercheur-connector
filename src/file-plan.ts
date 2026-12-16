import { isAttachmentType, isSafeAttachmentPath, MAX_ATTACHMENT_BYTES } from "./paths";

// Pièces jointes (jalon J3c) : logique pure, sans API Obsidian. Seuls partent
// les fichiers cités par une note synchronisée ET rangés dans un dossier
// coché ; les autres fichiers cités sont signalés, jamais envoyés.

export type CitedFile = { path: string; size: number };
export type FileReason = "dossier" | "type" | "taille" | "chemin" | "lien";
export type FilePlan = { eligible: string[]; excluded: { path: string; reason: FileReason }[] };

/** Fichiers cités par les notes concernées (`links` : index de liens d'Obsidian). */
export function citedPaths(links: Record<string, Record<string, number>>, noteInScope: (path: string) => boolean): Set<string> {
  const cited = new Set<string>();
  for (const [note, targets] of Object.entries(links)) {
    if (!noteInScope(note)) continue;
    for (const target of Object.keys(targets)) if (!target.endsWith(".md")) cited.add(target);
  }
  return cited;
}

export function planFiles(files: readonly CitedFile[], inFolders: (path: string) => boolean, staysInVault: (path: string) => boolean): FilePlan {
  const plan: FilePlan = { eligible: [], excluded: [] };
  for (const { path, size } of files) {
    const reason: FileReason | null = !inFolders(path)
      ? "dossier"
      : !isAttachmentType(path)
        ? "type"
        : !isSafeAttachmentPath(path)
          ? "chemin"
          : size > MAX_ATTACHMENT_BYTES || size === 0
            ? "taille"
            : !staysInVault(path)
              ? "lien"
              : null;
    if (reason) plan.excluded.push({ path, reason });
    else plan.eligible.push(path);
  }
  plan.eligible.sort((a, b) => a.localeCompare(b));
  plan.excluded.sort((a, b) => a.path.localeCompare(b.path));
  return plan;
}

/** Motifs lisibles : exclusions du plugin et refus du serveur. */
export const FILE_REASONS: Record<string, string> = {
  dossier: "hors des dossiers cochés",
  type: "type de fichier non pris en charge",
  taille: "vide ou plus de 25 Mo",
  chemin: "chemin non pris en charge",
  lien: "lien symbolique hors du Vault",
  path: "chemin refusé par le serveur",
  folder: "hors des dossiers cochés",
  size: "vide ou plus de 25 Mo",
  disabled: "envoi des pièces jointes désactivé",
  quota: "espace de stockage plein dans Espace Chercheur",
  not_linked: "cité par aucune note envoyée",
  content: "fichier modifié pendant l'envoi",
  upload_missing: "dépôt incomplet",
};
