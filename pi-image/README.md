# pi-image

Image generation extension for Pi:

1. Registers TokenFlux image-only providers (`TokenFlux · Nano Banana` and `TokenFlux · GPT Image`) configured in `~/.pi/agent/models.json`.
2. Registers the `generate_image` tool so models can generate or edit images directly without scripting `codemode`.

## Tool: `generate_image`

- `prompt`: Image description or edit instructions.
- `model` (optional): Model ID or `provider/model-id` (defaults to the first available image model).
- `aspect_ratio` (optional): e.g. `1:1`, `16:9`, `9:16`, `4:3`, `3:4` (default `1:1`).
- `size` (optional): `1K`, `2K`, `4K` (default `1K`).
- `input_images` (optional): Local image file paths for reference/editing (requires a model supporting image input such as `nano-banana-3`).
- `output_path` (optional): Target file path; defaults to a temporary file.

Run `npm test` with Node 22.18+ from this directory.
