import { Modal, Setting, type App } from "obsidian";
import { plural } from "./plural";

// Garde-fou : beaucoup de suppressions d'un coup (dossier effacé, Vault
// déplacé…) attendent une confirmation avant d'être envoyées.

export class MassDeleteModal extends Modal {
  constructor(
    app: App,
    private readonly paths: string[],
    private readonly onConfirm: () => void,
    private readonly onCancel: () => void,
  ) {
    super(app);
  }

  override onOpen() {
    const { contentEl } = this;
    this.setTitle("Confirmer les suppressions");
    contentEl.createEl("p", {
      text: `${plural(this.paths.length, "élément supprimé", "éléments supprimés")} (notes ou fichiers) dans Obsidian. Ils iront dans la corbeille d'Espace Chercheur (gardés 30 jours).`,
    });
    const list = contentEl.createEl("ul");
    for (const path of this.paths.slice(0, 10)) list.createEl("li", { text: path });
    if (this.paths.length > 10) contentEl.createEl("p", { text: `… et ${this.paths.length - 10} autres.` });
    contentEl.createEl("p", { text: "Rien n'est envoyé tant que vous n'avez pas choisi. « Garder » les laisse dans Espace Chercheur." });
    new Setting(contentEl)
      .addButton((button) =>
        button.setButtonText("Garder dans Espace Chercheur").onClick(() => {
          this.close();
          this.onCancel();
        }),
      )
      .addButton((button) =>
        button
          .setButtonText("Mettre à la corbeille")
          .setWarning()
          .onClick(() => {
              this.close();
            this.onConfirm();
          }),
      );
  }

  // Fermée sans choix : les suppressions restent en attente (barre d'état).
  override onClose() {
    this.contentEl.empty();
  }
}
