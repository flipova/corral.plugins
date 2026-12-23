# vault-template

Every key each repository needs, per environment, in one template without values: `corral.vault-template.json` in the starter folder, versioned with it.

| Command | What it does |
|---|---|
| Vault template | the template beside the vault: each key, its scope (shared or a repository), its environments, whether it is filled, to fill or not in the vault, and where to find it |
| Scan the fleet | reads `ENVIRONMENT.md` and `ci/ci.yml` of each cloned repository and adds what is missing to the template, with a note and a link per key; never removes a line |
| Fill (on each line) | a form with one field per environment (hidden for a secret): a value is written where the vault has none, an empty field adds the key as "to fill", to fill later; a value already in the vault is kept |
| Add the template to the vault | declares every key of the template that the vault lacks as a key to fill: no value, and a value already there is never replaced |

- **Where**: Vault screen, next to Publish; Home.
- **Permissions**: files (the template, the repositories), vault (key names, and keys to fill without values).
- **Shared keys**: one value for the organization (Cloudflare, the tokens of the organization, DeepL) goes to `shared`; every other key to its repository.
- **Links**: `sources.json` (exact name, or a rule like `*_SUPABASE_URL`).

The values are typed in the form of each line, or later in the Vault screen of Corral, where each key to fill shows its note and a link to the page where it is created (the link button of a line opens it in the browser).
