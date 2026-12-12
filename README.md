# Espace Chercheur Connector

Plugin Obsidian qui relie des dossiers choisis d'un Vault à **Espace Chercheur**, l'espace numérique personnel des enseignants-chercheurs.

> Version 0.1.0 — phase A (jalon J2) : association du compte, choix des dossiers, aperçu, import et export **manuels**. Pas de synchronisation automatique.

## Ce que fait le plugin

- **Connexion sécurisée** : OAuth 2.1 avec PKCE, consentement dans Espace Chercheur (double authentification si elle est activée), ticket d'association à usage unique. Révocable à tout moment, depuis Obsidian ou depuis Espace Chercheur (Paramètres → Applications connectées).
- **Dossiers choisis uniquement** : rien n'est envoyé tant que vous n'avez pas coché un dossier. Jamais tout le Vault par défaut. Jamais la configuration (`.obsidian`), la corbeille ni les dossiers cachés.
- **Aperçu avant import** : nombre de notes, taille, notes nouvelles, modifiées, identiques et exclues (avec la raison).
- **Import** des notes Markdown, octet pour octet : frontmatter YAML, tags, wikilinks et intégrations sont conservés tels quels. Envoi par lots, reprise après une coupure sans doublon.
- **Export manuel** : copie des notes d'Espace Chercheur dans un dossier dédié du Vault (par défaut « Espace Chercheur »). Une copie modifiée localement n'est jamais écrasée.
- **Aucune résolution silencieuse de conflit** : une note modifiée des deux côtés est signalée et laissée intacte.

Les fichiers non pris en charge (images, PDF, canvas…) sont signalés et restent dans le Vault. Les pièces jointes arrivent au jalon suivant.

## Réseau et confidentialité

- Le plugin ne contacte **que le serveur Espace Chercheur** que vous indiquez (`/api/v1/obsidian/…`). HTTPS obligatoire, sauf `http://localhost` pour le développement.
- Un **compte Espace Chercheur** est nécessaire.
- Les jetons sont rangés dans le trousseau d'Obsidian (`SecretStorage`), **jamais** dans `data.json` (qui vit dans le Vault et peut être synchronisé).
- `data.json` ne contient ni jeton ni contenu de note : chemins, empreintes SHA-256, versions et historique local.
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

## Développement

```bash
npm test          # tests unitaires (chemins, PKCE, lots, export)
npm run typecheck
npm run dev       # construction continue
```

Licence : MIT.
