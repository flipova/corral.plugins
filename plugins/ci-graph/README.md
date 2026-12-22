# Pipeline graph

Shows `ci/ci.yml` of a repository as a graph of nodes and wires, in the spirit of Node-RED: the trigger, each track (they run one after the other), the parallel lanes of a track, every step in its order, the security job next to the checks and the delivery that waits for both.

- Drag a node to move it, drag the background to pan, the wheel zooms.
- A click on a node shows how the step runs (command, script or sub-workflow) and whether it blocks.
- Skipped steps are dashed.

The plugin only reads: `ci/ci.yml` is parsed and checked by Corral (`corral.ci(repo)`, permission `files`). To change the pipeline, edit `ci/ci.yml` and generate it again.
