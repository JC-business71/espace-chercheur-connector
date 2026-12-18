import { debounce, Notice, Platform, Plugin, TFile, TFolder, type TAbstractFile } from "obsidian";
import { ApiClient, ApiError, NotConnectedError, TokenStore } from "./api";
import { Association, PROTOCOL_ACTION } from "./auth";
import { dropDeletions, newKey, noteInScope, reconcileVault, sendQueue, type SendReport } from "./auto-sync";
import { collectFiles, emptyFileReport, fileInScope, receiveFiles, reconcileFiles, sendFiles, type FileReport } from "./files";
import type { FilePlan } from "./file-plan";
import { isAttachmentType, isSafeNotePath } from "./paths";
import { MassDeleteModal } from "./mass-delete-modal";
import { receiveChanges, type ReceiveReport } from "./receive";
import { PreviewModal } from "./preview-modal";
import { plural } from "./plural";
import { ConnectorSettingTab } from "./settings-tab";
import { defaultData, withHistory, type ConnectorData, type HistoryEntry } from "./settings";
import { enqueueChange, enqueueDelete, enqueueRename } from "./sync-queue";
import { ensureVault, exportNotes, importNotes, preview, type Context } from "./transfer";

// Espace Chercheur Connector — phase A (jalon J2) : association du compte,
// choix des dossiers, aperçu, import et export manuels. Phase B (jalon J3a) :
// envoi automatique, optionnel, des modifications, renommages et suppressions
// des dossiers choisis. Phase C (jalon J3b) : réception, optionnelle, des
// modifications faites dans Espace Chercheur, conflits signalés par une copie,
// résolus dans Espace Chercheur. Jalon J3c : pièces jointes citées par les
// notes, en option. Aucune télémétrie.

const SEND_DELAY_MS = 10_000;
const RETRY_INTERVAL_MS = 5 * 60_000;
/** Réception au plus une fois par minute pendant l'envoi automatique (limite de requêtes). */
const PULL_MIN_INTERVAL_MS = 60_000;
const TIME = new Intl.DateTimeFormat("fr-FR", { timeStyle: "short" });

export default class ConnectorPlugin extends Plugin {
  data!: ConnectorData;
  private tokens!: TokenStore;
  private api!: ApiClient;
  private association!: Association;
  private busy = false;
  private statusEl: HTMLElement | null = null;
  private settingsTab!: ConnectorSettingTab;
  /** Événements reçus pendant un envoi : appliqués après, dans l'ordre. */
  private deferred: (() => void)[] = [];
  private needsReconcile = false;
  /** Suppressions massives en attente de confirmation. */
  private massPending = false;
  private lastPullAt = 0;
  private readonly scheduleSend = debounce(() => void this.sendCycle(false), SEND_DELAY_MS, true);

