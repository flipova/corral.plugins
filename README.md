[![Translate](https://img.shields.io/badge/translate-this_page-555?style=flat-square&logo=googletranslate&logoColor=white)](https://translate.google.com/translate?sl=auto&u=https%3A%2F%2Fgithub.com%2Fflipova%2Fcorral.plugins%2Fblob%2Fmain%2FREADME.md)

# Corral plugins

<!-- README.md is written by `npm run sync` from tools/readme.template.md and plugins/: edit the template or the manifests, never README.md (the CI checks it is up to date). -->

The plugin library of **[Corral](https://github.com/flipova/corral)**, the VS Code extension that runs a fleet of repositories (vault, pipelines, versions, documents). A plugin adds commands and buttons to the screens of Corral, without touching the extension: 24 plugins are available here.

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

| Plugin | Name | Version | Permissions | Where it appears |
|---|---|---|---|---|
| [`branch-ops`](#branch-ops) | Branch operations | 1.0.0 | process | Branches, graph: menu of a commit; Branches, graph: menu of a branch; Branches, graph: a branch dropped on another one |
| [`ci-graph`](#ci-graph) | Pipeline graph | 1.4.0 | files | Pipelines of a repository, contract tab; Tools of a repository |
| [`devenv`](#devenv) | Work environments | 1.1.0 | process, network, files | Home, quick actions; Tools of a repository |
| [`env-matrix`](#env-matrix) | Environments | 1.1.0 | files, vault | Vault, next to Publish; Home, quick actions |
| [`env-switch`](#env-switch) | Staging or production | 1.1.0 | files, vault, corral | Tools of a repository |
| [`forge-settings`](#forge-settings) | Forge settings | 1.2.0 | process | Security of a repository, Protection card; Repositories, toolbar menu |
| [`git-studio`](#git-studio) | Git Studio | 1.0.0 | process, corral | Repositories, toolbar menu; Tools of a repository |
| [`github-forge`](#github-forge) | GitHub forge | 1.5.0 | process, vault, forge | Vault, next to Publish |
| [`models`](#models) | Models | 2.1.0 | files, process, network, vault, forge | Home, quick actions; Pipelines of a repository, contract tab; Tools of a repository |
| [`organization-studio`](#organization-studio) | Organization Studio | 1.0.0 | organization | Repositories, toolbar menu; Tools of a repository; Home, quick actions |
| [`oss-tools`](#oss-tools) | Open source tools | 1.0.0 | network, secrets | Tools of a repository; Repositories, toolbar menu; Versions, header |
| [`project-pages`](#project-pages) | Project pages | 1.0.0 | files | Tools of a repository; Documents, toolbar; Home, quick actions |
| [`release-flow`](#release-flow) | Release flow of the ecosystem | 2.2.2 | process, files, vault, corral, forge | Versions, header; Repositories, toolbar menu; Home, quick actions |
| [`release-graph`](#release-graph) | Versions graph | 1.0.0 | process | Versions, header |
| [`runners`](#runners) | CI runners | 1.18.0 | process, network, files | Home, quick actions; Pipelines of a repository, Runners tab |
| [`terminals`](#terminals) | Terminals | 1.0.0 | terminals | Home, quick actions |
| [`vault-cloud`](#vault-cloud) | Vault to hosting platforms | 1.0.0 | network, vault, secrets, process | Vault, next to Publish |
| [`vault-drift`](#vault-drift) | Vault and forge | 5.0.0 | vault, forge | Vault, next to Publish; Home, quick actions |
| [`vault-rotate`](#vault-rotate) | Rolled keys | 1.0.2 | files, vault, network, secrets, process | Vault, next to Publish; Home, quick actions |
| [`vault-targets`](#vault-targets) | Vault destinations | 1.0.1 | network, vault, secrets | Vault, next to Publish |
| [`vault-template`](#vault-template) | Vault template | 1.5.0 | files, vault | Vault, next to Publish; Home, quick actions |
| [`work-accounts`](#work-accounts) | Work Accounts | 1.1.0 | accounts | Repositories, toolbar menu; Tools of a repository; Home, quick actions |
| [`workflow-files`](#workflow-files) | Workflow files | 1.0.0 | process, forge | Pipelines of a repository, contract tab |
| [`workflow-runs`](#workflow-runs) | Runs on the forge | 1.1.1 | process, forge | Pipelines of a repository, contract tab; Tools of a repository; Repositories, toolbar menu |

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

<a id="branch-ops"></a>
### Branch operations (`branch-ops` 1.0.0)

Git operations on the graph of the branches: from the menu of a commit or a branch (switch, new branch, merge, rebase, cherry-pick, revert, tag, publish, delete) and by dragging a branch onto another one to merge it. Every operation is described and confirmed; a conflict stops it, nothing is forced.

- **Permissions**: `process` (run programs and open terminals).
- **Where**: **Switch to it** in Branches, graph: menu of a commit; **New branch here** in Branches, graph: menu of a commit; **Copy onto the current branch** in Branches, graph: menu of a commit; **Undo this commit** in Branches, graph: menu of a commit; **Tag this commit** in Branches, graph: menu of a commit; **Switch to it** in Branches, graph: menu of a branch; **New branch here** in Branches, graph: menu of a branch; **Merge into…** in Branches, graph: menu of a branch; **Rebase onto…** in Branches, graph: menu of a branch; **Publish the branch** in Branches, graph: menu of a branch; **Delete the branch** in Branches, graph: menu of a branch; **Merge** in Branches, graph: a branch dropped on another one.
- **Files**: [plugins/branch-ops](plugins/branch-ops) · [README](plugins/branch-ops/README.md)

<details><summary>Commands</summary>

- `switch` **Switch to it**: The branch, or the commit (detached).
- `branch` **New branch here**: A branch from this commit or branch, switched to.
- `merge` **Merge into…**: The branch into another one (a drop on a branch does it).
- `rebase` **Rebase onto…**: Its commits replayed on another branch (never pushed by force).
- `cherry-pick` **Copy onto the current branch**: Cherry-pick of this commit.
- `revert` **Undo this commit**: A new commit reversing it.
- `tag` **Tag this commit**: An annotated tag (a version).
- `publish` **Publish the branch**: git push --set-upstream origin.
- `delete` **Delete the branch**: Local branch, merged or not (asked).

</details>

<a id="ci-graph"></a>
### Pipeline graph (`ci-graph` 1.4.0)

Shows ci/ci.yml of a repository as a graph of nodes and wires, and edits it: change how a step runs, choose a sub-workflow of the registry and fill its inputs, add or remove steps, move a step to another track or lane, add a track. Corral checks the result and shows the change before it writes ci/ci.yml; positions of the nodes are kept.

- **Permissions**: `files` (read and write files of the workspace).
- **Where**: **Graph view** in Pipelines of a repository, contract tab; **Pipeline graph** in Tools of a repository.
- **Files**: [plugins/ci-graph](plugins/ci-graph) · [README](plugins/ci-graph/README.md)

<details><summary>Commands</summary>

- `graph` **Graph of the pipeline**: Reads ci/ci.yml and opens it as a graph, editable.

</details>

<a id="devenv"></a>
### Work environments (`devenv` 1.1.0)

Checks and installs what a kind of project needs on this computer (Node, React Native, Python, Java, C and C++, Go, Rust, .NET, PHP, Ruby, Flutter, Docker…), for the system detected, with the latest versions.

- **Permissions**: `process` (run programs and open terminals), `network` (reach the network), `files` (read and write files of the workspace).
- **Where**: **Check the work environment** in Home, quick actions; **Set up the work environment** in Tools of a repository.
- **Files**: [plugins/devenv](plugins/devenv) · [README](plugins/devenv/README.md)

<details><summary>Commands</summary>

- `check` **Check an environment**: What is installed, its version, the latest one, what is missing.
- `setup` **Set up an environment**: Installs what is missing, in a terminal you can follow (after your confirmation).
- `detect` **Detect the kinds of project of the fleet**: Reads the files of each cloned repository.
- `stacks` **Kinds of project supported**: And the tools each needs.

</details>

<a id="env-matrix"></a>
### Environments (`env-matrix` 1.1.0)

A grid repository × environment × key: what each repository needs (ENVIRONMENT.md and the keys its workflows read) beside what the vault holds. A red cell is a key a deployment to staging or prod would miss; fill it or declare it from the grid.

- **Permissions**: `files` (read and write files of the workspace), `vault` (read values of the vault (asked each time)).
- **Where**: **Environments** in Vault, next to Publish; **Environments** in Home, quick actions.
- **Files**: [plugins/env-matrix](plugins/env-matrix) · [README](plugins/env-matrix/README.md)

<details><summary>Commands</summary>

- `open` **Environments**: The grid of the fleet, or of one repository.

</details>

<a id="env-switch"></a>
### Staging or production (`env-switch` 1.1.0)

Runs the scripts of a repository against the development, staging or production values of the vault, in one click: the same code, plugged into the chosen database.

- **Permissions**: `files` (read and write files of the workspace), `vault` (read values of the vault (asked each time)), `corral` (run corral commands).
- **Where**: **Staging or production** in Tools of a repository.
- **Files**: [plugins/env-switch](plugins/env-switch) · [README](plugins/env-switch/README.md)

<details><summary>Commands</summary>

- `open` **Staging or production**: The scripts of the repository, each runnable on dev, staging or production.
- `run` **Run a script on an environment**: Opens a terminal with the variables of the environment injected.

</details>

<a id="forge-settings"></a>
### Forge settings (`forge-settings` 1.2.0)

Checks and applies the settings of the forge that Corral's conformity does not see in the files: a ruleset on the default branch (pull request and approvals), protected version tags, Dependabot alerts and security updates, secret scanning and push protection, private vulnerability reporting, a read-only workflow token that may open pull requests, merge settings, wiki, description and topics. From the Protection card of the Security screen for one repository, or for the whole fleet; each change is confirmed. GitHub through gh, GitLab through glab.

- **Permissions**: `process` (run programs and open terminals).
- **Where**: **Forge settings** in Security of a repository, Protection card; **Forge settings** in Repositories, toolbar menu.
- **Files**: [plugins/forge-settings](plugins/forge-settings) · [README](plugins/forge-settings/README.md)

<details><summary>Commands</summary>

- `check` **Forge settings**: The settings of the forge of a repository, compared to the policy, to apply one by one or by selection.
- `fleet` **Forge settings of the fleet**: What each chosen repository has to fix on the forge, and every fix applied at once on a selection.
- `one` **One setting on the fleet**: Applies one setting to every repository, and nothing else: by default, merged branches deleted by the forge.

</details>

<a id="git-studio"></a>
### Git Studio (`git-studio` 1.0.0)

A repository-scoped Git workspace with filtered fleet operations, staging, colored patch previews, branches, history, stashes, tags, reflog recovery, bisect and guarded synchronization.

- **Permissions**: `process` (run programs and open terminals), `corral` (run corral commands).
- **Where**: **Git Studio** in Repositories, toolbar menu; **Git Studio** in Tools of a repository.
- **Files**: [plugins/git-studio](plugins/git-studio) · [README](plugins/git-studio/README.md)

<details><summary>Commands</summary>

- `open` **Open Git Studio**: Open the repository inventory or the current repository. Select repositories in the Repositories screen to scope the inventory.
- `view` **Git Studio view**: Open a Git Studio section. Used by the navigation in the workspace.
- `operate` **Git Studio operation**: Run a guarded operation from its Git Studio view. Open the workspace rather than entering Git commands.

</details>

<a id="github-forge"></a>
### GitHub forge (`github-forge` 1.5.0)

Publishes only CI-referenced vault keys using Corral's rate-limited GitHub client, with explicit manual overrides via gh. Complete inventories, filtered selection and safe cleanup.

- **Permissions**: `process` (run programs and open terminals), `vault` (read values of the vault (asked each time)), `forge` (use the forge of the fleet: names of the CI secrets and variables, publishing from the vault and deleting (asked each time), CI runs).
- **Where**: **On GitHub…** in Vault, next to Publish; **Clean up GitHub** in Vault, next to Publish.
- **Files**: [plugins/github-forge](plugins/github-forge) · [README](plugins/github-forge/README.md)

<details><summary>Commands</summary>

- `publish` **Publish the vault to GitHub**: Each entry at its level (repository, environment, organization), Dependabot as well when its configuration reads it.
- `remote` **Variables and secrets on GitHub**: Every level of a repository, compared with the vault.
- `set` **Change a variable or a secret on GitHub**: Its value from the vault or typed (a secret goes through the standard input, never shown).
- `delete` **Delete a variable or a secret on GitHub**: After your confirmation.
- `clean` **Clean up GitHub**: The variables and secrets neither the vault nor the pipeline knows (left by an older setup), to delete after your choice.

</details>

<a id="models"></a>
### Models (`models` 2.1.0)

A laboratory for the models a repository trains: create a model from an open base, set everything in its sheet, number its versions apart from the releases of the project, train it where you want (the runner of the pipelines, a server of yours over SSH, Google Colab, Kaggle), compare what was published. The repositories that train models are found by themselves. Each place is connected once; the connections go into the vault, then to the forge.

- **Permissions**: `files` (read and write files of the workspace), `process` (run programs and open terminals), `network` (reach the network), `vault` (read values of the vault (asked each time)), `forge` (use the forge of the fleet: names of the CI secrets and variables, publishing from the vault and deleting (asked each time), CI runs).
- **Where**: **Models** in Home, quick actions; **Models** in Pipelines of a repository, contract tab; **Models** in Tools of a repository.
- **Files**: [plugins/models](plugins/models) · [README](plugins/models/README.md)

<details><summary>Commands</summary>

- `models` **Models**: The models of a repository, or of the fleet: create, set, train, follow.
- `versions` **Versions of the models**: Every published version, its measures and its state.
- `machines` **Machines of the trainings**: Where to train, and what is connected.
- `train` **Train a model**: Starts the pipeline with the name of the model.
- `connect-colab` **Connect Google Colab**: The sign-in of Google, once.
- `connect-server` **Connect a server**: A key made for the trainings, put on the server, tested.

</details>

<a id="organization-studio"></a>
### Organization Studio (`organization-studio` 1.0.0)

Multi-forge organization and group members, teams, visible assigned work and pull or merge requests, with confirmed membership management.

- **Permissions**: `organization` (read organization members and visible work; change memberships after confirmation).
- **Where**: **Organization Studio** in Repositories, toolbar menu; **Organization Studio** in Tools of a repository; **Organization Studio** in Home, quick actions.
- **Files**: [plugins/organization-studio](plugins/organization-studio) · [README](plugins/organization-studio/README.md)

<details><summary>Commands</summary>

- `open` **Open Organization Studio**: Multi-forge organization and group members, teams, visible assigned work and pull or merge requests, with confirmed membership management.

</details>

<a id="oss-tools"></a>
### Open source tools (`oss-tools` 1.0.0)

Reads the open source tools of the team for the repositories of the fleet: open errors (GlitchTip or Sentry), availability (Uptime Kuma status page), quality gate (SonarQube), last pipeline (Woodpecker CI). Declares a release in GlitchTip or Sentry.

- **Permissions**: `network` (reach the network), `secrets` (keep its own secrets in VS Code).
- **Where**: **Open source tools** in Tools of a repository; **State in the open source tools** in Repositories, toolbar menu; **Declare in GlitchTip / Sentry** in Versions, header.
- **Files**: [plugins/oss-tools](plugins/oss-tools) · [README](plugins/oss-tools/README.md)

<details><summary>Commands</summary>

- `configure` **Configure a tool**: Address, names and token (the token stays in VS Code); tested on a repository of the fleet.
- `tools` **Tools and their settings**: What is configured, without the tokens.
- `repo` **State of a repository**: Errors, availability, quality, pipeline of one repository.
- `fleet` **State of the fleet**: The same for the selected repositories (or all enabled ones).
- `release` **Declare a release (GlitchTip / Sentry)**: So that errors are tied to the version.

</details>

<a id="project-pages"></a>
### Project pages (`project-pages` 1.0.0)

The Markdown documents at the root of a project (README, SETUP, CONTRIBUTING…) as pages, a tab each: images, tables, diagrams, links from one page to another.

- **Permissions**: `files` (read and write files of the workspace).
- **Where**: **Project pages** in Tools of a repository; **Project pages** in Documents, toolbar; **Project pages** in Home, quick actions.
- **Files**: [plugins/project-pages](plugins/project-pages) · [README](plugins/project-pages/README.md)

<details><summary>Commands</summary>

- `open` **Project pages**: The Markdown documents at the root of a project, a tab each.

</details>

<a id="release-flow"></a>
### Release flow of the ecosystem (`release-flow` 2.2.2)

The releases of the ecosystem in one click: the variables and secrets of each repository checked, what the forge lacks sent from the vault, what the vault lacks asked once; then each repository released as soon as what it needs is delivered, several at once, on the local runners woken up when the pipelines go to them.

- **Permissions**: `process` (run programs and open terminals), `files` (read and write files of the workspace), `vault` (read values of the vault (asked each time)), `corral` (run corral commands), `forge` (use the forge of the fleet: names of the CI secrets and variables, publishing from the vault and deleting (asked each time), CI runs).
- **Where**: **Ecosystem flow** in Versions, header; **Release flow** in Repositories, toolbar menu; **Pull requests in order** in Home, quick actions.
- **Files**: [plugins/release-flow](plugins/release-flow) · [README](plugins/release-flow/README.md)

<details><summary>Commands</summary>

- `flow` **Release flow**: The waves of the ecosystem and what each repository would release.
- `run` **Release the ecosystem**: Wave by wave: dispatches the pipeline of each repository with its advised version, waits until the wave is delivered, then goes on. Stopped runs resume where they stopped.
- `review` **Variables and secrets**: The review before a release: for each repository, the keys of the environment of the channel, in the vault and on the forge.
- `release` **Release one repository**: Dispatches the pipeline of one repository with its advised version.
- `reset` **Forget the run in progress**: The next run starts again from the first wave.
- `prs` **Pull requests in order**: The open pull requests of the ecosystem, in the order of the dependencies, and what each one waits for.

</details>

<a id="release-graph"></a>
### Versions graph (`release-graph` 1.0.0)

The versions of a repository as a graph: one lane per channel (stable, rc, beta, alpha), a wire to the next version and from a prerelease to the stable version it became; a click shows the date, the author and the commits since the version before.

- **Permissions**: `process` (run programs and open terminals).
- **Where**: **Graph view** in Versions, header.
- **Files**: [plugins/release-graph](plugins/release-graph) · [README](plugins/release-graph/README.md)

<details><summary>Commands</summary>

- `graph` **Graph of the versions**: The tags of the repository, by channel.

</details>

<a id="runners"></a>
### CI runners (`runners` 1.18.0)

The switch between GitHub's hosted runners and your own machines for the private repositories (default), all of them or each one (the variable CORRAL_RUNS_ON the pipelines read), the runners online, what each one runs and the jobs that wait, and the official runner installed and registered on this computer.

- **Permissions**: `process` (run programs and open terminals), `network` (reach the network), `files` (read and write files of the workspace).
- **Where**: **CI runners** in Home, quick actions; **CI runners** in Pipelines of a repository, Runners tab; **Runners: activity and queue** in Home, quick actions; **Runners: activity and queue** in Pipelines of a repository, Runners tab.
- **Files**: [plugins/runners](plugins/runners) · [README](plugins/runners/README.md)

<details><summary>Commands</summary>

- `status` **CI runners**: Where the pipelines run, the runners of the organization and what this computer has.
- `activity` **Activity and queue**: Which repository and pipeline each runner has now, and the jobs that wait for a runner, in order: drag them to change it.
- `skip` **Skip the pipelines of merged branches**: Those that still wait for a runner are cancelled.
- `use` **Switch the runners**: Your runners or GitHub machines: the private repositories (default), all of them, or the repositories named.
- `install` **Install a runner here**: The official GitHub runner, checked against its SHA-256, registered for the organization with the label corral.
- `authorize` **Authorize the GitHub CLI**: gh asks the browser for the admin:org scope (read and register the runners of the organization).
- `docker` **Install Docker**: Docker for this system, in a terminal you can follow.
- `tools` **Tools of the runner**: The toolchains of the image of the Linux runner: chosen, needed by the fleet, available.
- `parallel` **Runners on this computer**: How many runners this computer has, each in its own container: as many jobs at the same time. Empty: the number recommended for its processors and memory.
- `service` **Start with the computer**: The runners of this computer are ready after a restart, Corral closed: with the system on Linux, when the session opens on Windows and macOS.

</details>

<a id="terminals"></a>
### Terminals (`terminals` 1.0.0)

The terminals open in VS Code, a tab each: read what they write as it comes, type commands, answer a program, stop it. Made for the phone linked to this computer; works on the computer too.

- **Permissions**: `terminals` (read the terminals open in VS Code and type in them (from a phone: agreed on the computer first)).
- **Where**: **Terminals** in Home, quick actions.
- **Files**: [plugins/terminals](plugins/terminals) · [README](plugins/terminals/README.md)

<details><summary>Commands</summary>

- `open` **Terminals**: The terminals open in VS Code, a tab each.

</details>

<a id="vault-cloud"></a>
### Vault to hosting platforms (`vault-cloud` 1.0.0)

Sends the values of the vault to hosting platforms: Supabase, Cloudflare Workers and Pages, Vercel, Netlify, Render, Fly.io, Railway, Doppler, Heroku through their APIs, Expo (EAS) through its CLI, installed if missing. Adds a destination next to Publish in the Vault screen.

- **Permissions**: `network` (reach the network), `vault` (read values of the vault (asked each time)), `secrets` (keep its own secrets in VS Code), `process` (run programs and open terminals).
- **Where**: **Hosting platform…** in Vault, next to Publish.
- **Files**: [plugins/vault-cloud](plugins/vault-cloud) · [README](plugins/vault-cloud/README.md)

<details><summary>Commands</summary>

- `export` **Send the vault to a platform**: The values of one repository and one environment, after your confirmation.
- `configure` **Configure a platform for a repository**: Ids of the project and token (the token stays in VS Code).
- `platforms` **Platforms and their state**: Which tokens are kept, which CLI is used.

</details>

<a id="vault-drift"></a>
### Vault and forge (`vault-drift` 5.0.0)

Brings the forge of a repository, GitHub, GitLab, Gitea or Forgejo, to what the template of the vault says: which secrets and variables, for whom, where each one goes (repository, environments, both, organization, or the vault only) and the exceptions. The vault gives the values. One repository at a time, chosen in a list; a line per key with its state at each place. One button sends what is missing or different and deletes what is out of place or unknown; another rebuilds everything. Nothing is guessed: neither the pipelines nor the code are read.

- **Permissions**: `vault` (read values of the vault (asked each time)), `forge` (use the forge of the fleet: names of the CI secrets and variables, publishing from the vault and deleting (asked each time), CI runs).
- **Where**: **Vault and forge** in Vault, next to Publish; **Vault and forge** in Home, quick actions.
- **Files**: [plugins/vault-drift](plugins/vault-drift) · [README](plugins/vault-drift/README.md)

<details><summary>Commands</summary>

- `check` **Vault and forge**: One repository, chosen in a list: what the template says, what the vault has, what the forge holds.
- `apply` **Bring to the template**: What is missing or different sent from the vault, what is out of place or unknown deleted; the exceptions stay.
- `reset` **Rebuild everything**: Everything on the forge but the exceptions deleted, then sent again from the vault.

</details>

<a id="vault-rotate"></a>
### Rolled keys (`vault-rotate` 1.0.2)

Brings keys rolled on their provider back into the vault: a table of mappings (corral.vault-rotation.json, no value) says where each key comes from (Supabase, an https JSON address, a command); a check compares them with the vault and offers to update what changed.

- **Permissions**: `files` (read and write files of the workspace), `vault` (read values of the vault (asked each time)), `network` (reach the network), `secrets` (keep its own secrets in VS Code), `process` (run programs and open terminals).
- **Where**: **Rolled keys** in Vault, next to Publish; **Rolled keys** in Home, quick actions.
- **Files**: [plugins/vault-rotate](plugins/vault-rotate) · [README](plugins/vault-rotate/README.md)

<details><summary>Commands</summary>

- `check` **Rolled keys**: Every source read and compared with the vault: up to date, rolled, not in the vault yet.

</details>

<a id="vault-targets"></a>
### Vault destinations (`vault-targets` 1.0.1)

Sends the values of the vault elsewhere than the forge: OpenBao or HashiCorp Vault (KV v2), Infisical, Woodpecker CI, Coolify. Adds a button next to Publish in the Vault screen.

- **Permissions**: `network` (reach the network), `vault` (read values of the vault (asked each time)), `secrets` (keep its own secrets in VS Code).
- **Where**: **Other destination…** in Vault, next to Publish.
- **Files**: [plugins/vault-targets](plugins/vault-targets) · [README](plugins/vault-targets/README.md)

<details><summary>Commands</summary>

- `export` **Send the vault to a destination**: The values of one repository and one environment, after your confirmation.
- `configure` **Configure a destination**: Address, project and token (the token stays in VS Code).
- `targets` **Destinations and their settings**: What is configured, without the tokens.

</details>

<a id="vault-template"></a>
### Vault template (`vault-template` 1.5.0)

Every key each repository needs, per environment, in a template without values (corral.vault-template.json in the starter): scanned from the fleet, with where to find each key, then added to the vault as keys to fill without ever replacing a value.

- **Permissions**: `files` (read and write files of the workspace), `vault` (read values of the vault (asked each time)).
- **Where**: **Vault template** in Vault, next to Publish; **Vault template** in Home, quick actions.
- **Files**: [plugins/vault-template](plugins/vault-template) · [README](plugins/vault-template/README.md)

<details><summary>Commands</summary>

- `open` **Vault template**: The template beside the vault: filled, to fill, not in the vault.
- `scan` **Scan the fleet**: Reads ENVIRONMENT.md and ci/ci.yml of each repository and completes the template (never removes a line).
- `sync` **Add the template to the vault**: Every key of the template not in the vault yet, as a key to fill (no value).

</details>

<a id="work-accounts"></a>
### Work Accounts (`work-accounts` 1.1.0)

Multi-forge work profiles with verified credentials, explicit API switching, access and quota checks and repository-local Git identities.

- **Permissions**: `accounts` (manage authenticated workspace work accounts and local Git identity (confirmed)).
- **Where**: **Work Accounts** in Repositories, toolbar menu; **Work Accounts** in Tools of a repository; **Work Accounts** in Home, quick actions.
- **Files**: [plugins/work-accounts](plugins/work-accounts) · [README](plugins/work-accounts/README.md)

<details><summary>Commands</summary>

- `open` **Open Work Accounts**: Multi-forge work profiles with verified credentials, explicit API switching, access and quota checks and repository-local Git identities.

</details>

<a id="workflow-files"></a>
### Workflow files (`workflow-files` 1.0.0)

The workflow files of a repository beside what its forge has registered: the files of the default branch, those the forge does not read, and the workflows whose file is gone but that stay listed because of their runs. Deletes files (pull request, or commit on the default branch) and the runs that go with them, one by one or by selection. GitHub, GitLab, Gitea and Forgejo. Each deletion is confirmed with the exact list; a run in progress is never deleted.

- **Permissions**: `process` (run programs and open terminals), `forge` (use the forge of the fleet: names of the CI secrets and variables, publishing from the vault and deleting (asked each time), CI runs).
- **Where**: **Workflow files** in Pipelines of a repository, contract tab.
- **Files**: [plugins/workflow-files](plugins/workflow-files) · [README](plugins/workflow-files/README.md)

<details><summary>Commands</summary>

- `files` **Workflow files**: The files, what the forge has registered, their runs, and what to delete.

</details>

<a id="workflow-runs"></a>
### Runs on the forge (`workflow-runs` 1.1.1)

The runs of the pipelines on the forge, beside the pipelines of Corral: a table of the runs of a repository (result, workflow, branch, event, duration) to filter, rerun (or rerun only the failed jobs), cancel and delete, one by one or by selection; a bulk cleanup of the failed, cancelled or old runs, for one repository or the whole fleet; the workflows to run, enable or disable. Through Corral's forge client: GitHub, GitLab, Gitea and Forgejo, with the token of Corral; with an older Corral, gh and glab. A run in progress is never deleted.

- **Permissions**: `process` (run programs and open terminals), `forge` (use the forge of the fleet: names of the CI secrets and variables, publishing from the vault and deleting (asked each time), CI runs).
- **Where**: **Runs on the forge** in Pipelines of a repository, contract tab; **Runs on the forge** in Tools of a repository; **Runs on the forge** in Repositories, toolbar menu.
- **Files**: [plugins/workflow-runs](plugins/workflow-runs) · [README](plugins/workflow-runs/README.md)

<details><summary>Commands</summary>

- `runs` **Runs on the forge**: The runs of the pipelines of a repository: filter, rerun, cancel, delete, clean up in bulk.
- `fleet` **Runs of the fleet**: The last run, the failures and the runs in progress of each repository, and a bulk cleanup across repositories.
- `cleanup` **Clean up the runs**: Deletes the finished runs that failed, were cancelled, or are older than N days (the last run of each workflow is kept). Runs in progress are never deleted.
- `workflows` **Workflows**: The workflows of a repository: run, enable, disable.

</details>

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

| Slot | Where | Arguments received |
|---|---|---|
| `vault.publish` | Vault, next to Publish | repo, env |
| `fleet` | Repositories, toolbar menu | names (the selected repositories) |
| `repo.tools` | Tools of a repository | repo |
| `repo.ci` | Pipelines of a repository, contract tab | repo |
| `repo.runners` | Pipelines of a repository, Runners tab | repo |
| `branches.commit` | Branches, graph: menu of a commit | repo, sha, ref |
| `branches.ref` | Branches, graph: menu of a branch | repo, ref |
| `branches.drop` | Branches, graph: a branch dropped on another one | repo, source, target |
| `docs` | Documents, toolbar | repo, version |
| `releases` | Versions, header | repo, tag |
| `security` | Security of a repository, Protection card | repo |
| `home` | Home, quick actions | none |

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

| Call | Permission | Role |
|---|---|---|
| `corral.out(text, tone)` | none | a line in the output (tone: ok, info, warn, bad, dim) |
| `corral.fleet()` | none | the repositories of repos.txt: [{ name, dir, cloned, enabled }] |
| `corral.env(key)` | none | a setting of corral.env (never a secret) |
| `corral.os` | none | { platform, arch, release } |
| `corral.language` | none | fr or en: the language of Corral (4.2) |
| `corral.pick(items, options), corral.input(prompt), corral.confirm(message)` | none | ask something in VS Code |
| `corral.storage.get(key), corral.storage.set(key, value)` | none | the small state of the plugin (kept between runs) |
| `corral.exec(program, args, { cwd, input, timeout })` | `process` | run a program (no shell); a secret value goes through input |
| `corral.terminal(name, lines, { window })` | `process` | show commands in a VS Code terminal; window: true opens it in a floating window of its own (a log to watch) |
| `corral.fetchJson(url), corral.fetchRaw(url, init)` | `network` | call an API |
| `corral.readFile(path), corral.list(dir), corral.writeFile(path, text)` | `files` | read and write in the starter folder or a repository |
| `corral.page(file)` | `files` | a Markdown file to show as a page: { text, images, modified } (4.2) |
| `corral.terminals.list(), text(id), screen(id), type(id, text), key(id, key), create({ name, cwd }), show(id), close(id)` | `terminals` | the terminals open in VS Code (4.2) |
| `corral.ci(repo), corral.ciRender(repo, model), corral.ciWrite(repo, model)` | `files` | read, preview and write ci/ci.yml of a repository |
| `corral.ecosystem(), corral.release(repo)` | `files` | the map of the ecosystem (repos.deps.txt) and what a repository would release |
| `corral.run(line)` | `corral` | run a corral command |
| `corral.connector(id, action, args)` | `connectors` | a connector of the fleet (Slack, Matrix…) |
| `corral.vault.resolve(repo, env, purpose), corral.vault.plan(repo, env), corral.vault.keys(repo)` | `vault` | the values of the vault, after the user agrees |
| `corral.vault.inventory(), corral.vault.declare(entries)` | `vault` | names only (with what is still to fill), and keys to fill without a value (a value already there is never replaced) |
| `corral.vault.fill(entries)` | `vault` | values typed in a form, or copied inside the vault (from), written only where the vault has none |
| `corral.vault.targets(repo, env), corral.vault.compare(entries)` | `vault` | where Publish sends each key (names only), and values read elsewhere compared with the vault (same, different, absent; no value back) |
| `corral.vault.update(entries)` | `vault` | replace values that changed on their provider, after a confirmation naming each key |
| `corral.secrets.get(key), corral.secrets.set(key, value)` | `secrets` | the secrets of the plugin, kept by VS Code |
| `corral.accounts.list(repo), add(repo), select(repo,id), rotate(id), remove(id), check(repo,id), git(repo,id,operation)` | `accounts` | host-mediated profiles, authentication and local Git; tokens never leave the host |
| `corral.organization.overview(repo,names,refresh), team(repo,id), change(repo,change)` | `organization` | bounded membership and visible work inventory, confirmed membership changes |

### Permissions

| Permission | What it allows |
|---|---|
| `process` | run programs and open terminals |
| `network` | reach the network |
| `files` | read and write files of the workspace |
| `corral` | run corral commands |
| `connectors` | use the connectors of the fleet |
| `vault` | read values of the vault (asked each time) |
| `forge` | use the forge of the fleet: names of the CI secrets and variables, publishing from the vault and deleting (asked each time), CI runs |
| `secrets` | keep its own secrets in VS Code |
| `accounts` | manage authenticated workspace work accounts and local Git identity (confirmed) |
| `organization` | read organization members and visible work; change memberships after confirmation |
| `terminals` | read the terminals open in VS Code and type in them (from a phone: agreed on the computer first) |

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

<!-- corral:plugins -->
| Plugin | Name | Version | Permissions | What it does |
|---|---|---|---|---|
| `branch-ops` | Branch operations | 1.0.0 | process | Git operations on the graph of the branches: from the menu of a commit or a branch (switch, new branch, merge, rebase, cherry-pick, revert, tag, publish, delete) and by dragging a branch onto another one to merge it. Every operation is described and confirmed; a conflict stops it, nothing is forced. |
| `ci-graph` | Pipeline graph | 1.4.0 | files | Shows ci/ci.yml of a repository as a graph of nodes and wires, and edits it: change how a step runs, choose a sub-workflow of the registry and fill its inputs, add or remove steps, move a step to another track or lane, add a track. Corral checks the result and shows the change before it writes ci/ci.yml; positions of the nodes are kept. |
| `devenv` | Work environments | 1.1.0 | process, network, files | Checks and installs what a kind of project needs on this computer (Node, React Native, Python, Java, C and C++, Go, Rust, .NET, PHP, Ruby, Flutter, Docker…), for the system detected, with the latest versions. |
| `env-matrix` | Environments | 1.1.0 | files, vault | A grid repository × environment × key: what each repository needs (ENVIRONMENT.md and the keys its workflows read) beside what the vault holds. A red cell is a key a deployment to staging or prod would miss; fill it or declare it from the grid. |
| `env-switch` | Staging or production | 1.1.0 | files, vault, corral | Runs the scripts of a repository against the development, staging or production values of the vault, in one click: the same code, plugged into the chosen database. |
| `forge-settings` | Forge settings | 1.2.0 | process | Checks and applies the settings of the forge that Corral's conformity does not see in the files: a ruleset on the default branch (pull request and approvals), protected version tags, Dependabot alerts and security updates, secret scanning and push protection, private vulnerability reporting, a read-only workflow token that may open pull requests, merge settings, wiki, description and topics. From the Protection card of the Security screen for one repository, or for the whole fleet; each change is confirmed. GitHub through gh, GitLab through glab. |
| `git-studio` | Git Studio | 1.0.0 | process, corral | A repository-scoped Git workspace with filtered fleet operations, staging, colored patch previews, branches, history, stashes, tags, reflog recovery, bisect and guarded synchronization. |
| `github-forge` | GitHub forge | 1.5.0 | process, vault, forge | Publishes only CI-referenced vault keys using Corral's rate-limited GitHub client, with explicit manual overrides via gh. Complete inventories, filtered selection and safe cleanup. |
| `models` | Models | 2.1.0 | files, process, network, vault, forge | A laboratory for the models a repository trains: create a model from an open base, set everything in its sheet, number its versions apart from the releases of the project, train it where you want (the runner of the pipelines, a server of yours over SSH, Google Colab, Kaggle), compare what was published. The repositories that train models are found by themselves. Each place is connected once; the connections go into the vault, then to the forge. |
| `organization-studio` | Organization Studio | 1.0.0 | organization | Multi-forge organization and group members, teams, visible assigned work and pull or merge requests, with confirmed membership management. |
| `oss-tools` | Open source tools | 1.0.0 | network, secrets | Reads the open source tools of the team for the repositories of the fleet: open errors (GlitchTip or Sentry), availability (Uptime Kuma status page), quality gate (SonarQube), last pipeline (Woodpecker CI). Declares a release in GlitchTip or Sentry. |
| `project-pages` | Project pages | 1.0.0 | files | The Markdown documents at the root of a project (README, SETUP, CONTRIBUTING…) as pages, a tab each: images, tables, diagrams, links from one page to another. |
| `release-flow` | Release flow of the ecosystem | 2.2.2 | process, files, vault, corral, forge | The releases of the ecosystem in one click: the variables and secrets of each repository checked, what the forge lacks sent from the vault, what the vault lacks asked once; then each repository released as soon as what it needs is delivered, several at once, on the local runners woken up when the pipelines go to them. |
| `release-graph` | Versions graph | 1.0.0 | process | The versions of a repository as a graph: one lane per channel (stable, rc, beta, alpha), a wire to the next version and from a prerelease to the stable version it became; a click shows the date, the author and the commits since the version before. |
| `runners` | CI runners | 1.18.0 | process, network, files | The switch between GitHub's hosted runners and your own machines for the private repositories (default), all of them or each one (the variable CORRAL_RUNS_ON the pipelines read), the runners online, what each one runs and the jobs that wait, and the official runner installed and registered on this computer. |
| `terminals` | Terminals | 1.0.0 | terminals | The terminals open in VS Code, a tab each: read what they write as it comes, type commands, answer a program, stop it. Made for the phone linked to this computer; works on the computer too. |
| `vault-cloud` | Vault to hosting platforms | 1.0.0 | network, vault, secrets, process | Sends the values of the vault to hosting platforms: Supabase, Cloudflare Workers and Pages, Vercel, Netlify, Render, Fly.io, Railway, Doppler, Heroku through their APIs, Expo (EAS) through its CLI, installed if missing. Adds a destination next to Publish in the Vault screen. |
| `vault-drift` | Vault and forge | 5.0.0 | vault, forge | Brings the forge of a repository, GitHub, GitLab, Gitea or Forgejo, to what the template of the vault says: which secrets and variables, for whom, where each one goes (repository, environments, both, organization, or the vault only) and the exceptions. The vault gives the values. One repository at a time, chosen in a list; a line per key with its state at each place. One button sends what is missing or different and deletes what is out of place or unknown; another rebuilds everything. Nothing is guessed: neither the pipelines nor the code are read. |
| `vault-rotate` | Rolled keys | 1.0.2 | files, vault, network, secrets, process | Brings keys rolled on their provider back into the vault: a table of mappings (corral.vault-rotation.json, no value) says where each key comes from (Supabase, an https JSON address, a command); a check compares them with the vault and offers to update what changed. |
| `vault-targets` | Vault destinations | 1.0.1 | network, vault, secrets | Sends the values of the vault elsewhere than the forge: OpenBao or HashiCorp Vault (KV v2), Infisical, Woodpecker CI, Coolify. Adds a button next to Publish in the Vault screen. |
| `vault-template` | Vault template | 1.5.0 | files, vault | Every key each repository needs, per environment, in a template without values (corral.vault-template.json in the starter): scanned from the fleet, with where to find each key, then added to the vault as keys to fill without ever replacing a value. |
| `work-accounts` | Work Accounts | 1.1.0 | accounts | Multi-forge work profiles with verified credentials, explicit API switching, access and quota checks and repository-local Git identities. |
| `workflow-files` | Workflow files | 1.0.0 | process, forge | The workflow files of a repository beside what its forge has registered: the files of the default branch, those the forge does not read, and the workflows whose file is gone but that stay listed because of their runs. Deletes files (pull request, or commit on the default branch) and the runs that go with them, one by one or by selection. GitHub, GitLab, Gitea and Forgejo. Each deletion is confirmed with the exact list; a run in progress is never deleted. |
| `workflow-runs` | Runs on the forge | 1.1.1 | process, forge | The runs of the pipelines on the forge, beside the pipelines of Corral: a table of the runs of a repository (result, workflow, branch, event, duration) to filter, rerun (or rerun only the failed jobs), cancel and delete, one by one or by selection; a bulk cleanup of the failed, cancelled or old runs, for one repository or the whole fleet; the workflows to run, enable or disable. Through Corral's forge client: GitHub, GitLab, Gitea and Forgejo, with the token of Corral; with an older Corral, gh and glab. A run in progress is never deleted. |
<!-- /corral:plugins -->

</details>
