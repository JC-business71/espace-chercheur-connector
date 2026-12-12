import { Modal, Setting, type App } from "obsidian";
import { plural } from "./plural";
import type { Preview } from "./transfer";

// Aperçu avant import : rien n'est envoyé tant que l'utilisateur n'a pas
// confirmé. Les exclusions sont listées, jamais passées sous silence.

const REASONS: Record<string, string> = {
  chemin: "chemin non pris en charge",
  taille: "plus de 1 Mo",
  encodage: "pas en UTF-8",
  lien: "lien symbolique hors du Vault",
  path: "chemin refusé par le serveur",
  folder: "hors des dossiers choisis",
  size: "plus de 1 Mo",
  content: "caractère nul non pris en charge",
};

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} o`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1).replace(".", ",")} Ko`;
  return `${(bytes / 1024 / 1024).toFixed(1).replace(".", ",")} Mo`;
}

export class PreviewModal extends Modal {
  constructor(
    app: App,
    private readonly preview: Preview,
    private readonly onConfirm: () => void,
  ) {
    super(app);
  }

  override onOpen() {
    const { contentEl } = this;
    const { collected, statuses, totalBytes } = this.preview;
    this.setTitle("Aperçu de l'import");

    const count = (status: string) => [...statuses.values()].filter((item) => item.status === status).length;
    const toSend = count("new") + count("changed");
    const list = contentEl.createEl("ul");
    list.createEl("li", { text: `${plural(collected.notes.length, "note Markdown", "notes Markdown")} dans les dossiers choisis (${formatBytes(totalBytes)})` });
    list.createEl("li", { text: `${plural(count("new"), "nouvelle")} · ${plural(count("changed"), "modifiée")} · ${plural(count("unchanged"), "identique")}` });

    const excluded = [
      ...collected.rejected.map((item) => `${item.path} — ${REASONS[item.reason] ?? item.reason}`),
      ...[...statuses.entries()].filter(([, item]) => item.status === "rejected").map(([path, item]) => `${path} — ${REASONS[item.reason ?? ""] ?? "refusée"}`),
    ];
    if (excluded.length > 0) {
      contentEl.createEl("p", { text: `${plural(excluded.length, "note exclue", "notes exclues")} :` });
      const ul = contentEl.createEl("ul");
      for (const line of excluded.slice(0, 20)) ul.createEl("li", { text: line });
      if (excluded.length > 20) ul.createEl("li", { text: `… et ${plural(excluded.length - 20, "autre")}` });
    }
    if (collected.unsupported.length > 0) {
      const n = collected.unsupported.length;
      contentEl.createEl("p", {
        text: `${plural(n, "fichier non pris en charge", "fichiers non pris en charge")} (images, PDF…) ${n >= 2 ? "restent" : "reste"} dans le Vault, sans être ${n >= 2 ? "envoyés" : "envoyé"}.`,
      });
    }
    if (count("changed") > 0) {
      contentEl.createEl("p", {
        text: "Une note modifiée à la fois ici et dans Espace Chercheur ne sera pas écrasée : elle sera signalée comme conflit.",
      });
    }

    new Setting(contentEl)
      .addButton((button) => button.setButtonText("Annuler").onClick(() => this.close()))
      .addButton((button) =>
        button
          .setButtonText(toSend > 0 ? `Importer ${plural(toSend, "note")}` : "Rien à importer")
          .setCta()
          .setDisabled(toSend === 0)
          .onClick(() => {
            this.close();
            this.onConfirm();
          }),
      );
  }

  override onClose() {
    this.contentEl.empty();
  }
}
