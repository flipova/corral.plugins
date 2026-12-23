# vault-rotate

Keys rolled on their provider, brought back into the vault. A table of mappings, `corral.vault-rotation.json` in the starter folder (no value in it, versioned with the starter), says where each key of the vault comes from.

```json
{
  "sources": { "supabase-prod": { "provider": "supabase", "project": "<project ref>", "env": "prod" } },
  "map": [ { "source": "supabase-prod", "field": "publishable", "scope": "shared", "key": "VITE_SUPABASE_PUBLISHABLE_KEY" } ]
}
```

| Provider | Reads | Fields |
|---|---|---|
| `supabase` | Management API, `GET /v1/projects/{ref}/api-keys?reveal=true` (a personal access token; a fine-grained one needs the read of the API keys and of the secret keys) | `url`, `publishable`, `secret`, `anon`, `service_role`, `publishable:<name>`, `secret:<name>` |
| `http` | an https address answering JSON, the token in a header (`authorization: Bearer …` by default; `header`, `scheme` to change it) | a path in the answer, like `data.key` |
| `command` | a program and its arguments (no shell); the token, if any, on its standard input | empty: the whole output; else a path in its JSON |

| Command | What it does |
|---|---|
| Rolled keys | every mapping: its source read, compared with the vault inside Corral (up to date, rolled, not in the vault yet, source not read) |
| Update the vault | the keys that changed, written into the vault after the confirmation of Corral, which names each key; the old values stay in the backups of the vault |
| Add a source | Supabase, an https address or a command, with its token kept by VS Code; for Supabase, the mappings are suggested next |
| Suggest mappings | the keys of the vault whose name says what they hold (`*_SUPABASE_URL`, `*_PUBLISHABLE_KEY`, `*_ANON_KEY`, `*_SERVICE_ROLE_KEY`, `*_SUPABASE_SECRET_KEY`), in the environment of the source |
| Add a mapping, Remove the mapping | by hand; removing never changes the vault |

- **Where**: Vault screen, next to Publish; Home.
- **After an update**: publish the keys to the forge (Publish in the Vault screen, or the Vault and GitHub plugin to see where).
- **Permissions**: files (the table), vault (comparison and update), network (the sources), secrets (their tokens), process (command sources).
- **Values**: read from the sources only while checking or updating, never shown, never written in the table file.
