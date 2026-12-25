# Pipeline graph

Shows `ci/ci.yml` of a repository as a graph of nodes and wires, and edits it. The order is the one of the generated pipeline: the trigger, the checks of each track (one track after the other, the lanes of a track side by side), the security job, then on a tag the deliveries, then the documentation.

- Drag a node to move it, drag the background to pan, the wheel zooms.
- A click on a node shows how the step runs (command, script or sub-workflow), whether it blocks, and lets you change it; a click on the title of a track or a lane adds a step.
- Skipped steps are dashed.
- A contract with a problem is still drawn: the step that Corral does not know, or that is written wrong, carries a ⚠ and says what is wrong; the others stay readable. Nothing is written while a problem remains.

`ci/ci.yml` is read, checked and written by Corral (permission `files`); it shows the change and asks before writing. Generate the pipeline afterwards.
