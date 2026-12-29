[![Translate](https://img.shields.io/badge/translate-this_page-555?style=flat-square&logo=googletranslate&logoColor=white)](https://translate.google.com/translate?sl=auto&u=https%3A%2F%2Fgithub.com%2Fflipova%2Fcorral.plugins%2Fblob%2Fmain%2FENVIRONMENT.md)

# Environment

The values live in the encrypted Corral vault (`corral.vault`), never in this repository.
Run with them: `corral vault run --env dev --repo corral.plugins -- <command>`.

Environments: dev, staging, prod. A key scoped to *this repo* wins over a *shared* one of the same name.

| Key | Scope | Environments | Kind |
|---|---|---|---|
| `CLOUDFLARE_ACCOUNT_ID` | shared | dev, staging, prod | plain |
| `CLOUDFLARE_API_TOKEN` | shared | staging, prod | **secret** |
| `CORRAL_PACKAGES_TOKEN` | shared | staging, prod | **secret** |
| `DEEPL_API_KEY` | shared | dev | **secret** |
| `KEY_AUTH_GENERAL` | shared | dev, staging, prod | **secret** |
| `LLM_API_KEY` | shared | staging, prod | **secret** |
| `ORG_READ_TOKEN` | shared | dev, staging, prod | **secret** |
