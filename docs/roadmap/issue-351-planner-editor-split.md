# Planner and editor comparison

This opt-in benchmark compares one coder call with a quality-model plan followed by a call to the same coder. Both arms get the same historical task and source files. The split arm also gets the generated plan. The benchmark checks each unified diff with Git from the matching base commit in a detached worktree. It leaves the diff unapplied and runs no generated code.

## Run a comparison

Use a checkout with the base commits for the chosen fixed self-work cases under `node-bot/bench/cases`. Choose cases with existing source files and context that fits both models. First check the input without contacting either model.

```sh
cd node-bot
node bench/planner-editor-bench.js --check --case 921-whisper-keeps-writing-my-wake
```

Start two local OpenAI-compatible endpoints, or use one that serves both named models. Keep the model versions, inference settings, and workload fixed. Use the same case list for all repeats and choose it before seeing the results. Run the comparison and save its report.

```sh
node bench/planner-editor-bench.js \
  --case 921-whisper-keeps-writing-my-wake --repeat 6 \
  --coder-url http://127.0.0.1:8097/v1 --coder-model coding-model \
  --planner-url http://127.0.0.1:8098/v1 --planner-model quality-model \
  > planner-editor-results.json
```

The model names and ports are examples. The runner alternates which arm goes first for each case across repeats. Latency includes the model calls, including plan generation and handoff. Individual elapsed times also include the Git check. Timeouts, errors, and invalid diffs count against the apply success rate.

## Decide whether to adopt it

Compare paired apply outcomes and latency before reviewing the plans and diffs. Git patch IDs ignore hunk line numbers and whitespace when comparing applicable patches. Different patch IDs and word overlap can guide review. Read the actual diffs to judge whether the plan contributed a useful change. A patch that applies can still behave incorrectly.

Record the cases, model versions, repeat count, apply rates, paired latency, and examples of where the plan helped or hurt. Adopt the split only if repeated results show a reliable improvement that justifies its latency. If the split fails that test, record the numbers and retain the single-model default.