  override async onload() {
    const stored = ((await this.loadData()) ?? {}) as Partial<ConnectorData>;
    this.data = { ...defaultData(stored.vaultKey ?? crypto.randomUUID()), ...stored };
    if (!this.data.deviceLabel) this.data.deviceLabel = Platform.isMobile ? "Téléphone" : "Ordinateur";
    await this.saveSettings();

    this.tokens = new TokenStore(this.app, () => this.data.vaultKey);
    this.api = new ApiClient(() => this.data.serverUrl, this.tokens, async (reason) => {
      this.data.connectionId = null;
      await this.record("deconnexion", reason === "revoked" ? "Appareil déconnecté depuis Espace Chercheur." : "Session expirée : reconnexion nécessaire.");
      this.settingsTab.refresh();
      new Notice("Espace Chercheur : connexion perdue. Reconnectez cet appareil dans les réglages du plugin.");
    });
    this.association = new Association(this.api, this.tokens, () => this.data.serverUrl);

    this.settingsTab = new ConnectorSettingTab(this);
    this.addSettingTab(this.settingsTab);
    this.registerObsidianProtocolHandler(PROTOCOL_ACTION, async (params) => {
      const result = await this.association.complete(params, this.data.deviceLabel);
      if (result.status === "connected") {
        this.data.connectionId = result.connectionId;
        await this.record("connexion", `Appareil « ${this.data.deviceLabel} » associé.`);
        this.settingsTab.refresh();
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
    this.addCommand({ id: "sync-now", name: "Synchroniser maintenant", callback: () => this.syncNow() });
    this.addCommand({ id: "open-conflicts", name: "Résoudre les conflits dans Espace Chercheur", callback: () => this.openConflicts() });

    this.statusEl = this.addStatusBarItem();
    this.statusEl.addClass("mod-clickable");
    this.statusEl.setAttr("aria-label", "Espace Chercheur : synchroniser maintenant");
    this.registerDomEvent(this.statusEl, "click", () => this.syncNow());
    this.updateStatus();

    // Après le chargement du Vault : sinon chaque fichier existant
    // déclencherait un événement « create ».
    this.app.workspace.onLayoutReady(() => {
      this.registerEvent(this.app.vault.on("create", (file) => this.onVaultEvent(() => this.queueChange(file))));
      this.registerEvent(this.app.vault.on("modify", (file) => this.onVaultEvent(() => this.queueChange(file))));
      this.registerEvent(this.app.vault.on("rename", (file, oldPath) => this.onVaultEvent(() => this.queueRename(file, oldPath))));
      this.registerEvent(this.app.vault.on("delete", (file) => this.onVaultEvent(() => this.queueDelete(file))));
      // Index des liens à jour : une note peut citer un fichier déjà présent.
      this.registerEvent(
        this.app.metadataCache.on("resolved", () => {
          if (this.data.autoSync && this.data.attachments && this.isConnected()) this.scheduleSend();
        }),
      );
      if (this.data.autoSync && this.isConnected()) {
        this.needsReconcile = true;
        this.scheduleSend();
      }
    });
    this.registerInterval(
      window.setInterval(() => {
        if (this.data.autoSync && (this.data.queue.length > 0 || this.data.fileQueue.length > 0 || this.data.receive)) void this.sendCycle(false);
      }, RETRY_INTERVAL_MS),
    );
  }

  override onunload() {
    this.scheduleSend.cancel();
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
    this.updateStatus();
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
      if (this.data.attachments) result.files = collectFiles(this.app, this.data);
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
      if (!this.data.attachments) return;
      const files = emptyFileReport();
      const progress = new Notice("Espace Chercheur : envoi des pièces jointes…", 0);
      try {
        const plan = await reconcileFiles(this.context(), true);
        await sendFiles(this.context(), files, true, (done, total) => progress.setMessage(`Espace Chercheur : pièces jointes ${done}/${total}…`));
        await this.recordFiles(files, plan.excluded.length);
      } finally {
        progress.hide();
      }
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

  // ——— Envoi automatique (phase B) ———

  private onVaultEvent(apply: () => void) {
    if (!this.data.autoSync) return;
    if (this.busy) {
      this.deferred.push(apply);
      return;
    }
    apply();
    void this.saveSettings();
    this.updateStatus();
    this.scheduleSend();
  }

  private inScope = (path: string) => noteInScope(this.app, this.data, path);

  private queueChange(file: TAbstractFile) {
    if (file instanceof TFile && this.inScope(file.path)) this.data.queue = enqueueChange(this.data.queue, file.path, newKey);
  }

  private queueRename(file: TAbstractFile, oldPath: string) {
    // Dossier renommé : Obsidian signale aussi chaque note qu'il contient.
    if (!(file instanceof TFile)) return;
    if (this.data.attachments && (isAttachmentType(oldPath) || isAttachmentType(file.path))) {
      const inScope = (path: string) => fileInScope(this.app, this.data, path);
      // Un nouveau fichier n'est envoyé que s'il est cité : vérifié au rapprochement.
      this.data.fileQueue = enqueueRename(this.data.fileQueue, this.data.fileSynced, oldPath, file.path, inScope, newKey).filter((op) => op.kind !== "upsert");
      if (this.data.fileQueue.some((op) => op.kind === "rename" && op.path === file.path)) this.moveHeld(oldPath, file.path);
    }
    if (oldPath.endsWith(".md") || file.extension === "md") {
      const refused = (path: string) => path.endsWith(".md") && !isSafeNotePath(path);
      this.data.queue = enqueueRename(this.data.queue, this.data.synced, oldPath, file.path, this.inScope, newKey, refused);
      if (refused(file.path) && this.data.synced[oldPath]) {
        // Plus suivie ici ; l'ancienne version reste dans Espace Chercheur.
        delete this.data.synced[oldPath];
        new Notice(`Espace Chercheur — « ${file.name} » : ce nom ne peut pas être créé sous Windows ou Android (« : * ? " < > | », point final, CON…). La note n'est plus synchronisée ; sa version précédente reste dans Espace Chercheur.`, 15000);
      }
    }
  }

  private moveHeld(from: string, to: string) {
    const held = this.data.fileHeld[from];
    if (!held) return;
    this.data.fileHeld[to] = held;
    delete this.data.fileHeld[from];
  }

  private queueDelete(file: TAbstractFile) {
    if (file instanceof TFolder) this.needsReconcile = true;
    else if (file instanceof TFile && this.inScope(file.path)) this.data.queue = enqueueDelete(this.data.queue, this.data.synced, file.path, newKey);
  }

  /** Active ou coupe l'envoi automatique (réglages). */
  async setAutoSync(on: boolean) {
    this.data.autoSync = on;
    // Sans envoi automatique, pas de réception : les notes redeviennent en
    // lecture seule dans Espace Chercheur.
    if (!on) this.data.receive = false;
    await this.saveSettings();
    if (on) {
      this.needsReconcile = true;
      void this.sendCycle(false);
    } else {
      this.scheduleSend.cancel();
      this.updateStatus();
      await this.pushFolderSettings();
    }
  }

  async setReceive(on: boolean) {
    this.data.receive = on && this.data.autoSync;
    await this.saveSettings();
    if (this.data.receive) {
      this.lastPullAt = 0;
      void this.sendCycle(false);
    } else {
      await this.pushFolderSettings();
    }
    this.updateStatus();
  }

  /** Transmet sans attendre la direction et la politique (best effort). */
  private async pushFolderSettings() {
    if (!this.isConnected() || !this.data.vaultId) return;
    try {
      await ensureVault(this.context());
    } catch {
      // Hors ligne : renvoyé au prochain envoi (clé foldersSent différente).
    }
  }

  /** Active ou coupe l'envoi des pièces jointes. */
  async setAttachments(on: boolean) {
    this.data.attachments = on;
    this.data.fileHeld = {};
    await this.saveSettings();
    await this.pushFolderSettings();
    if (on) void this.sendCycle(false);
  }

  openConflicts() {
    window.open(`${this.data.serverUrl}/notes/obsidian`);
  }

  async syncNow() {
    if (!this.isConnected()) {
      new Notice("Connectez d'abord cet appareil à Espace Chercheur (réglages du plugin).");
      return;
    }
    if (this.data.folders.length === 0) {
      new Notice("Cochez d'abord au moins un dossier dans les réglages du plugin.");
      return;
    }
    this.massPending = false;
    this.needsReconcile = true;
    this.lastPullAt = 0;
    await this.sendCycle(true);
  }

  /** Un cycle d'envoi : rapprochement si nécessaire, puis file d'attente. */
  private async sendCycle(manual: boolean, allowMassDelete = false) {
    if (!manual && (!this.data.autoSync || this.massPending)) return;
    if (!this.isConnected() || this.data.folders.length === 0) return;
    if (this.busy) {
      if (manual) new Notice("Une opération Espace Chercheur est déjà en cours.");
      else this.scheduleSend();
      return;
    }
    this.busy = true;
    this.updateStatus();
    let report: SendReport | "mass_delete" | null = null;
    let received: ReceiveReport | null = null;
    const files = emptyFileReport();
    let excluded = 0;
    try {
      // Avant tout rapprochement : un autre compte repart d'un suivi vide.
      const previousVault = this.data.vaultId;
      if ((await ensureVault(this.context())) !== previousVault) this.needsReconcile = true;
      if (this.needsReconcile) {
        await reconcileVault(this.context());
        this.needsReconcile = false;
      }
      let plan: FilePlan | null = null;
      if (this.data.attachments) plan = await reconcileFiles(this.context(), manual);
      report = await sendQueue(this.context(), allowMassDelete);
      // Les notes d'abord : le serveur n'accepte que les fichiers qu'elles citent.
      if (report !== "mass_delete" && plan) {
        await sendFiles(this.context(), files);
        if (manual) excluded = plan.excluded.length;
      }
      if (report !== "mass_delete" && this.data.receive && Date.now() - this.lastPullAt >= PULL_MIN_INTERVAL_MS) {
        received = await receiveChanges(this.context());
        if (this.data.attachments) await receiveFiles(this.context(), files);
        this.lastPullAt = Date.now();
      }
      this.data.lastError = null;
      if (report !== "mass_delete") this.data.lastSyncAt = new Date().toISOString();
    } catch (error) {
      if (!(error instanceof NotConnectedError)) {
        const code = error instanceof ApiError ? error.code : "network";
        this.data.lastError = code === "network" ? "serveur injoignable" : code === "rate_limited" ? "trop de requêtes" : code;
        if (manual) new Notice(`Espace Chercheur : envoi interrompu (${this.data.lastError}). Il reprendra automatiquement.`);
      }
    } finally {
      this.busy = false;
      const deferred = this.deferred.splice(0);
      for (const apply of deferred) apply();
      await this.saveSettings();
      if (deferred.length > 0) this.scheduleSend();
    }

    if (report === "mass_delete") {
      this.massPending = true;
      this.updateStatus();
      this.askMassDelete();
      return;
    }
    await this.recordFiles(files, excluded);
    if (report) await this.recordSend(report, manual);
    if (received) await this.recordReceive(received);
    this.updateStatus();
  }

  private async recordFiles(report: FileReport, excluded: number) {
    // Un même conflit est vu à l'envoi puis à la réception : compté une fois.
    report.conflicts = [...new Set(report.conflicts)];
    const parts: string[] = [];
    if (report.sent.length > 0) parts.push(plural(report.sent.length, "envoyée"));
    if (report.written.length > 0) parts.push(plural(report.written.length, "reçue"));
    if (report.deleted > 0) parts.push(plural(report.deleted, "mise à la corbeille", "mises à la corbeille"));
    if (report.trashed.length > 0) parts.push(plural(report.trashed.length, "mise à la corbeille du Vault", "mises à la corbeille du Vault"));
    if (report.kept > 0) parts.push(`${plural(report.kept, "supprimée ici mais gardée", "supprimées ici mais gardées")} dans Espace Chercheur`);
    if (report.conflicts.length > 0) parts.push(plural(report.conflicts.length, "conflit"));
    if (report.rejected.length > 0) parts.push(plural(report.rejected.length, "refusée"));
    if (excluded > 0) parts.push(plural(excluded, "citée mais non envoyée (voir l'aperçu)", "citées mais non envoyées (voir l'aperçu)"));
    if (parts.length === 0) return;
    const summary = `Pièces jointes : ${parts.join(", ")}.`;
    await this.record("envoi", summary);
    const details = [...report.conflicts, ...report.rejected].slice(0, 5).join(", ");
    if (details) new Notice(`Espace Chercheur — ${summary} Fichiers concernés : ${details}.`, 12000);
  }

  private async recordReceive(report: ReceiveReport) {
    const parts: string[] = [];
    if (report.written.length > 0) parts.push(plural(report.written.length, "mise à jour", "mises à jour"));
    if (report.created.length > 0) parts.push(plural(report.created.length, "restaurée"));
    if (report.trashed.length > 0) parts.push(plural(report.trashed.length, "mise à la corbeille du Vault", "mises à la corbeille du Vault"));
    if (report.kept.length > 0) parts.push(plural(report.kept.length, "supprimée dans Espace Chercheur mais gardée (modifiée ici)", "supprimées dans Espace Chercheur mais gardées (modifiées ici)"));
    if (report.conflicts.length > 0) parts.push(plural(report.conflicts.length, "conflit"));
    if (report.failed.length > 0) parts.push(plural(report.failed.length, "impossible à créer sur cet appareil", "impossibles à créer sur cet appareil"));
    if (parts.length === 0) return;
    const summary = `Réception : ${parts.join(", ")}.`;
    await this.record("reception", summary);
    if (report.failed.length > 0) {
      new Notice(
        `Espace Chercheur — ${plural(report.failed.length, "note n'a pas pu être créée", "notes n'ont pas pu être créées")} ici (nom refusé par l'appareil ou fichier déjà présent sous une autre casse). Elles restent dans Espace Chercheur : ${report.failed.slice(0, 5).join(", ")}.`,
        15000,
      );
    }
    if (report.conflicts.length > 0) {
      new Notice(
        `Espace Chercheur — ${summary} Vos fichiers sont intacts ; une copie « (conflit Espace Chercheur …) » montre l'autre version. Résolvez dans Espace Chercheur (commande « Résoudre les conflits »). Notes : ${report.conflicts.slice(0, 5).join(", ")}.`,
        15000,
      );
    }
  }

  private askMassDelete() {
    const queued = [...this.data.queue, ...(this.data.attachments ? this.data.fileQueue : [])];
    const paths = queued.filter((op) => op.kind === "delete").map((op) => op.path);
    new MassDeleteModal(
      this.app,
      paths,
      () => {
        this.massPending = false;
        void this.sendCycle(true, true);
      },
      () => {
        this.massPending = false;
        const kept = dropDeletions(this.data);
        void this.record("envoi", `${plural(kept, "suppression annulée", "suppressions annulées")} : rien n'est supprimé dans Espace Chercheur.`);
        void this.sendCycle(true);
      },
    ).open();
  }

  private async recordSend(report: SendReport, manual: boolean) {
    // Conflits : gardés jusqu'à un envoi réussi de la même note.
    const resolved = (entry: string) => report.succeeded.some((path) => entry === path || entry.startsWith(`${path} (`));
    this.data.conflicts = [...new Set([...report.conflicts, ...this.data.conflicts.filter((entry) => !resolved(entry))])].slice(0, 50);
    const total = report.succeeded.length + report.deleted + report.kept + report.conflicts.length + report.rejected.length;
    if (total === 0) {
      if (manual) new Notice(report.conflicts.length > 0 ? "Espace Chercheur : rien à envoyer, des conflits attendent." : "Espace Chercheur : tout est à jour.");
      return;
    }
    const parts: string[] = [];
    if (report.succeeded.length > 0) parts.push(plural(report.succeeded.length, "envoyée"));
    if (report.deleted > 0) parts.push(plural(report.deleted, "mise à la corbeille", "mises à la corbeille"));
    if (report.kept > 0) parts.push(plural(report.kept, "note supprimée gardée", "notes supprimées gardées") + " dans Espace Chercheur");
    if (report.conflicts.length > 0) parts.push(plural(report.conflicts.length, "conflit"));
    if (report.rejected.length > 0) parts.push(plural(report.rejected.length, "exclue"));
    const summary = `Envoi automatique : ${parts.join(", ")}.`;
    await this.record("envoi", summary);
    if (manual || report.conflicts.length > 0 || report.rejected.length > 0) {
      const details = [...report.conflicts, ...report.rejected].slice(0, 5).join(", ");
      new Notice(details ? `Espace Chercheur — ${summary} Notes concernées : ${details}.` : `Espace Chercheur — ${summary}`, 10000);
    }
  }

  /** Texte de la barre d'état : jamais de contenu, seulement des compteurs. */
  statusText(): string {
    if (!this.isConnected()) return "Espace Chercheur : non connecté";
    if (this.busy) return "Espace Chercheur : envoi…";
    if (this.massPending) return "Espace Chercheur : suppressions à confirmer";
    if (!this.data.autoSync) return "Espace Chercheur : envoi manuel";
    const pending = this.data.queue.length + (this.data.attachments ? this.data.fileQueue.length : 0);
    if (this.data.lastError) return `Espace Chercheur : hors ligne${pending > 0 ? `, ${pending} en attente` : ""}`;
    if (pending > 0) return `Espace Chercheur : ${pending} en attente`;
    const conflicts = Math.max(Object.keys(this.data.conflictHashes).length, this.data.conflicts.length) + Object.keys(this.data.fileConflictHashes).length;
    if (conflicts > 0) return `Espace Chercheur : ${plural(conflicts, "conflit")}`;
    return this.data.lastSyncAt ? `Espace Chercheur : à jour · ${TIME.format(new Date(this.data.lastSyncAt))}` : "Espace Chercheur : à jour";
  }

  private updateStatus() {
    this.statusEl?.setText(this.statusText());
  }
}
