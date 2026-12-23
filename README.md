# Plugins de Corral

<!-- README.md est écrit par `npm run sync` depuis tools/readme.template.md et plugins/ : modifier le modèle ou les manifestes, jamais README.md (la CI vérifie qu'il est à jour). -->

La bibliothèque de plugins de **[Corral](https://github.com/flipova/corral)**, l'extension VS Code qui pilote une flotte de dépôts (coffre, pipelines, versions, documents). Un plugin ajoute des commandes et des boutons dans les écrans de Corral, sans toucher à l'extension : 11 plugins sont disponibles ici.

- Extension : [flipova/corral](https://github.com/flipova/corral) · documentation : [flipova.github.io/corral](https://flipova.github.io/corral/)
- Cette bibliothèque : chaque dossier `plugins/<id>` est un plugin, `catalog.json` donne leurs versions et leur empreinte SHA-256.

![L'écran Plugins de Corral](docs/screens/plugins-light.png)

## Sommaire

- [Comment ça marche](#comment-ça-marche)
- [Les plugins](#les-plugins)
- [Utiliser un plugin](#utiliser-un-plugin)
- [Détail des plugins](#détail-des-plugins)
- [Créer un plugin](#créer-un-plugin)
- [Contribuer à cette bibliothèque](#contribuer-à-cette-bibliothèque)
- [Héberger ses propres plugins](#héberger-ses-propres-plugins)
- [Outils de ce dépôt](#outils-de-ce-dépôt)

## Comment ça marche

- **Isolé** : chaque commande d'un plugin tourne dans son propre processus Node, arrêté au bout de dix minutes. Le plugin ne voit pas Corral : il l'appelle par une API (`corral.*`), et chaque appel passe par Corral.
- **Permissions** : un plugin déclare ce dont il a besoin (`process`, `network`, `files`, `vault`…). Corral les montre avant de l'activer et refuse tout appel non déclaré. Les valeurs du coffre sont demandées à chaque fois.
- **Empreinte** : Corral calcule le SHA-256 des fichiers du plugin à l'activation. Si un fichier change, le plugin attend une nouvelle approbation.
- **Pour toute la flotte** : `corral.plugins.json`, dans le dossier de départ, note les plugins activés, leur version et leur empreinte. Commité, il donne les mêmes plugins à toute l'équipe.
- **Hors de l'extension** : aucun plugin n'est livré dans Corral. Ils viennent de cette bibliothèque (clonée dans l'espace de travail, ou mise en cache par Corral) ou du dossier `plugins/` du dossier de départ. Une mise à jour de Corral ne redemande donc jamais leur approbation.

## Les plugins

| Plugin | Nom | Version | Permissions | Où il apparaît |
|---|---|---|---|---|
| [`branch-ops`](#branch-ops) | Opérations sur les branches | 1.0.0 | process | Branches, graphe : menu d’un commit ; Branches, graphe : menu d’une branche ; Branches, graphe : une branche déposée sur une autre |
| [`ci-graph`](#ci-graph) | Graphe du pipeline | 1.2.0 | files | Pipelines d’un dépôt, onglet contrat ; Outils d’un dépôt |
| [`devenv`](#devenv) | Environnements de travail | 1.1.0 | process, network, files | Accueil, actions rapides ; Outils d’un dépôt |
| [`forge-settings`](#forge-settings) | Réglages de la forge | 1.0.0 | process | Sécurité d’un dépôt, carte Protection ; Dépôts, menu de la barre d’outils |
| [`github-forge`](#github-forge) | Forge GitHub | 1.0.0 | process, vault | Coffre, à côté de Publier |
| [`oss-tools`](#oss-tools) | Outils open source | 1.0.0 | network, secrets | Outils d’un dépôt ; Dépôts, menu de la barre d’outils ; Versions, en-tête |
| [`release-flow`](#release-flow) | Flow de release de l’écosystème | 1.1.0 | process, files | Versions, en-tête ; Dépôts, menu de la barre d’outils |
| [`release-graph`](#release-graph) | Graphe des versions | 1.0.0 | process | Versions, en-tête |
| [`vault-cloud`](#vault-cloud) | Coffre vers les plateformes | 1.0.0 | network, vault, secrets, process | Coffre, à côté de Publier |
| [`vault-targets`](#vault-targets) | Destinations du coffre | 1.0.0 | network, vault, secrets | Coffre, à côté de Publier |
| [`workflow-runs`](#workflow-runs) | Runs sur la forge | 1.0.1 | process | Pipelines d’un dépôt, onglet contrat ; Outils d’un dépôt ; Dépôts, menu de la barre d’outils |

## Utiliser un plugin

1. **Installer Corral** depuis le Marketplace de VS Code ou Open VSX (dépôt [flipova/corral](https://github.com/flipova/corral)).
2. **Ouvrir l'écran Plugins** (barre de gauche de Corral, ou Ctrl+K puis « Plugins »). La bibliothèque est trouvée toute seule : le clone `corral.plugins` de l'espace de travail, sinon ce dépôt, récupéré par **Mettre à jour la bibliothèque** (réglage `corral.pluginsRepository`).
3. **Activer** le plugin voulu : Corral montre ses permissions et demande l'accord. Une courte visite montre ensuite où il ajoute des boutons.
4. **Lancer** une commande depuis l'écran Plugins, ou depuis le bouton qu'il ajoute dans un écran (Versions, Pipelines, Dépôts…). Les résultats s'affichent en liste, en tableau ou en graphe ; la sortie détaillée va dans le terminal en bas.

| Écran Plugins (sombre) | Un plugin à approuver |
|---|---|
| ![Plugins, thème sombre](docs/screens/plugins-dark.png) | ![Approbation](docs/screens/plugin-approve.png) |

| Une vue tableau (workflow-runs) | Une vue graphe (release-flow) |
|---|---|
| ![Tableau des runs](docs/screens/view-table.png) | ![Flow de release](docs/screens/view-graph.png) |

![Réglages de la forge d'un dépôt (forge-settings), depuis l'écran Sécurité](docs/screens/forge-settings.png)

En ligne de commande (panneau de Corral ou terminal *Corral*) :

```sh
corral plugin list                      # les plugins et leur état
corral plugin enable <id>               # activer (ou approuver de nouveaux fichiers)
corral plugin run <id> <commande> --repo flipova.app
corral plugin disable <id>
corral plugin library                   # récupérer ou mettre à jour la bibliothèque
corral plugin install <url-git>#plugins/<id>   # un plugin d'un autre dépôt, dans plugins/ du dossier de départ
```

## Détail des plugins

<a id="branch-ops"></a>
### Opérations sur les branches (`branch-ops` 1.0.0)

Des opérations git sur le graphe des branches : depuis le menu d’un commit ou d’une branche (activer, nouvelle branche, fusionner, rebaser, cherry-pick, annuler, étiqueter, publier, supprimer) et en glissant une branche sur une autre pour la fusionner. Chaque opération est décrite et confirmée ; un conflit l’arrête, rien n’est forcé.

- **Permissions** : `process` (lancer des programmes et ouvrir des terminaux).
- **Où** : **Activer** dans Branches, graphe : menu d’un commit ; **Nouvelle branche ici** dans Branches, graphe : menu d’un commit ; **Copier sur la branche courante** dans Branches, graphe : menu d’un commit ; **Annuler ce commit** dans Branches, graphe : menu d’un commit ; **Étiqueter ce commit** dans Branches, graphe : menu d’un commit ; **Activer** dans Branches, graphe : menu d’une branche ; **Nouvelle branche ici** dans Branches, graphe : menu d’une branche ; **Fusionner dans…** dans Branches, graphe : menu d’une branche ; **Rebaser sur…** dans Branches, graphe : menu d’une branche ; **Publier la branche** dans Branches, graphe : menu d’une branche ; **Supprimer la branche** dans Branches, graphe : menu d’une branche ; **Fusionner** dans Branches, graphe : une branche déposée sur une autre.
- **Fichiers** : [plugins/branch-ops](plugins/branch-ops) · [README](plugins/branch-ops/README.md)

<details><summary>Commandes</summary>

- `switch` **Activer** : La branche, ou le commit (détaché).
- `branch` **Nouvelle branche ici** : Une branche depuis ce commit ou cette branche, activée.
- `merge` **Fusionner dans…** : La branche dans une autre (un dépôt sur une branche le fait).
- `rebase` **Rebaser sur…** : Ses commits rejoués sur une autre branche (jamais poussé de force).
- `cherry-pick` **Copier sur la branche courante** : Cherry-pick de ce commit.
- `revert` **Annuler ce commit** : Un nouveau commit qui l’inverse.
- `tag` **Étiqueter ce commit** : Un tag annoté (une version).
- `publish` **Publier la branche** : git push --set-upstream origin.
- `delete` **Supprimer la branche** : Branche locale, fusionnée ou non (demandé).

</details>

<a id="ci-graph"></a>
### Graphe du pipeline (`ci-graph` 1.2.0)

Affiche ci/ci.yml d’un dépôt sous forme de graphe de nœuds reliés, et le modifie : comment une étape s’exécute, choix d’un sous-workflow du registre et de ses entrées, ajout ou retrait d’étapes, déplacement d’une étape vers une autre piste ou voie, ajout d’une piste. Corral vérifie le résultat et montre le changement avant d’écrire ci/ci.yml ; la position des nœuds est gardée.

- **Permissions** : `files` (lire et écrire des fichiers de l’espace de travail).
- **Où** : **Vue graphe** dans Pipelines d’un dépôt, onglet contrat ; **Graphe du pipeline** dans Outils d’un dépôt.
- **Fichiers** : [plugins/ci-graph](plugins/ci-graph) · [README](plugins/ci-graph/README.md)

<details><summary>Commandes</summary>

- `graph` **Graphe du pipeline** : Lit ci/ci.yml et l’ouvre sous forme de graphe, modifiable.

</details>

<a id="devenv"></a>
### Environnements de travail (`devenv` 1.1.0)

Vérifie et installe ce dont un type de projet a besoin sur cet ordinateur (Node, React Native, Python, Java, C et C++, Go, Rust, .NET, PHP, Ruby, Flutter, Docker…), pour le système détecté, avec les dernières versions.

- **Permissions** : `process` (lancer des programmes et ouvrir des terminaux), `network` (accéder au réseau), `files` (lire et écrire des fichiers de l’espace de travail).
- **Où** : **Vérifier l’environnement de travail** dans Accueil, actions rapides ; **Mettre en place l’environnement de travail** dans Outils d’un dépôt.
- **Fichiers** : [plugins/devenv](plugins/devenv) · [README](plugins/devenv/README.md)

<details><summary>Commandes</summary>

- `check` **Vérifier un environnement** : Ce qui est installé, sa version, la dernière, ce qui manque.
- `setup` **Mettre en place un environnement** : Installe ce qui manque, dans un terminal que vous suivez (après votre confirmation).
- `detect` **Détecter les types de projet de la flotte** : Lit les fichiers de chaque dépôt cloné.
- `stacks` **Types de projet pris en charge** : Et les outils de chacun.

</details>

<a id="forge-settings"></a>
### Réglages de la forge (`forge-settings` 1.0.0)

Vérifie et applique les réglages de la forge que la conformité de Corral ne voit pas dans les fichiers : une règle sur la branche par défaut (pull request et approbations), les tags de version protégés, les alertes et mises à jour de sécurité Dependabot, la détection de secrets et la protection des pushs, le signalement privé de vulnérabilités, un jeton des workflows en lecture seule qui peut ouvrir des pull requests, les réglages de fusion, le wiki, la description et les sujets. Depuis la carte Protection de l’écran Sécurité pour un dépôt, ou pour toute la flotte ; chaque changement est confirmé. GitHub par gh, GitLab par glab.

- **Permissions** : `process` (lancer des programmes et ouvrir des terminaux).
- **Où** : **Réglages de la forge** dans Sécurité d’un dépôt, carte Protection ; **Réglages de la forge** dans Dépôts, menu de la barre d’outils.
- **Fichiers** : [plugins/forge-settings](plugins/forge-settings) · [README](plugins/forge-settings/README.md)

<details><summary>Commandes</summary>

- `check` **Réglages de la forge** : Les réglages de la forge d’un dépôt, comparés à la politique, à appliquer un par un ou par sélection.
- `fleet` **Réglages de la forge de la flotte** : Ce que chaque dépôt doit corriger sur la forge, et toutes les corrections appliquées d’un coup sur une sélection.

</details>

<a id="github-forge"></a>
### Forge GitHub (`github-forge` 1.0.0)

Publie le coffre (le bouton Publier de l’écran Coffre, quand ce plugin est activé) sur GitHub par la CLI GitHub sans mélanger les niveaux : dépôt (ce que lisent tous les jobs, vérifications et installations comprises), environnement (ce que seules les livraisons lisent), organisation (proposée là où GitHub le permet), et Dependabot pour les secrets dont ses mises à jour ont besoin. Liste, modifie et supprime les variables et secrets déjà sur GitHub, et range ceux que ni le coffre ni le pipeline ne connaissent.

- **Permissions** : `process` (lancer des programmes et ouvrir des terminaux), `vault` (lire des valeurs du coffre (demandé à chaque fois)).
- **Où** : **Sur GitHub…** dans Coffre, à côté de Publier ; **Ranger GitHub** dans Coffre, à côté de Publier.
- **Fichiers** : [plugins/github-forge](plugins/github-forge) · [README](plugins/github-forge/README.md)

<details><summary>Commandes</summary>

- `publish` **Publier le coffre sur GitHub** : Chaque entrée à son niveau (dépôt, environnement, organisation), et Dependabot quand sa configuration la lit.
- `remote` **Variables et secrets sur GitHub** : Tous les niveaux d’un dépôt, comparés au coffre.
- `set` **Modifier une variable ou un secret sur GitHub** : Sa valeur depuis le coffre ou saisie (un secret passe par l’entrée standard, jamais affiché).
- `delete` **Supprimer une variable ou un secret sur GitHub** : Après votre confirmation.
- `clean` **Ranger GitHub** : Les variables et secrets que ni le coffre ni le pipeline ne connaissent (laissés par une ancienne configuration), à supprimer après votre choix.

</details>

<a id="oss-tools"></a>
### Outils open source (`oss-tools` 1.0.0)

Lit les outils open source de l’équipe pour les dépôts de la flotte : erreurs ouvertes (GlitchTip ou Sentry), disponibilité (page de statut Uptime Kuma), quality gate (SonarQube), dernier pipeline (Woodpecker CI). Déclare une version dans GlitchTip ou Sentry.

- **Permissions** : `network` (accéder au réseau), `secrets` (garder ses propres secrets dans VS Code).
- **Où** : **Outils open source** dans Outils d’un dépôt ; **État dans les outils open source** dans Dépôts, menu de la barre d’outils ; **Déclarer dans GlitchTip / Sentry** dans Versions, en-tête.
- **Fichiers** : [plugins/oss-tools](plugins/oss-tools) · [README](plugins/oss-tools/README.md)

<details><summary>Commandes</summary>

- `configure` **Configurer un outil** : Adresse, noms et jeton (le jeton reste dans VS Code) ; testé sur un dépôt de la flotte.
- `tools` **Outils et leurs réglages** : Ce qui est configuré, sans les jetons.
- `repo` **État d’un dépôt** : Erreurs, disponibilité, qualité, pipeline d’un dépôt.
- `fleet` **État de la flotte** : La même chose pour les dépôts sélectionnés (ou tous les activés).
- `release` **Déclarer une version (GlitchTip / Sentry)** : Pour rattacher les erreurs à la version.

</details>

<a id="release-flow"></a>
### Flow de release de l’écosystème (`release-flow` 1.1.0)

Les releases de tout l’écosystème en flow, dans l’ordre des dépendances (repos.deps.txt) : une colonne par vague, ce que chaque dépôt publierait (sa dernière version, les commits depuis, la prochaine version conseillée), un canal (latest, rc, beta, alpha) et un type de version (conseillé par dépôt, patch, minor, major, next) comme pour les releases de Corral, et un lancement qui publie vague par vague par le pipeline de chaque dépôt, en attendant qu’une vague soit livrée avant de lancer la suivante.

- **Permissions** : `process` (lancer des programmes et ouvrir des terminaux), `files` (lire et écrire des fichiers de l’espace de travail).
- **Où** : **Flow de l’écosystème** dans Versions, en-tête ; **Flow de release** dans Dépôts, menu de la barre d’outils.
- **Fichiers** : [plugins/release-flow](plugins/release-flow) · [README](plugins/release-flow/README.md)

<details><summary>Commandes</summary>

- `flow` **Flow de release** : Les vagues de l’écosystème et ce que chaque dépôt publierait.
- `run` **Publier l’écosystème** : Vague par vague : lance le pipeline de chaque dépôt avec sa version conseillée, attend que la vague soit livrée, puis continue. Un lancement interrompu reprend où il s’est arrêté.
- `release` **Publier un dépôt** : Lance le pipeline d’un dépôt avec sa version conseillée.
- `reset` **Oublier le lancement en cours** : Le prochain lancement repart de la première vague.

</details>

<a id="release-graph"></a>
### Graphe des versions (`release-graph` 1.0.0)

Les versions d’un dépôt en graphe : une voie par canal (stable, rc, beta, alpha), un lien vers la version suivante et d’une préversion vers la version stable qu’elle est devenue ; un clic montre la date, l’auteur et les commits depuis la version précédente.

- **Permissions** : `process` (lancer des programmes et ouvrir des terminaux).
- **Où** : **Vue graphe** dans Versions, en-tête.
- **Fichiers** : [plugins/release-graph](plugins/release-graph) · [README](plugins/release-graph/README.md)

<details><summary>Commandes</summary>

- `graph` **Graphe des versions** : Les tags du dépôt, par canal.

</details>

<a id="vault-cloud"></a>
### Coffre vers les plateformes (`vault-cloud` 1.0.0)

Envoie les valeurs du coffre vers les plateformes d’hébergement : Supabase, Cloudflare Workers et Pages, Vercel, Netlify, Render, Fly.io, Railway, Doppler, Heroku par leurs API, Expo (EAS) par son CLI, installé s’il manque. Ajoute une destination à côté de Publier dans l’écran Coffre.

- **Permissions** : `network` (accéder au réseau), `vault` (lire des valeurs du coffre (demandé à chaque fois)), `secrets` (garder ses propres secrets dans VS Code), `process` (lancer des programmes et ouvrir des terminaux).
- **Où** : **Plateforme d’hébergement…** dans Coffre, à côté de Publier.
- **Fichiers** : [plugins/vault-cloud](plugins/vault-cloud) · [README](plugins/vault-cloud/README.md)

<details><summary>Commandes</summary>

- `export` **Envoyer le coffre vers une plateforme** : Les valeurs d’un dépôt et d’un environnement, après votre confirmation.
- `configure` **Configurer une plateforme pour un dépôt** : Identifiants du projet et jeton (le jeton reste dans VS Code).
- `platforms` **Plateformes et leur état** : Quels jetons sont gardés, quel CLI est utilisé.

</details>

<a id="vault-targets"></a>
### Destinations du coffre (`vault-targets` 1.0.0)

Envoie les valeurs du coffre ailleurs que sur la forge : OpenBao ou HashiCorp Vault (KV v2), Infisical, Woodpecker CI, Coolify. Ajoute un bouton à côté de Publier dans l’écran Coffre.

- **Permissions** : `network` (accéder au réseau), `vault` (lire des valeurs du coffre (demandé à chaque fois)), `secrets` (garder ses propres secrets dans VS Code).
- **Où** : **Autre destination…** dans Coffre, à côté de Publier.
- **Fichiers** : [plugins/vault-targets](plugins/vault-targets) · [README](plugins/vault-targets/README.md)

<details><summary>Commandes</summary>

- `export` **Envoyer le coffre vers une destination** : Les valeurs d’un dépôt et d’un environnement, après votre confirmation.
- `configure` **Configurer une destination** : Adresse, projet et jeton (le jeton reste dans VS Code).
- `targets` **Destinations et leurs réglages** : Ce qui est configuré, sans les jetons.

</details>

<a id="workflow-runs"></a>
### Runs sur la forge (`workflow-runs` 1.0.1)

Les runs des pipelines sur la forge, à côté des pipelines de Corral : un tableau des runs d’un dépôt (résultat, workflow, branche, événement, durée) pour filtrer, relancer (ou relancer seulement les jobs en échec), annuler et supprimer, un par un ou par sélection ; un nettoyage en masse des runs en échec, annulés ou anciens, pour un dépôt ou toute la flotte ; les workflows à lancer, activer ou désactiver. GitHub par gh, GitLab par glab, d’après l’origine de chaque dépôt. Un run en cours n’est jamais supprimé.

- **Permissions** : `process` (lancer des programmes et ouvrir des terminaux).
- **Où** : **Runs sur la forge** dans Pipelines d’un dépôt, onglet contrat ; **Runs sur la forge** dans Outils d’un dépôt ; **Runs sur la forge** dans Dépôts, menu de la barre d’outils.
- **Fichiers** : [plugins/workflow-runs](plugins/workflow-runs) · [README](plugins/workflow-runs/README.md)

<details><summary>Commandes</summary>

- `runs` **Runs sur la forge** : Les runs des pipelines d’un dépôt : filtrer, relancer, annuler, supprimer, nettoyer en masse.
- `fleet` **Runs de la flotte** : Le dernier run, les échecs et les runs en cours de chaque dépôt, et un nettoyage en masse sur plusieurs dépôts.
- `cleanup` **Nettoyer les runs** : Supprime les runs terminés en échec, annulés ou plus vieux que N jours (le dernier run de chaque workflow est gardé). Un run en cours n’est jamais supprimé.
- `workflows` **Workflows** : Les workflows d’un dépôt : lancer, activer, désactiver.

</details>

## Créer un plugin

### En une commande

```sh
git clone https://github.com/flipova/corral.plugins.git && cd corral.plugins
npm run new                 # demande l'identifiant, le nom, les permissions, l'emplacement du bouton et le type de résultat
# ou sans questions :
node tools/plugins.cjs new mon-plugin --name "Mon plugin" --permissions process --slot repo.tools --view table
```

Cela écrit `plugins/mon-plugin/` : le manifeste, une commande qui fonctionne déjà, un README et un test. Pour l'essayer, ouvrez ce dossier dans l'espace de travail de Corral (il devient la bibliothèque), puis Plugins > Mon plugin > Activer. Après une modification, Corral redemande l'approbation : c'est l'empreinte qui a changé.

### Structure

```
plugins/mon-plugin/
  corral-plugin.json   le manifeste : identité, permissions, commandes, boutons, traductions
  index.cjs            le code : une fonction par commande
  README.md            ce qu'il fait, ce qu'il demande
  test/mon-plugin.test.cjs
```

### Le manifeste

```json
{
  "id": "mon-plugin",
  "name": "My plugin",
  "version": "0.1.0",
  "description": "What it does, in a sentence or two.",
  "author": "Your name",
  "main": "index.cjs",
  "engines": { "corral": ">=3.0.0" },
  "permissions": ["process"],
  "contributes": {
    "commands": [
      { "id": "show", "title": "Show", "description": "…",
        "args": [{ "id": "repo", "label": "Repository", "type": "text", "required": true },
                 { "id": "channel", "label": "Channel", "type": "select", "options": ["latest", "rc"] }] },
      { "id": "act", "title": "An action of the view", "hidden": true }
    ],
    "actions": [{ "id": "mp-tools", "slot": "repo.tools", "command": "show", "title": "My plugin" }]
  },
  "l10n": { "fr": { "name": "Mon plugin", "description": "…", "commands": { "show": { "title": "Afficher", "args": { "repo": "Dépôt" } } }, "actions": { "mp-tools": "Mon plugin" } } }
}
```

- `id` : minuscules, chiffres et tirets, le nom du dossier. `version` : SemVer, à monter à chaque modification.
- `args` : ce que Corral demande avant de lancer (`text` ou `select`). Un bouton d'écran fournit lui-même son contexte (voir les emplacements) : seuls les arguments manquants sont demandés.
- `hidden` : une commande appelée seulement par les actions d'une vue, pas listée dans l'écran Plugins.
- `l10n.fr` : les textes en français, montrés quand Corral est en français.

### Où ajouter un bouton

| Emplacement | Où | Arguments reçus |
|---|---|---|
| `vault.publish` | Coffre, à côté de Publier | repo, env |
| `fleet` | Dépôts, menu de la barre d’outils | names (les dépôts sélectionnés) |
| `repo.tools` | Outils d’un dépôt | repo |
| `repo.ci` | Pipelines d’un dépôt, onglet contrat | repo |
| `branches.commit` | Branches, graphe : menu d’un commit | repo, sha, ref |
| `branches.ref` | Branches, graphe : menu d’une branche | repo, ref |
| `branches.drop` | Branches, graphe : une branche déposée sur une autre | repo, source, target |
| `docs` | Documents, barre d’outils | repo, version |
| `releases` | Versions, en-tête | repo, tag |
| `security` | Sécurité d’un dépôt, carte Protection | repo |
| `home` | Accueil, actions rapides | aucun |

### Ce qu'une commande renvoie

| Résultat | Affichage |
|---|---|
| rien | la sortie du terminal en bas suffit (`corral.out`) |
| `{ rows: [{ name, detail, status, state }] }` | une liste sous le plugin, dans l'écran Plugins (`state` : ok, warn, bad) |
| `{ view: { kind: 'table', title, columns, rows, actions, select } }` | un tableau en plein écran : recherche, sélection, actions par ligne et sur la sélection |
| `{ view: { kind: 'graph', title, nodes, edges, groups, actions } }` | un graphe en plein écran : nœuds, fils fléchés, cadres, panneau de détail |

Dans une vue `table` ou `graph`, une action (`{ label, command, args, confirm, fields, selection, danger }`) rappelle une commande du plugin ; sa réponse remplace la vue sur place. `fields` demande des valeurs avant (listes ou texte), `confirm` une confirmation (`{n}` devient le nombre de lignes choisies), `selection: true` envoie les identifiants des lignes cochées dans `ids`.

```js
module.exports = {
  async show({ repo }, corral) {
    const r = await corral.exec('git', ['log', '--oneline', '-5'], { cwd: (await corral.fleet()).find((x) => x.name === repo).dir });
    return { view: { kind: 'table', title: 'Last commits of ' + repo, repo,
      columns: [{ id: 'line', label: 'Commit', mono: true }],
      rows: r.stdout.trim().split('\n').map((line) => ({ id: line.slice(0, 7), cells: { line } })),
      actions: [{ label: 'Refresh', icon: 'refresh', command: 'show' }] } };
  },
};
```

### API des plugins

| Appel | Permission | Rôle |
|---|---|---|
| `corral.out(text, tone)` | aucune | une ligne dans la sortie (tone : ok, info, warn, bad, dim) |
| `corral.fleet()` | aucune | les dépôts de repos.txt : [{ name, dir, cloned, enabled }] |
| `corral.env(key)` | aucune | un réglage de corral.env (jamais un secret) |
| `corral.os` | aucune | { platform, arch, release } |
| `corral.pick(items, options), corral.input(prompt), corral.confirm(message)` | aucune | demander quelque chose dans VS Code |
| `corral.storage.get(key), corral.storage.set(key, value)` | aucune | le petit état du plugin (gardé entre deux lancements) |
| `corral.exec(program, args, { cwd, input, timeout })` | `process` | lancer un programme (sans shell) ; une valeur secrète passe par input |
| `corral.terminal(name, lines)` | `process` | montrer des commandes dans un terminal VS Code |
| `corral.fetchJson(url), corral.fetchRaw(url, init)` | `network` | appeler une API |
| `corral.readFile(path), corral.list(dir), corral.writeFile(path, text)` | `files` | lire et écrire dans le dossier de départ ou un dépôt |
| `corral.ci(repo), corral.ciRender(repo, model), corral.ciWrite(repo, model)` | `files` | lire, prévisualiser et écrire ci/ci.yml d’un dépôt |
| `corral.ecosystem(), corral.release(repo)` | `files` | la carte de l’écosystème (repos.deps.txt) et ce qu’un dépôt publierait |
| `corral.run(line)` | `corral` | lancer une commande corral |
| `corral.connector(id, action, args)` | `connectors` | un connecteur de la flotte (Slack, Matrix…) |
| `corral.vault.resolve(repo, env, purpose), corral.vault.plan(repo, env), corral.vault.keys(repo)` | `vault` | les valeurs du coffre, après accord de l’utilisateur |
| `corral.secrets.get(key), corral.secrets.set(key, value)` | `secrets` | les secrets du plugin, gardés par VS Code |

### Permissions

| Permission | Ce qu’elle autorise |
|---|---|
| `process` | lancer des programmes et ouvrir des terminaux |
| `network` | accéder au réseau |
| `files` | lire et écrire des fichiers de l’espace de travail |
| `corral` | lancer des commandes corral |
| `connectors` | utiliser les connecteurs de la flotte |
| `vault` | lire des valeurs du coffre (demandé à chaque fois) |
| `secrets` | garder ses propres secrets dans VS Code |

Demandez le moins possible : chaque permission est montrée à l'utilisateur, et une permission non déclarée fait échouer l'appel.

### Tester

`tools/fake-corral.cjs` imite l'objet `corral` (sortie, flotte, `exec` qui répond depuis une table, stockage en mémoire) :

```js
const { fakeCorral } = require('../../../tools/fake-corral.cjs');
const corral = fakeCorral({ fleet: [{ name: 'app', dir: '/w/app', cloned: true, enabled: true }],
  exec: { 'git log': { stdout: 'abc1234 first\n' } } });
const result = await require('../index.cjs').show({ repo: 'app' }, corral);
```

`npm test` lance les tests des outils et de chaque plugin ; `npm run check` fait tout ce que vérifie la CI.

## Contribuer à cette bibliothèque

Comme pour [foundation](https://github.com/flipova/foundation), rien n'entre sur `main` sans pull request relue et approuvée.

1. `npm run new` (ou modifiez un plugin existant et **montez sa version**).
2. `npm run check` : manifeste, chargement du code, commandes exportées, tests, version montée si les fichiers ont changé, `catalog.json` et README à jour.
3. `npm run contribute -- <id>` : branche `plugin/<id>`, catalogue et README régénérés, commit, push et pull request (avec `gh`, sinon le lien est affiché). Sans droit d'écriture, forkez le dépôt et ouvrez la pull request depuis votre fork.
4. La CI refait les vérifications et le scan de secrets ; une personne de l'équipe relit le code et les permissions demandées, puis approuve. La fusion publie le plugin : Corral le propose à la prochaine mise à jour de la bibliothèque.

Les règles de relecture sont dans [CONTRIBUTING.md](CONTRIBUTING.md).

## Héberger ses propres plugins

Trois façons, de la plus simple à la plus partagée :

| Où | Pour qui | Comment |
|---|---|---|
| Le dossier de départ de la flotte (`plugins/<id>/`) | une équipe, sans publier | `corral plugin new <id>` l'écrit ; commitez-le avec `corral.plugins.json` |
| Un dépôt Git quelconque | un plugin à partager | `corral plugin install <url-git>#plugins/<id>` le copie dans `plugins/` du dossier de départ |
| Votre propre bibliothèque | une organisation | un dépôt avec la même structure que celui-ci (`plugins/<id>/`, `catalog.json`) : forkez-le ou copiez `tools/`, puis réglez `corral.pluginsRepository` sur son adresse Git (ou `corral.pluginsFolder` sur un clone local) |

Une bibliothèque privée fonctionne de la même façon, tant que Git peut la cloner sur le poste. Dans tous les cas, Corral vérifie l'empreinte et demande l'approbation des permissions avant le premier lancement.

## Outils de ce dépôt

| Commande | Rôle |
|---|---|
| `npm run new` | créer un plugin depuis un modèle (liste, tableau ou graphe) |
| `npm run check` | toutes les vérifications de la CI |
| `npm run sync` | réécrire `catalog.json` et ce README depuis `plugins/` |
| `npm run contribute -- <id>` | proposer un plugin par pull request |
| `npm test` | les tests des outils et des plugins |

Pas de dépendance : Node 20 ou plus suffit. La CI (`ci/ci.yml`, pipeline généré par Corral) lance `check` ; si le catalogue ou le README ne sont pas à jour, elle les régénère et propose la correction dans une pull request.

<details><summary>Catalogue au format de <code>corral plugin publish</code></summary>

<!-- corral:plugins -->
| Plugin | Name | Version | Permissions | What it does |
|---|---|---|---|---|
| `branch-ops` | Branch operations | 1.0.0 | process | Git operations on the graph of the branches: from the menu of a commit or a branch (switch, new branch, merge, rebase, cherry-pick, revert, tag, publish, delete) and by dragging a branch onto another one to merge it. Every operation is described and confirmed; a conflict stops it, nothing is forced. |
| `ci-graph` | Pipeline graph | 1.2.0 | files | Shows ci/ci.yml of a repository as a graph of nodes and wires, and edits it: change how a step runs, choose a sub-workflow of the registry and fill its inputs, add or remove steps, move a step to another track or lane, add a track. Corral checks the result and shows the change before it writes ci/ci.yml; positions of the nodes are kept. |
| `devenv` | Work environments | 1.1.0 | process, network, files | Checks and installs what a kind of project needs on this computer (Node, React Native, Python, Java, C and C++, Go, Rust, .NET, PHP, Ruby, Flutter, Docker…), for the system detected, with the latest versions. |
| `forge-settings` | Forge settings | 1.0.0 | process | Checks and applies the settings of the forge that Corral's conformity does not see in the files: a ruleset on the default branch (pull request and approvals), protected version tags, Dependabot alerts and security updates, secret scanning and push protection, private vulnerability reporting, a read-only workflow token that may open pull requests, merge settings, wiki, description and topics. From the Protection card of the Security screen for one repository, or for the whole fleet; each change is confirmed. GitHub through gh, GitLab through glab. |
| `github-forge` | GitHub forge | 1.0.0 | process, vault | Publishes the vault (the Publish button of the Vault screen, when this plugin is enabled) to GitHub through the GitHub CLI without mixing the levels: repository (what every job reads, checks and installs included), environment (what only the deliveries read), organization (offered where GitHub allows it), and Dependabot for the secrets its updates need. Lists, changes and deletes the variables and secrets already on GitHub, and cleans up those neither the vault nor the pipeline knows. |
| `oss-tools` | Open source tools | 1.0.0 | network, secrets | Reads the open source tools of the team for the repositories of the fleet: open errors (GlitchTip or Sentry), availability (Uptime Kuma status page), quality gate (SonarQube), last pipeline (Woodpecker CI). Declares a release in GlitchTip or Sentry. |
| `release-flow` | Release flow of the ecosystem | 1.1.0 | process, files | The releases of the whole ecosystem as a flow, in the order of the dependencies (repos.deps.txt): one column per wave, what each repository would release (its last version, the commits since, the advised next version), a channel (latest, rc, beta, alpha) and a kind of version (advised per repository, patch, minor, major, next) as in the releases of Corral, and a run that releases wave by wave through the pipeline of each repository, waiting for a wave to be delivered before starting the next one. |
| `release-graph` | Versions graph | 1.0.0 | process | The versions of a repository as a graph: one lane per channel (stable, rc, beta, alpha), a wire to the next version and from a prerelease to the stable version it became; a click shows the date, the author and the commits since the version before. |
| `vault-cloud` | Vault to hosting platforms | 1.0.0 | network, vault, secrets, process | Sends the values of the vault to hosting platforms: Supabase, Cloudflare Workers and Pages, Vercel, Netlify, Render, Fly.io, Railway, Doppler, Heroku through their APIs, Expo (EAS) through its CLI, installed if missing. Adds a destination next to Publish in the Vault screen. |
| `vault-targets` | Vault destinations | 1.0.0 | network, vault, secrets | Sends the values of the vault elsewhere than the forge: OpenBao or HashiCorp Vault (KV v2), Infisical, Woodpecker CI, Coolify. Adds a button next to Publish in the Vault screen. |
| `workflow-runs` | Runs on the forge | 1.0.1 | process | The runs of the pipelines on the forge, beside the pipelines of Corral: a table of the runs of a repository (result, workflow, branch, event, duration) to filter, rerun (or rerun only the failed jobs), cancel and delete, one by one or by selection; a bulk cleanup of the failed, cancelled or old runs, for one repository or the whole fleet; the workflows to run, enable or disable. GitHub through gh, GitLab through glab, from the origin of each repository. A run in progress is never deleted. |
<!-- /corral:plugins -->

</details>
