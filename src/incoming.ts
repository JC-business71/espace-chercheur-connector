// Réception (phase C, jalon J3b) : logique pure, sans API Obsidian. Décide,
// pour chaque note reçue d'Espace Chercheur, ce que le plugin fait du
// fichier local. Règle d'or : un fichier modifié localement et pas encore
// synchronisé n'est JAMAIS écrasé.

export type RemoteNote = {
  id: string;
  relative_path: string;
  content: string | null;
  content_hash: string;
  version: number;
  change_seq: number;
  deleted: boolean;
  open_conflict: boolean;
};

export type Known = { path: string; version: number; hash: string };

export type IncomingAction =
  /** Rien à faire (écho de notre envoi, conflit en attente, hors dossiers…). */
  | { kind: "skip" }
  /** Contenu déjà identique : seulement l'état local à mettre à jour. */
  | { kind: "adopt"; path: string }
  /** Écrire le contenu reçu (fichier inchangé localement, ou conflit résolu). */
  | { kind: "write"; path: string; backupLocal: boolean }
  /** Créer le fichier (note restaurée). */
  | { kind: "create"; path: string }
  /** Mettre le fichier dans la corbeille du Vault. */
  | { kind: "trash"; path: string }
  /** Ne plus suivre la note : le fichier local, modifié, est gardé. */
  | { kind: "forget"; path: string }
  /** Modifiée des deux côtés : fichier intact, copie du contenu reçu à côté. */
  | { kind: "conflict"; path: string }
  /** Conflit ouvert (signalé à l'envoi) : copie de la version d'Espace Chercheur, une fois. */
  | { kind: "copy"; path: string };

export type IncomingInput = {
  remote: RemoteNote;
  known: Known | null;
  /** Empreinte du fichier local (au chemin suivi, sinon au chemin reçu) ; null s'il n'existe pas. */
  localHash: string | null;
  /** Une opération locale attend d'être envoyée pour ce chemin. */
  pending: boolean;
  /** Conflit connu du plugin : empreinte locale au moment du conflit. */
  conflictHash: string | null;
  /** La copie de conflit a déjà été écrite pour ce conflit. */
  copied: boolean;
  inScope: boolean;
};

export function planIncoming({ remote, known, localHash, pending, conflictHash, copied, inScope }: IncomingInput): IncomingAction {
  const path = known?.path ?? remote.relative_path;
  if (!inScope) return known && remote.deleted ? { kind: "forget", path } : { kind: "skip" };

  if (remote.deleted) {
    if (!known) return { kind: "skip" };
    if (localHash === null) return { kind: "forget", path };
    if (pending || localHash !== known.hash) return { kind: "forget", path };
    return { kind: "trash", path };
  }

  // Conflit ouvert : on attend la résolution dans Espace Chercheur ; la
  // version d'Espace Chercheur est montrée une fois, dans une copie.
  if (remote.open_conflict) return copied || remote.content === null ? { kind: "skip" } : { kind: "copy", path };
  // Renommage local pas encore envoyé : la note sera reçue au passage suivant.
  if (known && known.path !== remote.relative_path) return { kind: "skip" };

  // Conflit résolu : la version retenue fait foi, sauf si le fichier a encore
  // changé depuis (il partira alors comme un nouveau conflit).
  if (conflictHash !== null) {
    if (localHash === null) return { kind: "create", path };
    if (localHash === remote.content_hash) return { kind: "adopt", path };
    if (localHash === conflictHash) return { kind: "write", path, backupLocal: true };
    return { kind: "skip" };
  }

  if (known && known.version >= remote.version && known.hash === remote.content_hash) return { kind: "skip" };
  if (localHash === null) return known ? { kind: "skip" } : { kind: "create", path };
  if (localHash === remote.content_hash) return { kind: "adopt", path };
  if (!pending && known && localHash === known.hash) return { kind: "write", path, backupLocal: false };
  return { kind: "conflict", path };
}

const COPY = / \((conflit Espace Chercheur|version Obsidian) \d{2}-\d{2}-\d{4}\)( \d+)?\.[A-Za-z0-9]+$/;

/** Copie créée par le plugin : jamais synchronisée. */
export function isSyncCopy(path: string): boolean {
  return COPY.test(path);
}

function stamp(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(date.getDate())}-${pad(date.getMonth() + 1)}-${date.getFullYear()}`;
}

/**
 * « Dossier/Titre.md » → « Dossier/Titre (conflit Espace Chercheur 12-12-2026).md »,
 * suivi de « 2 », « 3 »… si le nom est déjà pris.
 */
export function copyPath(path: string, kind: "conflit" | "version", date: Date, exists: (path: string) => boolean): string {
  const extension = /\.[A-Za-z0-9]+$/.exec(path)?.[0] ?? "";
  const base = path.slice(0, path.length - extension.length);
  const label = kind === "conflit" ? "conflit Espace Chercheur" : "version Obsidian";
  let candidate = `${base} (${label} ${stamp(date)})${extension}`;
  for (let n = 2; exists(candidate); n += 1) candidate = `${base} (${label} ${stamp(date)}) ${n}${extension}`;
  return candidate;
}
