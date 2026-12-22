# corral.plugins
Plugins for Corral

<!-- written by corral plugin publish: the text outside the two markers is yours -->
<!-- corral:plugins -->
| Plugin | Name | Version | Permissions | What it does |
|---|---|---|---|---|
| `ci-graph` | Pipeline graph | 1.0.0 | files | Shows ci/ci.yml of a repository as a graph of nodes and wires: the trigger, the tracks and their parallel lanes, each step, the security job and the delivery. Nodes can be moved, a click shows how the step runs. |
| `devenv` | Work environments | 1.0.0 | process, network, files | Checks and installs what a kind of project needs on this computer (Node, React Native, Python, Java, C and C++, Go, Rust, .NET, PHP, Ruby, Flutter, Docker…), for the system detected, with the latest versions. |
| `vault-targets` | Vault destinations | 1.0.0 | network, vault, secrets | Sends the values of the vault elsewhere than the forge: OpenBao or HashiCorp Vault (KV v2), Infisical, Woodpecker CI, Coolify. Adds a button next to Publish in the Vault screen. |
<!-- /corral:plugins -->
