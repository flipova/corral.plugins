[![Translate](https://img.shields.io/badge/translate-this_page-555?style=flat-square&logo=googletranslate&logoColor=white)](https://translate.google.com/translate?sl=auto&u=https%3A%2F%2Fgithub.com%2Fflipova%2Fcorral.plugins%2Fblob%2Fmain%2Fplugins%2Fwork-accounts%2FREADME.md)

# Work Accounts

Open from Home, Repositories or Repository tools. Choose your ecosystem namespace or a cloned repository on another configured forge. Add a profile with a personal access token in the masked VS Code prompt. Corral verifies identity with the provider before saving the token in VS Code SecretStorage; no token is returned to the plugin or saved to the starter. Profiles are workspace-local and bound to host, organization, forge kind and exact API base.

Activate one profile for a namespace, or restore the existing primary authentication. This explicitly changes Corral's core forge client; it does not switch external gh/glab/tea processes. The access check shows the authenticated principal, available repository permission information and GitHub core quota when accessible. Rights are granted on the forge, not by Corral. Use least privilege; a token is not an entitlement to bypass any rate limit. No automatic account rotation or retries.

For Git, open the repository's Work Accounts view: set local commit author name/email and credential username, restore the original settings, verify HTTPS authentication, fetch, or push the current branch without force. Authenticated Git operations pass the token through child Git configuration in memory only, never URL, terminal, arguments or stored Git config. HTTPS only; ordinary SSH and external credentials remain independent. Git commands/hooks execute on a trusted local repository. To revoke a token, use the forge settings. Forget only deletes Corral's saved credential.

Requires a Corral host with the accounts API (3.2.16 or later). Configure self-hosted forge types in Corral settings first.
