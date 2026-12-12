// Réglages et état local du plugin, enregistrés dans data.json (dans le
// Vault). AUCUN jeton ici : ils sont rangés dans SecretStorage (secrets.ts).
// Aucun contenu de note non plus : chemins, empreintes et versions suffisent.

export type SyncedNote = { noteId: string; version: number; hash: string };
export type ExportedNote = { hash: string; version: number };
export type PendingOperation = { path: string; hash: string; key: string; baseVersion: number | null };

export type HistoryEntry = {
  at: string;
  kind: "connexion" | "deconnexion" | "import" | "export";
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
    history: [],
  };
}

export function withHistory(history: HistoryEntry[], entry: Omit<HistoryEntry, "at">): HistoryEntry[] {
  return [{ ...entry, at: new Date().toISOString() }, ...history].slice(0, HISTORY_LIMIT);
}
