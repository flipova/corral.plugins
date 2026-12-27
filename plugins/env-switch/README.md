# env-switch

Staging or production, in one click: the scripts of a repository, each runnable against the development, staging or production values of the vault, or those of any other environment it has (`CORRAL_ENVIRONMENTS`). A production one, `eu=production-eu` included, asks first.

| Command | What it does |
|---|---|
| Staging or production | a table of the scripts of package.json, with a button per environment that has values in the vault |
| Run a script on an environment | opens a VS Code terminal with the variables of the environment injected (`corral vault run`), then `npm run <script>` |

- **Where**: screen of a repository, at the top (Staging or production).
- **Permissions**: files (package.json), vault (key names, to know which environments are filled), corral (`vault run`).
- **Which scripts**: `"corral": { "envScripts": ["start", "web"] }` in package.json, otherwise every script except the checks (test, lint, format, typecheck, check).

Production asks first. Nothing is written in the repository: the values only live in the terminal that runs the script.
