import { Notice, Platform, Plugin } from "obsidian";
import { ApiClient, ApiError, NotConnectedError, TokenStore } from "./api";
import { Association, PROTOCOL_ACTION } from "./auth";
import { PreviewModal } from "./preview-modal";
import { plural } from "./plural";
import { ConnectorSettingTab } from "./settings-tab";
import { defaultData, withHistory, type ConnectorData, type HistoryEntry } from "./settings";
import { exportNotes, importNotes, preview, type Context } from "./transfer";

// Espace Chercheur Connector — phase A (audit 09, jalon J2) : association du
// compte, choix des dossiers, aperçu, import et export manuels. Aucune
// synchronisation automatique, aucune télémétrie.

export default class ConnectorPlugin extends Plugin {
  data!: ConnectorData;
  private tokens!: TokenStore;
  private api!: ApiClient;
  private association!: Association;
  private busy = false;

  override async onload() {
    const stored = ((await this.loadData()) ?? {}) as Partial<ConnectorData>;
    this.data = { ...defaultData(stored.vaultKey ?? crypto.randomUUID()), ...stored };
    if (!this.data.deviceLabel) this.data.deviceLabel = Platform.isMobile ? "Téléphone" : "Ordinateur";
    await this.saveSettings();

    this.tokens = new TokenStore(this.app, () => this.data.vaultKey);
    this.api = new ApiClient(() => this.data.serverUrl, this.tokens, async (reason) => {
      this.data.connectionId = null;
      await this.record("deconnexion", reason === "revoked" ? "Appareil déconnecté depuis Espace Chercheur." : "Session expirée : reconnexion nécessaire.");
      new Notice("Espace Chercheur : connexion perdue. Reconnectez cet appareil dans les réglages du plugin.");
    });
    this.association = new Association(this.api, this.tokens, () => this.data.serverUrl);

    this.addSettingTab(new ConnectorSettingTab(this));
    this.registerObsidianProtocolHandler(PROTOCOL_ACTION, async (params) => {
      const result = await this.association.complete(params, this.data.deviceLabel);
      if (result.status === "connected") {
        this.data.connectionId = result.connectionId;
        await this.record("connexion", `Appareil « ${this.data.deviceLabel} » associé.`);
        new Notice("Espace Chercheur : appareil connecté. Choisissez les dossiers à importer dans les réglages du plugin.");
      } else if (result.status === "refused") {
        new Notice("Espace Chercheur : connexion refusée. Aucun accès n'a été donné.");
      } else {
        new Notice(`Espace Chercheur : ${result.message}`);
      }
    });

    this.addCommand({ id: "connect", name: "Connecter à Espace Chercheur", callback: () => this.connect() });
    this.addCommand({ id: "preview-import", name: "Aperçu puis import des dossiers choisis", callback: () => this.previewAndImport() });
    this.addCommand({ id: "export", name: "Exporter depuis Espace Chercheur", callback: () => this.runExport(false) });
    this.addCommand({ id: "export-all", name: "Tout réexporter depuis Espace Chercheur", callback: () => this.runExport(true) });
  }

  async saveSettings() {
    await this.saveData(this.data);
  }

  isConnected(): boolean {
    return this.data.connectionId !== null && this.tokens.access !== null;
  }

  private context(): Context {
    return { app: this.app, api: this.api, data: this.data, save: () => this.saveSettings() };
  }

  private async record(kind: HistoryEntry["kind"], summary: string) {
    this.data.history = withHistory(this.data.history, { kind, summary });
    await this.saveSettings();
  }

  async connect() {
    if (!this.data.deviceLabel.trim()) {
      new Notice("Donnez d'abord un nom à cet appareil dans les réglages du plugin.");
      return;
    }
    window.open(await this.association.start());
    new Notice("Espace Chercheur s'ouvre dans le navigateur : connectez-vous et autorisez l'accès.");
  }

  async disconnect() {
    try {
      if (this.data.connectionId) await this.api.call("DELETE", `/connections/${this.data.connectionId}`);
    } catch {
      // Déjà déconnecté côté serveur : on efface quand même les jetons locaux.
    }
    this.tokens.clear();
    this.data.connectionId = null;
    await this.record("deconnexion", "Appareil déconnecté depuis Obsidian.");
    new Notice("Espace Chercheur : appareil déconnecté.");
  }

  /** Exécute une opération à la fois, avec des messages d'erreur compréhensibles. */
  private async exclusive(task: () => Promise<void>) {
    if (this.busy) {
      new Notice("Une opération Espace Chercheur est déjà en cours.");
      return;
    }
    if (!this.isConnected()) {
      new Notice("Connectez d'abord cet appareil à Espace Chercheur (réglages du plugin).");
      return;
    }
    this.busy = true;
    try {
      await task();
    } catch (error) {
      if (error instanceof NotConnectedError) return;
      const code = error instanceof ApiError ? error.code : "network";
      const messages: Record<string, string> = {
        rate_limited: "trop de requêtes, réessayez dans quelques minutes.",
        payload_too_large: "lot trop volumineux.",
        network: "serveur injoignable. Vérifiez la connexion, puis relancez : l'opération reprendra où elle s'est arrêtée.",
      };
      new Notice(`Espace Chercheur : échec (${messages[code] ?? code}).`);
    } finally {
      this.busy = false;
    }
  }

  async previewAndImport() {
    if (this.data.folders.length === 0) {
      new Notice("Cochez d'abord au moins un dossier à importer dans les réglages du plugin.");
      return;
    }
    await this.exclusive(async () => {
      const result = await preview(this.context());
      new PreviewModal(this.app, result, () => void this.runImport()).open();
    });
  }

  private async runImport() {
    await this.exclusive(async () => {
      const notice = new Notice("Espace Chercheur : import en cours…", 0);
      const report = await importNotes(this.context(), (done, total) => notice.setMessage(`Espace Chercheur : import ${done}/${total}…`));
      notice.hide();
      const summary = `Import : ${plural(report.created, "créée")}, ${plural(report.updated, "mise à jour", "mises à jour")}, ${plural(report.unchanged, "identique")}, ${plural(report.conflicts.length, "conflit")}, ${plural(report.rejected.length, "exclue")}.`;
      await this.record("import", summary);
      new Notice(report.conflicts.length > 0 ? `${summary} Notes en conflit : ${report.conflicts.slice(0, 5).join(", ")}.` : summary, 10000);
    });
  }

  async runExport(restart: boolean) {
    await this.exclusive(async () => {
      const report = await exportNotes(this.context(), restart);
      const summary = `Export dans « ${this.data.exportFolder} » : ${plural(report.created, "créée")}, ${plural(report.updated, "mise à jour", "mises à jour")}, ${plural(report.unchanged, "identique")}, ${plural(report.conflicts.length, "copie modifiée localement laissée intacte", "copies modifiées localement laissées intactes")}.`;
      await this.record("export", summary);
      new Notice(report.conflicts.length > 0 ? `${summary} Copies concernées : ${report.conflicts.slice(0, 5).join(", ")}.` : summary, 10000);
    });
  }
}
