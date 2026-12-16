---
name: awen-forge
label: Awen forge
category: craft
description: Forge an original 3D scene (stills / turntable) and show it in the HUD viewport. Use when asked to build, render or fly round something you can look at.
---

1. Use `forge_scene` with the operator's brief in their own words. Do not invent a franchise name.
2. Default recipe is `forge-ring` (an orbital ring station over a planet — original Dragon Forge design). Pass `film: true` only when they ask to fly round it or want a turntable. With Blender the film renders as a background job: say so, and do not wait for it or poll it.
3. Engine: leave `auto` unless they name Blender or ask for the soft path. If Blender is missing, the tool says so and can still soft-render.
4. Original designs only. If they ask for a Death Star, Halo ring, Enterprise or another brand, tell them Awen refuses and ask them to rename the idea.
5. After it forges, the gallery opens in the viewport. Point at what is on the glass; do not claim Blender realism for a soft render.
6. Not for mechanical STEP/CAD parts — that is the `cad` skill. Not for flat concept art from a prompt — that is `generate_image`.
