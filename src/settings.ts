// Réglages et état local du plugin, enregistrés dans data.json (dans le
// Vault). AUCUN jeton ici : ils sont rangés dans SecretStorage (secrets.ts).
// Aucun contenu de note non plus : chemins, empreintes et versions suffisent.

import type { QueuedOp } from "./sync-queue";

export type SyncedNote = { noteId: string; version: number; hash: string };
export type ExportedNote = { hash: string; version: number };
export type DeletePolicy = "keep_remote" | "trash_remote";
export type PendingOperation = { path: string; hash: string; key: string; baseVersion: number | null };

export type HistoryEntry = {
  at: string;
  kind: "connexion" | "deconnexion" | "import" | "export" | "envoi" | "reception";
  summary: string;
};

export type ConnectorData = {
  serverUrl: string;
  deviceLabel: string;
  /** Identité du Vault (non secrète), créée à la première ouverture. */
  vaultKey: string;
  vaultId: string | null;
  connectionId: string | null;
  /** Dossiers choisis (opt-in) ; jamais tout le Vault par défaut. */
  folders: string[];
  /** Dossier où l'export écrit les copies ; jamais réimporté. */
  exportFolder: string;
  synced: Record<string, SyncedNote>;
  exported: Record<string, ExportedNote>;
  exportCursor: number;
  /** Import en cours : reprise après une coupure avec les mêmes clés. */
  pending: PendingOperation[];
  /** Envoi automatique (phase B), désactivé par défaut. */
  autoSync: boolean;
  /** Note supprimée dans Obsidian : gardée (défaut) ou mise à la corbeille. */
  deletePolicy: DeletePolicy;
  /** Opérations en attente d'envoi (sans contenu), rejouables. */
  queue: QueuedOp[];
  lastSyncAt: string | null;
  lastError: string | null;
  /** Notes en conflit au dernier envoi (rien n'a été écrasé). */
  conflicts: string[];
  /** Réception des modifications faites dans Espace Chercheur (deux sens), désactivée par défaut. */
  receive: boolean;
  /** Curseur de réception (numéro de changement du serveur). */
  pullCursor: number;
  /** Conflits connus : empreinte du fichier local au moment du conflit, par note. */
  conflictHashes: Record<string, string>;
  /** Conflits pour lesquels la copie « (conflit Espace Chercheur …) » existe déjà. */
  conflictCopied: Record<string, boolean>;
  /** Dossiers et politique déjà transmis au serveur (évite un appel à chaque envoi). */
  foldersSent: string | null;
  history: HistoryEntry[];
};

export const DEFAULT_SERVER_URL = "https://espace-chercheur.vercel.app";
export const HISTORY_LIMIT = 50;

export function defaultData(vaultKey: string): ConnectorData {
  return {
    serverUrl: DEFAULT_SERVER_URL,
    deviceLabel: "",
    vaultKey,
    vaultId: null,
    connectionId: null,
    folders: [],
    exportFolder: "Espace Chercheur",
    synced: {},
    exported: {},
    exportCursor: 0,
    pending: [],
    autoSync: false,
    deletePolicy: "keep_remote",
    queue: [],
    lastSyncAt: null,
    lastError: null,
    conflicts: [],
    receive: false,
    pullCursor: 0,
    conflictHashes: {},
    conflictCopied: {},
    foldersSent: null,
    history: [],
  };
}

export function withHistory(history: HistoryEntry[], entry: Omit<HistoryEntry, "at">): HistoryEntry[] {
  return [{ ...entry, at: new Date().toISOString() }, ...history].slice(0, HISTORY_LIMIT);
}
