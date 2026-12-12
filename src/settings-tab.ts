import { PluginSettingTab, Setting, TFolder } from "obsidian";
import type ConnectorPlugin from "./main";
import { isSafeFolderPath } from "./paths";
import { normalizeServerUrl } from "./server-url";

// Réglages : connexion, dossiers choisis (opt-in, un par un), dossier
// d'export, actions manuelles et historique local des opérations.

const DATE = new Intl.DateTimeFormat("fr-FR", { dateStyle: "short", timeStyle: "short" });

export class ConnectorSettingTab extends PluginSettingTab {
  constructor(private readonly plugin: ConnectorPlugin) {
    super(plugin.app, plugin);
  }

  /** Dossiers proposés : ni cachés, ni configuration, ni dossier d'export. */
  private candidateFolders(): string[] {
    const { exportFolder } = this.plugin.data;
    return this.app.vault
      .getAllLoadedFiles()
      .filter((file): file is TFolder => file instanceof TFolder && file.path !== "/" && file.path !== "")
      .map((folder) => folder.path)
      .filter((path) => isSafeFolderPath(path) && path !== exportFolder && !path.startsWith(`${exportFolder}/`))
      .sort((a, b) => a.localeCompare(b));
  }

  override display() {
    const { containerEl } = this;
    const data = this.plugin.data;
    const connected = this.plugin.isConnected();
    containerEl.empty();

    new Setting(containerEl).setName("Connexion").setHeading();
    new Setting(containerEl)
      .setName("État")
      .setDesc(connected ? `Connecté à ${data.serverUrl} (appareil « ${data.deviceLabel} »).` : "Non connecté.");

    new Setting(containerEl)
      .setName("Adresse d'Espace Chercheur")
      .setDesc("HTTPS obligatoire (http://localhost accepté pour le développement).")
      .addText((text) =>
        text
          .setValue(data.serverUrl)
          .setDisabled(connected)
          .onChange(async (value) => {
            const url = normalizeServerUrl(value);
            if (!url) return;
            data.serverUrl = url;
            await this.plugin.saveSettings();
          }),
      );

    new Setting(containerEl)
      .setName("Nom de cet appareil")
      .setDesc("Affiché dans Espace Chercheur, Paramètres → Applications connectées.")
      .addText((text) =>
        text
          .setPlaceholder("PC du bureau")
          .setValue(data.deviceLabel)
          .setDisabled(connected)
          .onChange(async (value) => {
            data.deviceLabel = value.slice(0, 100);
            await this.plugin.saveSettings();
          }),
      );

    new Setting(containerEl).addButton((button) =>
      connected
        ? button.setButtonText("Déconnecter").setWarning().onClick(async () => {
            await this.plugin.disconnect();
            this.display();
          })
        : button.setButtonText("Connecter").setCta().onClick(() => this.plugin.connect()),
    );

    new Setting(containerEl).setName("Dossiers à importer").setHeading();
    containerEl.createEl("p", {
      cls: "setting-item-description",
      text: "Seuls les dossiers cochés sont envoyés. Le reste du Vault, la configuration (.obsidian) et la corbeille ne le sont jamais.",
    });
    const folders = this.candidateFolders();
    if (folders.length === 0) containerEl.createEl("p", { text: "Aucun dossier dans ce Vault." });
    for (const folder of folders) {
      // Un sous-dossier d'un dossier coché est déjà inclus : affiché comme tel.
      const parent = data.folders.find((item) => item !== folder && folder.startsWith(`${item}/`));
      const setting = new Setting(containerEl).setName(folder);
      if (parent) setting.setDesc(`Inclus avec « ${parent} ».`);
      setting.addToggle((toggle) =>
        toggle
          .setValue(parent !== undefined || data.folders.includes(folder))
          .setDisabled(parent !== undefined)
          .onChange(async (on) => {
            data.folders = on
              ? [...data.folders.filter((item) => !item.startsWith(`${folder}/`)), folder].sort()
              : data.folders.filter((item) => item !== folder);
            await this.plugin.saveSettings();
            this.display();
          }),
      );
    }

    new Setting(containerEl).setName("Export").setHeading();
    new Setting(containerEl)
      .setName("Dossier d'export")
      .setDesc("Les notes d'Espace Chercheur y sont copiées ; ce dossier n'est jamais réimporté.")
      .addText((text) =>
        text.setValue(data.exportFolder).onChange(async (value) => {
          const folder = value.trim().replace(/\/+$/, "");
          if (!folder || !isSafeFolderPath(folder)) return;
          data.exportFolder = folder;
          await this.plugin.saveSettings();
        }),
      );

    new Setting(containerEl).setName("Actions").setHeading();
    new Setting(containerEl)
      .setName("Importer")
      .setDesc("Affiche un aperçu, puis envoie les notes des dossiers cochés après confirmation.")
      .addButton((button) => button.setButtonText("Aperçu et import").setDisabled(!connected).onClick(() => this.plugin.previewAndImport()));
    new Setting(containerEl)
      .setName("Exporter")
      .setDesc("Copie dans le dossier d'export les notes nouvelles ou modifiées dans Espace Chercheur.")
      .addButton((button) => button.setButtonText("Exporter").setDisabled(!connected).onClick(() => this.plugin.runExport(false)));

    new Setting(containerEl).setName("Historique").setHeading();
    if (data.history.length === 0) containerEl.createEl("p", { text: "Aucune opération pour l'instant." });
    const list = containerEl.createEl("ul");
    for (const entry of data.history.slice(0, 15)) {
      list.createEl("li", { text: `${DATE.format(new Date(entry.at))} — ${entry.summary}` });
    }
  }
}
