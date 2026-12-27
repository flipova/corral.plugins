# models

The models of your repositories, from the sheet of their settings to the Hub: Home, Pipelines and Tools of a repository.

- **One line per model**: a sheet in `configs/` (`with: { sheets: … }` of the step `train`), its version, what it starts
  from, its last training with a link to the run.
- **Train**: where, how long, and what to do then: show the measures, publish it private, or open to everyone. The checks of
  the pipeline run first, then the training. The answers of the model are in the summary of the run: read them.
- **Connect** a place once:

| Place | What it is | To connect |
|---|---|---|
| the runner | the machine of the pipelines. `CORRAL_TRAIN_RUNS_ON` sends the trainings to another runner, one with a graphics card | nothing |
| your server | any Linux with Python and SSH. The committed files are copied, the training goes on even if the job ends, the next start brings the model back | the machine: a key is made for this alone, the fingerprint is shown, a terminal puts the key on the server, then it is tried |
| Google Colab | a graphics card lent by Google, driven by its own command line | the page of Google opens, you paste the code it shows. Asked for: your e-mail and Colab, neither Drive nor Cloud |
| Kaggle | a graphics card lent for some hours a week | the user name and an API token; the account needs a verified phone number |

The connections go into the vault (environment prod, the repository), then to the forge, each time with a question of Corral.
No secret leaves the runner: the other machines get the committed files only, and the runner publishes the model.

It needs `ci/lib/model-train` in the pipeline (step `train` of `ci/ci.yml`), so a Corral more recent than 4.1.2. To disconnect:
remove the keys from the vault and the forge (*Vault and forge*), and the line ending with `corral-training` from
`~/.ssh/authorized_keys` of the server; for Colab, myaccount.google.com, *Third-party apps*.
