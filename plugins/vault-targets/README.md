# Vault destinations

A built-in Corral plugin that sends the values of the vault elsewhere than the forge, from a button next to **Publish** in the Vault screen (or `corral plugin run vault-targets export --repo api --env prod --target openbao`).

| Destination | What is written |
|---|---|
| OpenBao / HashiCorp Vault | one KV v2 secret per repository and environment (`corral/{repo}/{env}` by default) |
| Infisical | one secret per key, in the environment of the same name (dev, staging, prod…) of the project |
| Woodpecker CI | one repository secret per key (prefixed with the environment, except dev) |
| Coolify | the environment variables of an application |

The settings of a destination are asked the first time (and with "Configure a destination"); its token stays in the secret storage of VS Code. The values leave the vault only after you agree, each time.
