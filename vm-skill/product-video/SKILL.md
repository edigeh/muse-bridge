---
name: product-video
description: Turn a product photo into a verified 9:16 product video. Generates a still with media.generate_image and a clip with media.generate_video, frames it to 720x1280 with assemble_9x16.mjs, checks three QA frames, and writes a SHA-256 manifest.json. Use for any product ad, reel, short or vertical product clip.
---

# Product video

Produces `final_9x16.mp4` (720x1280, H.264, 24 fps, AAC 48 kHz at -16 LUFS) plus `manifest.json` from one product image.

## 1. Working directory

Pick one job directory under the home directory, for example `workspace/user/<job>`. Create it with Bash (`mkdir -p ~/workspace/user/<job>`) and copy the product image into it unmodified.

`output_dir` on `media.generate_image` and `media.generate_video` is used verbatim: the tools do not expand `~` or `$VAR`. Pass the home-relative path, e.g. `output_dir: "workspace/user/<job>"`, or an absolute path such as `/home/hatch/workspace/user/<job>`. Never pass `~/...` or `$HOME/...` there. Shell commands (Bash, ffmpeg, node) do expand `~`.

Keep a `calls.json` array in the job directory. Append one record per media call: `{ "tool", "prompt", "output", "snapshot_id", "status", "error" }`. Failed calls go in too, with `"status": "error"` and the error text.

## 2. Still image: media.generate_image

- At most 4 `media.generate_image` calls per message.
- Always set `output_format: "png"`.
- `prompt` is an ordered array, reference image first:
  ```json
  [
    { "kind": "image", "value": "/home/hatch/workspace/user/<job>/product.png" },
    { "kind": "text", "value": "Studio hero shot of this same product. Keep the whole product in frame with generous empty space above the cap or dropper tip and below the base, about 15% of frame height each. Label straight-on and legible." }
  ]
  ```
- Always ask for that top and bottom margin. Tall products (bottles, droppers, pumps, tubes) lose the cap or tip first when the frame is cropped.
- Record the returned `snapshot_id`. To refine that image, call again with `resume_from_snapshot_id: "<snapshot_id>"` instead of resending the file.
- Set `style_preset` only when the user explicitly asks for a try-on: `product_try_on` or `product_try_on_head_and_shoulders`. When you set it, also set `product` (short label).

## 3. Clip: media.generate_video

- At most 6 successful `media.generate_video` calls per message, counted across this chat and every delegated subagent. When you spawn a subagent or schedule a cron continuation that may generate video, state its video budget in the instructions, e.g. "you may make at most 2 media.generate_video calls".
- Use the same ordered `prompt` shape, reference image first, and repeat the headroom instruction: camera moves must keep the full product, including the cap or tip, inside the frame.
- Output is square and about 10 s long regardless of the requested length. Do not retry to get a shorter clip; the assembler trims it.
- Record the returned `snapshot_id`. To refine that clip, call again with `resume_from_snapshot_id: "<snapshot_id>"`.

## 4. Assemble 9:16

Run the assembler on the raw clip. It never crops the product: the clip is scaled to fit inside 680x960 and laid over a blurred, dimmed fill of the same clip, so a square source keeps 100% of its headroom.

```bash
node ~/workspace/custom-skills/product-video/assemble_9x16.mjs \
  --input ~/workspace/user/<job>/gen_raw.mp4 \
  --output ~/workspace/user/<job>/final_9x16.mp4 \
  --work-dir ~/workspace/user/<job> \
  --duration 6 \
  --title "<TITLE>" \
  --product "<product name>" \
  --manifest ~/workspace/user/<job>/manifest.json \
  --snapshot-image <image snapshot_id> \
  --snapshot-video <video snapshot_id> \
  --calls-json ~/workspace/user/<job>/calls.json \
  --extra-file ~/workspace/user/<job>/gen_image.png
```

- `--duration` defaults to 6 s. `--title` is optional; omit it for no overlay.
- Audio from the clip is normalized with `loudnorm=I=-16:TP=-1.5:LRA=11`. A clip without audio stays silent; add `--ensure-audio` for a silent AAC track.
- Exit 0 prints a JSON summary. Exit 1 still writes `manifest.json` with `"status": "failed"` and the error log; read it, fix the cause, rerun.

## 5. Visual QA (mandatory)

The assembler writes `frame_start.png` (0.2 s), `frame_mid.png` (middle) and `frame_end.png` (0.2 s before the end) in the work dir. Open all three images and confirm, in each:

1. Clear space above the top of the cap or dropper tip. Nothing touches the top edge of the foreground.
2. Visible margin below the base.
3. The label is readable and not distorted.
4. The title overlay is fully on screen, legible, and does not cover the product or label.

If any frame fails, regenerate the clip with `resume_from_snapshot_id` and a stronger margin instruction (within the video budget), then rerun step 4. Report which frame failed and why.

## 6. Deliver with manifest.json

Check `manifest.json` before you report success:

- `status` is `"ok"` and `errors` is empty, or each error is explained.
- `files[]` has `bytes` and `sha256` (SHA-256) for the input, the output, all three QA frames and each `--extra-file`.
- `probe.output.video` is h264, 720x1280, 24 fps; `probe.output.audio` is aac at 48000 Hz.
- `loudness_target.I` is -16 (LUFS) and `loudness_measured.integrated_lufs` is within 1 LU of it.
- `snapshots.image` and `snapshots.video` hold the snapshot IDs.
- `calls.media` is the call log from `calls.json`; `calls.assembler` lists every ffmpeg command run.

Reply with the final path, its SHA-256 and byte size, the measured loudness, the snapshot IDs, and the QA result for each frame.
