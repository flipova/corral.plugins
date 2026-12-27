# models

The laboratory of the models your repositories train: create one, set it, number its versions, train it where you want,
compare what was published. Home, Pipelines and Tools of a repository.

The repositories that train models are found by themselves (those whose `ci/ci.yml` uses `ci/lib/model-train`): nothing to
choose one by one.

- **Models**: one line per sheet (`configs/`, or `with: { sheets: … }` of the step `train`), its version, what it starts
  from, its last training with a link to the run.
  - **New model**: a complete sheet, with the settings of one you have. Its base is checked on Hugging Face: exact revision,
    licence, size, and the memory it asks to learn. A base that reads pictures is marked as such, and a part of its
    exercises become pictures (`data.pictures`).
  - **Settings**: every setting of the sheet with what it does; **Tune** gathers those that matter most. The file keeps its
    comments and its order.
  - **New version**: what changes decides the number (below).
  - **Send**: commits the changed sheets alone and sends them on a branch (`model/<name>`). A training reads what is on the
    forge, so a sheet that is only on this computer is refused, not trained from an older copy.
  - **Train**: where, how long, then show the measures, publish it private, or open to everyone. The checks run first. The
    answers of the model are in the summary of the run: read them.
- **Versions**: every published version, its measures side by side, its state (preview, stable, retired).
- **Machines**: the places, connected once.

| Place | What it is | To connect |
|---|---|---|
| the runner | the machine of the pipelines. `CORRAL_TRAIN_RUNS_ON` sends the trainings to another runner, one with a graphics card | nothing |
| your server | any Linux with Python and SSH. The committed files are copied, the training goes on even if the job ends, the next start brings the model back | the machine: a key is made for this alone, the fingerprint is shown, a terminal puts the key on the server, then it is tried |
| Google Colab | a graphics card lent by Google, driven by its own command line | the page of Google opens, you paste the code it shows; the field waits while you are in the browser. Asked for: your e-mail and Colab, neither Drive nor Cloud |
| Kaggle | a graphics card lent for some hours a week | the user name and an API token; the account needs a verified phone number |

The connections go into the vault (environment prod, the repository), then to the forge, each time with a question of Corral.
No secret leaves the runner: the other machines get the committed files only, and the runner publishes the model.

## Two numberings that never meet

| | The model | The project (its API, its site) |
|---|---|---|
| Written in | its sheet, `family.json`, the tags of its page on the Hub | the tags of Git, its manifest |
| Moved by | **New version** here | the pipeline, *Release flow* |
| Rule | a correction: 1.0.1, same page; other data or settings: 1.1.0; another base or other tasks: 2.0.0 | the commits since the last release |

The laboratory writes no Git tag and no version of the project. Its commits are `chore(model): …`, which call for no release
(Corral after 4.1.2). A published version never changes: its settings are locked, and publishing it twice is refused.

## Fast on purpose

The sheets come from the disk and are shown at once. What the forge said is kept: the names of the keys for ten minutes, its
address for a day; the trainings are asked again each time, in one call. **Read again** reads everything.

It needs `ci/lib/model-train` in the pipeline, so a Corral from 4.1.3; views that fill in as they load and fields that stay
open need the one after. `family.json` (names, published versions) is optional: at the root of the project or one folder below.
To disconnect: remove the keys from the vault and the forge (*Vault and forge*), and the line ending with `corral-training` from
`~/.ssh/authorized_keys` of the server; for Colab, myaccount.google.com, *Third-party apps*.
