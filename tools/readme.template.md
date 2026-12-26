[![Translate](https://img.shields.io/badge/translate-this_page-555?style=flat-square&logo=googletranslate&logoColor=white)](https://translate.google.com/translate?sl=auto&u=https%3A%2F%2Fgithub.com%2Fflipova%2Fcorral.plugins%2Fblob%2Fmain%2FREADME.md)

# Corral plugins

<!-- README.md is written by `npm run sync` from tools/readme.template.md and plugins/: edit the template or the manifests, never README.md (the CI checks it is up to date). -->

The plugin library of **[Corral](https://github.com/flipova/corral)**, the VS Code extension that runs a fleet of repositories (vault, pipelines, versions, documents). A plugin adds commands and buttons to the screens of Corral, without touching the extension: {{count}} plugins are available here.

- Extension: [flipova/corral](https://github.com/flipova/corral) · documentation: [flipova.github.io/corral](https://flipova.github.io/corral/)
- This library: each `plugins/<id>` folder is a plugin, `catalog.json` gives their versions and their SHA-256 fingerprint.

![The Plugins screen of Corral](docs/screens/plugins-light.png)

## Contents

- [How it works](#how-it-works)
- [The plugins](#the-plugins)
- [Using a plugin](#using-a-plugin)
- [Plugin details](#plugin-details)
- [Creating a plugin](#creating-a-plugin)
- [Contributing to this library](#contributing-to-this-library)
- [Hosting your own plugins](#hosting-your-own-plugins)
- [Tools of this repository](#tools-of-this-repository)

## How it works

- **Isolated**: each command of a plugin runs in its own Node process, stopped after ten minutes. The plugin does not see Corral: it calls it through an API (`corral.*`), and every call goes through Corral.
- **Permissions**: a plugin declares what it needs (`process`, `network`, `files`, `vault`…). Corral shows them before enabling it and refuses any call that was not declared. Values of the vault are asked each time.
- **Fingerprint**: Corral computes the SHA-256 of the files of the plugin when it is enabled. If a file changes, the plugin waits for a new approval.
- **For the whole fleet**: `corral.plugins.json`, in the starter folder, records the enabled plugins, their version and their fingerprint. Committed, it gives the same plugins to the whole team.
- **Outside the extension**: no plugin ships inside Corral. They come from this library (cloned in the workspace, or cached by Corral) or from the `plugins/` folder of the starter folder. An update of Corral therefore never asks to approve them again.

## The plugins

{{table}}

## Using a plugin

1. **Install Corral** from the VS Code Marketplace or Open VSX (repository [flipova/corral](https://github.com/flipova/corral)).
2. **Open the Plugins screen** (left bar of Corral, or Ctrl+K then "Plugins"). The library is found on its own: the `corral.plugins` clone of the workspace, else this repository, fetched by **Update the library** (setting `corral.pluginsRepository`).
3. **Enable** the plugin you want: Corral shows its permissions and asks for your agreement. A short tour then shows where it adds buttons.
4. **Run** a command from the Plugins screen, or from the button it adds in a screen (Versions, Pipelines, Repositories, Security…). Results show as a list, a table or a graph; the detailed output goes to the terminal at the bottom.

| Plugins screen (dark) | A plugin to approve |
|---|---|
| ![Plugins, dark theme](docs/screens/plugins-dark.png) | ![Approval](docs/screens/plugin-approve.png) |

| A table view (workflow-runs) | A graph view (release-flow) |
|---|---|
| ![Table of the runs](docs/screens/view-table.png) | ![Release flow](docs/screens/view-graph.png) |

![Forge settings of a repository (forge-settings), from the Security screen](docs/screens/forge-settings.png)

From the command line (Corral panel or *Corral* terminal):

```sh
corral plugin list                      # the plugins and their state
corral plugin enable <id>               # enable (or approve new files)
corral plugin run <id> <command> --repo flipova.app
corral plugin disable <id>
corral plugin library                   # fetch or update the library
corral plugin install <git-url>#plugins/<id>   # a plugin of another repository, into plugins/ of the starter folder
```

## Plugin details

{{plugins}}

## Creating a plugin

### In one command

```sh
git clone https://github.com/flipova/corral.plugins.git && cd corral.plugins
npm run new                 # asks for the id, the name, the permissions, the slot of the button and the kind of result
# or without questions:
node tools/plugins.cjs new my-plugin --name "My plugin" --permissions process --slot repo.tools --view table
```

This writes `plugins/my-plugin/`: the manifest, a command that already works, a README and a test. To try it, open this folder in the workspace of Corral (it becomes the library), then Plugins > My plugin > Enable. After a change, Corral asks for the approval again: the fingerprint changed.

### Layout

```
plugins/my-plugin/
  corral-plugin.json   the manifest: identity, permissions, commands, buttons, translations
  index.cjs            the code: one function per command
  README.md            what it does, what it needs
  test/my-plugin.test.cjs
```

### The manifest

```json
{
  "id": "my-plugin",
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

- `id`: lowercase letters, digits and dashes, the name of the folder. `version`: SemVer, raised at each change.
- `args`: what Corral asks before running (`text` or `select`). A button of a screen gives its own context (see the slots): only the missing arguments are asked.
- `hidden`: a command called only by the actions of a view, not listed in the Plugins screen.
- `l10n.fr`: the texts in French, shown when Corral is in French.

### Where to add a button

{{slots}}

### What a command returns

| Result | Display |
|---|---|
| nothing | the output of the terminal at the bottom is enough (`corral.out`) |
| `{ rows: [{ name, detail, status, state }] }` | a list under the plugin, in the Plugins screen (`state`: ok, warn, bad) |
| `{ view: { kind: 'table', title, columns, rows, actions, select } }` | a full screen table that fits the window: search, selection, actions per row and on the selection; a column takes a `width` (its share of the row), a cell `{ text, sub, tone, mono }` a second line, `group` a heading per value of a facet |
| `{ view: { kind: 'graph', title, nodes, edges, groups, actions } }` | a full screen graph: nodes, arrowed wires, frames, detail panel |

In a `table` or `graph` view, an action (`{ label, command, args, confirm, fields, selection, danger }`) calls back a command of the plugin; its answer replaces the view in place. `fields` asks for values first (lists or text), `confirm` for a confirmation (`{n}` becomes the number of selected rows), `selection: true` sends the ids of the ticked rows in `ids`.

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

### Plugin API

{{api}}

### Permissions

{{permissions}}

Ask for as little as possible: each permission is shown to the user, and an undeclared permission makes the call fail.

### Testing

`tools/fake-corral.cjs` stands in for the `corral` object (output, fleet, `exec` answered from a table, storage in memory):

```js
const { fakeCorral } = require('../../../tools/fake-corral.cjs');
const corral = fakeCorral({ fleet: [{ name: 'app', dir: '/w/app', cloned: true, enabled: true }],
  exec: { 'git log': { stdout: 'abc1234 first\n' } } });
const result = await require('../index.cjs').show({ repo: 'app' }, corral);
```

`npm test` runs the tests of the tools and of each plugin; `npm run check` does everything the CI checks.

## Contributing to this library

As for [foundation](https://github.com/flipova/foundation), nothing reaches `main` without a reviewed and approved pull request.

1. `npm run new` (or change an existing plugin and **raise its version**).
2. `npm run check`: manifest, code loading, exported commands, tests, version raised when the files changed, `catalog.json` and README up to date.
3. `npm run contribute -- <id>`: `plugin/<id>` branch, catalog and README written again, commit, push and pull request (with `gh`, else the link is shown). Without write access, fork the repository and open the pull request from your fork.
4. The CI runs the checks and the secret scan again; someone of the team reviews the code and the permissions asked, then approves. The merge publishes the plugin: Corral offers it at the next update of the library.

The review rules are in [CONTRIBUTING.md](CONTRIBUTING.md).

## Hosting your own plugins

Three ways, from the simplest to the most shared:

| Where | For whom | How |
|---|---|---|
| The starter folder of the fleet (`plugins/<id>/`) | a team, without publishing | `corral plugin new <id>` writes it; commit it with `corral.plugins.json` |
| Any Git repository | a plugin to share | `corral plugin install <git-url>#plugins/<id>` copies it into `plugins/` of the starter folder |
| Your own library | an organization | a repository with the same layout as this one (`plugins/<id>/`, `catalog.json`): fork it or copy `tools/`, then set `corral.pluginsRepository` to its Git address (or `corral.pluginsFolder` to a local clone) |

A private library works the same way, as long as Git can clone it on the computer. In every case, Corral checks the fingerprint and asks to approve the permissions before the first run.

## Tools of this repository

| Command | Role |
|---|---|
| `npm run new` | create a plugin from a template (list, table or graph) |
| `npm run check` | every check of the CI |
| `npm run sync` | write `catalog.json` and this README again from `plugins/` |
| `npm run contribute -- <id>` | propose a plugin through a pull request |
| `npm test` | the tests of the tools and of the plugins |

No dependency: Node 20 or later is enough. The CI (`ci/ci.yml`, pipeline generated by Corral) runs `check`; when the catalog or the README are out of date, it writes them again and proposes the fix in a pull request. Every Markdown file of this repository starts with a translate badge (except the plugin folders, whose files are fingerprinted).

<details><summary>Catalog in the format of <code>corral plugin publish</code></summary>

{{corral-block}}

</details>
