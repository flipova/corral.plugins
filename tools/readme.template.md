# Plugins de Corral

<!-- README.md est écrit par `npm run sync` depuis tools/readme.template.md et plugins/ : modifier le modèle ou les manifestes, jamais README.md (la CI vérifie qu'il est à jour). -->

La bibliothèque de plugins de **[Corral](https://github.com/flipova/corral)**, l'extension VS Code qui pilote une flotte de dépôts (coffre, pipelines, versions, documents). Un plugin ajoute des commandes et des boutons dans les écrans de Corral, sans toucher à l'extension : {{count}} plugins sont disponibles ici.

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

{{table}}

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

{{plugins}}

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

{{slots}}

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

{{api}}

### Permissions

{{permissions}}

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

{{corral-block}}

</details>
