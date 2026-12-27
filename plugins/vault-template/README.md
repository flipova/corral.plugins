# vault-template

Every key each repository needs, per environment, in one template without values: `corral.vault-template.json` in the starter folder, versioned with it.

| Command | What it does |
|---|---|
| Vault template | the template laid out as the Vault screen: a tab per scope (shared, each repository, All), a line per key with its kind and one cell per environment: filled, to fill, not in the vault; a click on an open cell fills that environment |
| Scan the fleet | reads `ENVIRONMENT.md` and `ci/ci.yml` of each cloned repository and adds what is missing to the template, with a note and a link per key; never removes a line |
| Fill (on each line) | a form per environment: a value typed (hidden for a secret), or a value copied from another entry of the vault (a list with a search, by repository, then environment, then key; the same key marked); written where the vault has none, an empty field adds the key as "to fill"; a value already in the vault is kept |
| Copy into the selection | for keys repeated across repositories: the selected lines take, environment by environment, the value of one key of the vault; what has a value is kept |
| Add the template to the vault | declares every key of the template that the vault lacks as a key to fill: no value, and a value already there is never replaced |

- **Where**: Vault screen, next to Publish; Home.
- **Filters**: the tabs by scope, and a filter by state (filled, to fill, not in the vault, partly filled); the search, the filters and the scroll stay as they are after an action.
- **Copies**: the value is read and written inside the vault by Corral; the plugin only sees key names.
- **Permissions**: files (the template, the repositories), vault (key names, and keys to fill without values).
- **Shared keys**: one value for the organization (Cloudflare, the tokens of the organization, DeepL) goes to `shared`; every other key to its repository.
- **Where each key goes** (`place`, `from`, `repos`, `keep`): described with *Vault and forge*, which applies it. The scan never changes a place, leaves the exceptions out, and adds a repository to the list of a shared key its contract reads. A new key has no place: *Vault and forge* asks for it.
- **Links**: `sources.json` (exact name, or a rule like `*_SUPABASE_URL`).

The values are typed in the form of each line, or later in the Vault screen of Corral, where each key to fill shows its note and a link to the page where it is created (the link button of a line opens it in the browser).
