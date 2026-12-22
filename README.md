# corral.plugins
Plugins for Corral

<!-- written by corral plugin publish: the text outside the two markers is yours -->
<!-- corral:plugins -->
| Plugin | Name | Version | Permissions | What it does |
|---|---|---|---|---|
| `branch-ops` | Branch operations | 1.0.0 | process | Git operations on the graph of the branches: from the menu of a commit or a branch (switch, new branch, merge, rebase, cherry-pick, revert, tag, publish, delete) and by dragging a branch onto another one to merge it. Every operation is described and confirmed; a conflict stops it, nothing is forced. |
| `ci-graph` | Pipeline graph | 1.2.0 | files | Shows ci/ci.yml of a repository as a graph of nodes and wires, and edits it: change how a step runs, choose a sub-workflow of the registry and fill its inputs, add or remove steps, move a step to another track or lane, add a track. Corral checks the result and shows the change before it writes ci/ci.yml; positions of the nodes are kept. |
| `devenv` | Work environments | 1.1.0 | process, network, files | Checks and installs what a kind of project needs on this computer (Node, React Native, Python, Java, C and C++, Go, Rust, .NET, PHP, Ruby, Flutter, Docker…), for the system detected, with the latest versions. |
| `github-forge` | GitHub forge | 1.0.0 | process, vault | Publishes the vault (the Publish button of the Vault screen, when this plugin is enabled) to GitHub through the GitHub CLI without mixing the levels: repository (what every job reads, checks and installs included), environment (what only the deliveries read), organization (offered where GitHub allows it), and Dependabot for the secrets its updates need. Lists, changes and deletes the variables and secrets already on GitHub, and cleans up those neither the vault nor the pipeline knows. |
| `oss-tools` | Open source tools | 1.0.0 | network, secrets | Reads the open source tools of the team for the repositories of the fleet: open errors (GlitchTip or Sentry), availability (Uptime Kuma status page), quality gate (SonarQube), last pipeline (Woodpecker CI). Declares a release in GlitchTip or Sentry. |
| `release-graph` | Versions graph | 1.0.0 | process | The versions of a repository as a graph: one lane per channel (stable, rc, beta, alpha), a wire to the next version and from a prerelease to the stable version it became; a click shows the date, the author and the commits since the version before. |
| `vault-cloud` | Vault to hosting platforms | 1.0.0 | network, vault, secrets, process | Sends the values of the vault to hosting platforms: Supabase, Cloudflare Workers and Pages, Vercel, Netlify, Render, Fly.io, Railway, Doppler, Heroku through their APIs, Expo (EAS) through its CLI, installed if missing. Adds a destination next to Publish in the Vault screen. |
| `vault-targets` | Vault destinations | 1.0.0 | network, vault, secrets | Sends the values of the vault elsewhere than the forge: OpenBao or HashiCorp Vault (KV v2), Infisical, Woodpecker CI, Coolify. Adds a button next to Publish in the Vault screen. |
<!-- /corral:plugins -->
