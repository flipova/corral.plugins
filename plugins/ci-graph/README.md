# Pipeline graph

Shows `ci/ci.yml` of a repository as a graph of nodes and wires, and edits it. The order is the one of the generated pipeline: the trigger, the checks of each track (one track after the other, the lanes of a track side by side), the security job, then on a tag the deliveries, then the documentation.

- Jobs read from left to right, then on the next row; the lanes of a track are stacked. No link crosses another or runs over a step.
- A click on a step, a job or a link lights it with what it touches and says what comes before and after; `F` (or a double click) brings it close, `0` shows everything, Esc lets go.
- **check**, **security**, **delivery**, **docs** at the top show one zone alone; `/` finds a step by its name, its command or its job.
- A job folds into one card, the skipped steps can be hidden, the arrow keys go from step to step, the wheel zooms, the background pans.
- A click on a step also lets you change it; a click on the title of a track or a lane adds a step; a check dragged into another job moves there.
- Skipped steps are dashed.
- A contract with a problem is still drawn: the step that Corral does not know, or that is written wrong, carries a ⚠ and says what is wrong; the others stay readable. Nothing is written while a problem remains.

`ci/ci.yml` is read, checked and written by Corral (permission `files`); it shows the change and asks before writing. Generate the pipeline afterwards.
