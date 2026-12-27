# vault-drift

**Vault and forge**: the forge of a repository holds exactly what the template of the vault says.

| Who | Says |
|---|---|
| `corral.vault-template.json` (starter folder) | which keys a repository has, where each one goes, the exceptions |
| the vault | the values |
| the forge (GitHub, GitLab, Gitea, Forgejo) | gets exactly that |

Nothing is guessed: neither the pipelines nor the code are read. It needs a Corral that follows the template (more recent
than 4.1.3), which **Publish** of the Vault screen then follows too.

## The template

```json
{
  "keep": { "CORRAL_RUNS_ON": "the machines of the pipelines", "*_VERSION": "version of a tool" },
  "shared": {
    "ORG_READ_TOKEN": { "envs": ["staging", "prod"], "secret": true, "place": "repository", "from": "prod", "repos": ["site", "app"], "dependabot": ["site"] }
  },
  "repos": {
    "site": {
      "API_URL": { "envs": ["staging", "prod"], "place": "both", "from": "staging" },
      "DEPLOY_TOKEN": { "envs": ["staging", "prod"], "secret": true, "place": "environment" },
      "LOCAL_KEY": { "envs": ["dev"], "place": "vault" }
    }
  }
}
```

| Field | Meaning |
|---|---|
| `place` | `repository` one value every job reads; `environment` one per environment, for the deliveries; `both`; `organization` one value for the repositories that share it (the repository while the plan of the forge does not allow it); `vault` never on the forge |
| `from` | the environment whose value the repository gets, when they differ |
| `envs` | the environments that need it (`dev` never goes to a forge) |
| `repos` | of a shared key: the repositories that receive it; all of them without it |
| `dependabot` | Dependabot gets it too: `true`, or the list of the repositories |
| `optional` | nothing to say when it has no value |
| `keep` | the exceptions, a name or `NAME_*`, with why: never sent nor deleted, in any repository |

A template that gives no place yet: **Write the places** fills them once, from what the pipelines of the cloned repositories
read. Read the file afterwards: from then on it decides.

## The table

A repository is chosen in the list at the top; the others are not read. One line per key, one column per place:

| State | Meaning |
|---|---|
| in place | there. For a variable, with the value of the vault; a secret cannot be read back |
| missing, other value | sent by **Bring to the template** |
| no value | the vault has none: **Fill** it. The forge is left as it is meanwhile |
| to choose | one place, several values: **Choose the value** |
| to delete | out of place, or a key the template does not name |
| exception | left alone |

## The two buttons

- **Bring to the template** sends what is missing or different, sends the secrets again (a forge does not let them be compared),
  then deletes what is out of place or not in the template. One confirmation names everything, and says which values are
  nowhere else. A copy is deleted only once its key is where it belongs. **Bring the selection** does it for the ticked keys,
  the button of a line for one.
- **Rebuild everything** deletes everything but the exceptions, then sends it again from the vault. Corral asks for the name of
  the repository. What has no value in the vault is not deleted. A pipeline that starts meanwhile can fail.

A key to keep: **Add to the template** (a variable brings its value into the vault), or **Add to the exceptions**. The organization is
never cleaned from here, and nothing is changed when the forge was not read completely.

## Read once

What the forge said is kept ten minutes, and read again as soon as Corral changes one of its keys. **Read again** asks it now.

- **Where**: Vault screen, next to Publish (the repository shown); Home.
- **Permissions**: vault (names, places, writing after a confirmation), forge (names and dates of the CI keys, changes through Corral). No value reaches the plugin.
