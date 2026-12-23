# Toolset eval

Gives Claude the same five tasks with different versions of the tool, and counts what happens. It's for [#81](https://github.com/domdomegg/computer-use-mcp/issues/81).

| Shape | What the model gets |
| --- | --- |
| `current` | The `computer` tool as shipped |
| `per-action` | One tool per action, each with only the arguments it uses |
| `hybrid` | `get_screenshot`, and one `input` tool for everything else |
| `no-crosshair` | `current` without the red crosshair or the advice about it |
| `waits` | `current`, but a screenshot waits until a second after the last action |
| `wait-argument` | `current`, but the model can pass `wait_ms` with a screenshot, the idea in [#75](https://github.com/domdomegg/computer-use-mcp/pull/75) |
| `waits-no-crosshair` | `waits` without the crosshair |
| `combined` | `per-action`, with screenshots that wait and no crosshair |
| `combined-drag` | `combined`, but a drag also says where it starts |
| `auto-screenshot` | `current`, but every action returns a screenshot taken a second later |
| `elements` | `current`, and `get_elements`, which lists the buttons, fields and text on the screen from the accessibility tree |
| `one-window` | `current`, which can also show and click inside one window, and `list_windows` |

The tasks are opening an app, finding a page on a website, filling in a form, changing a setting and moving files. Every run gets a fresh Linux desktop in a container with no network (`e2e/Dockerfile`). It passes if the model says it's done and the right window, page, form entry, setting or files are there.

## Running it

You need Docker and Node 24.

```bash
npm ci
docker build --platform linux/amd64 -f e2e/Dockerfile -t computer-use-mcp-desktop .
docker build --platform linux/amd64 -t computer-use-mcp-desktop-accessible eval/accessibility

# Free. "scripted" plays a known solution and should always pass. "idle" does nothing and should always fail.
node eval/run.ts --model scripted,idle --out eval/results/check

# 360 runs with Claude. Needs ANTHROPIC_API_KEY, which stays outside the container.
node eval/run.ts --tries 3 --budget 40 --out eval/results/first
node eval/report.ts eval/results/first
```

`--budget` is in dollars, and no new request starts once it's spent. Run the same command again to continue a stopped test: finished runs are skipped, and the money already spent still counts. Each run's folder has the whole conversation, every screenshot, and a `run.json` with the result, calls, errors, time, tokens and cost.

You can also pick `--shape`, `--model`, `--task`, `--effort`, `--turns` and `--parallel`.
