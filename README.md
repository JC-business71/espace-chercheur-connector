# Espace Chercheur Connector

Plugin Obsidian qui relie des dossiers choisis d'un Vault à **Espace Chercheur**, l'espace numérique personnel des enseignants-chercheurs.

> Version 0.4.1 — import et export manuels, **envoi automatique**, **réception** des modifications faites dans Espace Chercheur et **pièces jointes** citées par les notes. Les trois derniers sont optionnels et désactivés par défaut.

## Ce que fait le plugin

- **Connexion sécurisée** : OAuth 2.1 avec PKCE, consentement dans Espace Chercheur (double authentification si elle est activée), ticket d'association à usage unique. Révocable à tout moment, depuis Obsidian ou depuis Espace Chercheur (Paramètres → Applications connectées).
- **Dossiers choisis uniquement** : rien n'est envoyé tant que vous n'avez pas coché un dossier. Jamais tout le Vault par défaut. Jamais la configuration (`.obsidian`), la corbeille ni les dossiers cachés.
- **Aperçu avant import** : nombre de notes, taille, notes nouvelles, modifiées, identiques et exclues (avec la raison).
- **Import** des notes Markdown, octet pour octet : frontmatter YAML, tags, wikilinks et intégrations sont conservés tels quels. Envoi par lots, reprise après une coupure sans doublon.
- **Envoi automatique** (à activer dans les réglages) : 10 secondes après la dernière modification, les notes modifiées, renommées ou déplacées des dossiers cochés sont envoyées. File d'attente conservée hors ligne et renvoyée au retour du réseau, sans doublon. Bouton et commande « Synchroniser maintenant », état dans la barre d'état.
- **Suppressions** : par défaut, une note supprimée dans Obsidian est **gardée** dans Espace Chercheur. Option : la mettre à la corbeille d'Espace Chercheur (30 jours). Au-delà de 20 suppressions d'un coup, une confirmation est demandée. Une note sortie des dossiers cochés compte comme supprimée ; décocher un dossier ne supprime rien.
- **Export manuel** : copie des notes d'Espace Chercheur dans un dossier dédié du Vault (par défaut « Espace Chercheur »). Une copie modifiée localement n'est jamais écrasée.
- **Réception** (à activer dans les réglages) : les notes modifiées, renommées ou mises à la corbeille dans Espace Chercheur ou sur un autre appareil sont appliquées ici. Un fichier modifié localement n'est jamais écrasé.
- **Pièces jointes** (à activer dans les réglages) : PDF, Word, Excel, PowerPoint (sans macros), JPG, PNG, WebP et HEIC, 25 Mo au plus par fichier. Seuls partent les fichiers **cités par une note** et rangés dans un **dossier coché**. Un fichier cité mais rangé ailleurs, trop gros ou d'un autre type (SVG, audio, vidéo, canvas…) est signalé dans l'aperçu, jamais envoyé. Un fichier qui n'est plus cité reste dans Espace Chercheur.
- **Noms portables** : une note ou un dossier dont le nom est impossible sous Windows ou Android (`: * ? " < > |`, point ou espace final, `CON`, `NUL`…) n'est pas envoyé ; l'aperçu le signale. Une note reçue que l'appareil ne sait pas créer est signalée et reste dans Espace Chercheur.
- **Aucune résolution silencieuse de conflit** : une note ou un fichier modifié des deux côtés est laissé intact, l'autre version est copiée à côté (« conflit Espace Chercheur … »), et vous choisissez la version à garder dans Espace Chercheur.

## Réseau et confidentialité

- Le plugin contacte **le serveur Espace Chercheur** que vous indiquez (`/api/v1/obsidian/…`). HTTPS obligatoire, sauf `http://localhost` pour le développement.
- **Deuxième adresse, seulement si les pièces jointes sont activées** : le contenu des fichiers passe directement par le stockage d'Espace Chercheur, hébergé par **Supabase** (`https://….supabase.co`). Le serveur donne pour chaque fichier une adresse signée temporaire ; aucun jeton de connexion n'est envoyé à cette adresse.
- Un **compte Espace Chercheur** est nécessaire.
- Les jetons sont rangés dans le trousseau d'Obsidian (`SecretStorage`), **jamais** dans `data.json` (qui vit dans le Vault et peut être synchronisé).
- `data.json` ne contient ni jeton, ni contenu de note ou de fichier : chemins, empreintes SHA-256, versions et historique local.
- Aucune télémétrie.

## Installation (test)

En attendant la publication dans l'annuaire Obsidian (après la mise en production d'Espace Chercheur), le plugin s'installe à la main ou avec BRAT :

```bash
npm ci
npm run build
```

Copiez `manifest.json` et `main.js` dans `<Vault>/.obsidian/plugins/espace-chercheur-connector/`, puis activez le plugin dans Obsidian (Réglages → Modules complémentaires).

## Utilisation

1. Réglages du plugin : adresse d'Espace Chercheur et nom de l'appareil, puis **Connecter**.
2. Dans le navigateur : connexion, puis **Autoriser la connexion**, puis **Ouvrir Obsidian**.
3. Cochez les dossiers à importer, puis **Aperçu et import**.
4. **Exporter** copie les notes d'Espace Chercheur dans le dossier d'export.
5. Optionnel : activez **Envoyer automatiquement**, **Recevoir les modifications** et **Envoyer les pièces jointes**, et choisissez le sort des notes et fichiers supprimés.

## Développement

```bash
npm test          # tests unitaires (chemins, PKCE, lots, export, file d'envoi, pièces jointes)
npm run gate      # porte F : Obsidian simulé, site et Supabase LOCAUX démarrés (dossier ../SearchSpace)
npm run typecheck
npm run dev       # construction continue
```

Licence : MIT.
