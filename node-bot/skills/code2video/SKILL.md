---
name: code2video
description: Make silent procedural animations, diagrams or motion graphics from Python or Node and preview them as a contact sheet.
---

Call code2video__render with prompt, language (python or node), script and
width, height, fps, duration matching literal W=640, H=360, FPS=24, DUR=6.
Use one SHOTS table of contiguous [start,end) seconds and scene parameters.
Share draw, clamp and easing helpers. For frame i use t=i/FPS and normalized
shot time. Keep labels inside margins and make the last pose readable.

Use standard libraries only. Emit exactly FPS*DUR frames of packed RGB bytes
(row-major, no alpha or headers) to sys.stdout.buffer.write or process.stdout.write.
No logs, imports of external packages, file paths, CLI, config, network or audio.
Stay below 180 million pixels total and finish within 15 seconds. Windows
uses Mana's AppContainer helper, the running Node executable or local Python
(analysis-python preferred), and host ffmpeg with libx264 and ffprobe.
Use core Python modules only. Docker is optional via MANA_CODE2VIDEO_MODE=docker
with local python:3.12-slim or node:22-slim images. Never bypass isolation.

Call code2video__contact_sheet once with the returned id. Review all nine
tiles together for framing, contrast and continuity if vision is available.
A sheet alone cannot verify smoothness. Report the /videos/<id> link and
distinguish attached previews from completed visual checks.
