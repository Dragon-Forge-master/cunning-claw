# The Forge Ring: an original orbital station, built and rendered by script.
# Awen's Blender scene (src/awen.ts runs it; nothing in it comes from the model).
# Run: blender --background --python awen-forge-ring.py -- <out.png> [width height samples spin_degrees camera_degrees]
# Nothing here is taken from a film, a game or anyone's brand: a habitat ring with lit
# windows, a forge core at the hub, spokes, docking arms and solar wings, over a planet.
import bpy, math, random, sys
from mathutils import Vector

argv = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []
OUT = argv[0] if argv else "/tmp/forge-ring.png"
W = int(argv[1]) if len(argv) > 1 else 960
H = int(argv[2]) if len(argv) > 2 else 540
SAMPLES = int(argv[3]) if len(argv) > 3 else 64
ORBIT = math.radians(float(argv[4])) if len(argv) > 4 else 0.0     # the station's spin on its own axis
CAM = math.radians(float(argv[5])) if len(argv) > 5 else 0.0       # the camera's drift round the station

random.seed(1977)
bpy.ops.wm.read_factory_settings(use_empty=True)
scene = bpy.context.scene

# ---------------------------------------------------------------- helpers
def new_mat(name):
    m = bpy.data.materials.new(name)
    m.use_nodes = True
    nt = m.node_tree
    for n in list(nt.nodes):
        nt.nodes.remove(n)
    return m, nt, nt.nodes, nt.links

def shade_smooth(obj):
    for p in obj.data.polygons:
        p.use_smooth = True

# ---------------------------------------------------------------- materials
def hull_material(name, window_scale=(520.0, 44.0), lit=0.80, base=(0.33, 0.35, 0.38)):
    """Plated metal with rows of small windows, some lit. Driven by the mesh's own UVs."""
    m, nt, N, L = new_mat(name)
    out = N.new("ShaderNodeOutputMaterial")
    bsdf = N.new("ShaderNodeBsdfPrincipled")
    bsdf.inputs["Metallic"].default_value = 0.85
    bsdf.inputs["Roughness"].default_value = 0.42
    tc = N.new("ShaderNodeTexCoord")

    # Hull plates: big cells, each a slightly different grey, with a seam between.
    pm = N.new("ShaderNodeMapping"); pm.inputs["Scale"].default_value = (window_scale[0] / 9.0, window_scale[1] / 4.0, 1.0)
    plates = N.new("ShaderNodeTexVoronoi"); plates.distance = "CHEBYCHEV"; plates.inputs["Scale"].default_value = 1.0
    L.new(tc.outputs["UV"], pm.inputs["Vector"]); L.new(pm.outputs["Vector"], plates.inputs["Vector"])
    tint = N.new("ShaderNodeHueSaturation")
    tint.inputs["Color"].default_value = (*base, 1.0)
    plate_val = N.new("ShaderNodeSeparateColor")
    L.new(plates.outputs["Color"], plate_val.inputs["Color"])
    val_map = N.new("ShaderNodeMapRange"); val_map.inputs["To Min"].default_value = 0.55; val_map.inputs["To Max"].default_value = 1.25
    L.new(plate_val.outputs["Red"], val_map.inputs["Value"]); L.new(val_map.outputs["Result"], tint.inputs["Value"])
    L.new(tint.outputs["Color"], bsdf.inputs["Base Color"])
    seam = N.new("ShaderNodeMapRange"); seam.inputs["From Min"].default_value = 0.42; seam.inputs["From Max"].default_value = 0.5
    L.new(plates.outputs["Distance"], seam.inputs["Value"])
    bump = N.new("ShaderNodeBump"); bump.inputs["Strength"].default_value = 0.6; bump.inputs["Distance"].default_value = 0.02; bump.invert = True
    L.new(seam.outputs["Result"], bump.inputs["Height"]); L.new(bump.outputs["Normal"], bsdf.inputs["Normal"])

    # Windows: small cells; a cell is a window if its random value clears `lit`, and only its middle glows.
    wm = N.new("ShaderNodeMapping"); wm.inputs["Scale"].default_value = (window_scale[0], window_scale[1], 1.0)
    win = N.new("ShaderNodeTexVoronoi"); win.distance = "CHEBYCHEV"; win.inputs["Scale"].default_value = 1.0
    L.new(tc.outputs["UV"], wm.inputs["Vector"]); L.new(wm.outputs["Vector"], win.inputs["Vector"])
    wsep = N.new("ShaderNodeSeparateColor"); L.new(win.outputs["Color"], wsep.inputs["Color"])
    is_lit = N.new("ShaderNodeMath"); is_lit.operation = "GREATER_THAN"; is_lit.inputs[1].default_value = lit
    L.new(wsep.outputs["Green"], is_lit.inputs[0])
    in_pane = N.new("ShaderNodeMath"); in_pane.operation = "LESS_THAN"; in_pane.inputs[1].default_value = 0.22
    L.new(win.outputs["Distance"], in_pane.inputs[0])
    mask = N.new("ShaderNodeMath"); mask.operation = "MULTIPLY"
    L.new(is_lit.outputs[0], mask.inputs[0]); L.new(in_pane.outputs[0], mask.inputs[1])
    # Mostly warm light, a few cool: a lived-in station, not a uniform strip.
    warm = N.new("ShaderNodeMixRGB"); warm.inputs["Color1"].default_value = (1.0, 0.72, 0.38, 1); warm.inputs["Color2"].default_value = (0.55, 0.85, 1.0, 1)
    cool = N.new("ShaderNodeMath"); cool.operation = "GREATER_THAN"; cool.inputs[1].default_value = 0.86
    L.new(wsep.outputs["Blue"], cool.inputs[0]); L.new(cool.outputs[0], warm.inputs["Fac"])
    L.new(warm.outputs["Color"], bsdf.inputs["Emission Color"])
    strength = N.new("ShaderNodeMath"); strength.operation = "MULTIPLY"; strength.inputs[1].default_value = 5.0
    L.new(mask.outputs[0], strength.inputs[0]); L.new(strength.outputs[0], bsdf.inputs["Emission Strength"])
    L.new(bsdf.outputs["BSDF"], out.inputs["Surface"])
    return m

def plain_metal(name, colour, rough=0.5, metal=0.8):
    m, nt, N, L = new_mat(name)
    out = N.new("ShaderNodeOutputMaterial"); b = N.new("ShaderNodeBsdfPrincipled")
    b.inputs["Base Color"].default_value = (*colour, 1); b.inputs["Roughness"].default_value = rough; b.inputs["Metallic"].default_value = metal
    L.new(b.outputs["BSDF"], out.inputs["Surface"])
    return m

def emitter(name, colour, strength):
    m, nt, N, L = new_mat(name)
    out = N.new("ShaderNodeOutputMaterial"); e = N.new("ShaderNodeEmission")
    e.inputs["Color"].default_value = (*colour, 1); e.inputs["Strength"].default_value = strength
    L.new(e.outputs["Emission"], out.inputs["Surface"])
    return m

def solar_material():
    m, nt, N, L = new_mat("Solar")
    out = N.new("ShaderNodeOutputMaterial"); b = N.new("ShaderNodeBsdfPrincipled")
    tc = N.new("ShaderNodeTexCoord"); mp = N.new("ShaderNodeMapping"); mp.inputs["Scale"].default_value = (10, 24, 1)
    brick = N.new("ShaderNodeTexBrick"); brick.offset = 0.0
    brick.inputs["Color1"].default_value = (0.02, 0.05, 0.18, 1); brick.inputs["Color2"].default_value = (0.03, 0.08, 0.26, 1)
    brick.inputs["Mortar"].default_value = (0.55, 0.58, 0.62, 1); brick.inputs["Mortar Size"].default_value = 0.035; brick.inputs["Scale"].default_value = 1.0
    L.new(tc.outputs["UV"], mp.inputs["Vector"]); L.new(mp.outputs["Vector"], brick.inputs["Vector"])
    L.new(brick.outputs["Color"], b.inputs["Base Color"])
    b.inputs["Metallic"].default_value = 0.6; b.inputs["Roughness"].default_value = 0.18
    L.new(b.outputs["BSDF"], out.inputs["Surface"])
    return m

def planet_material():
    m, nt, N, L = new_mat("Planet")
    out = N.new("ShaderNodeOutputMaterial"); b = N.new("ShaderNodeBsdfPrincipled")
    tc = N.new("ShaderNodeTexCoord")
    land = N.new("ShaderNodeTexNoise"); land.inputs["Scale"].default_value = 2.6 / 85.0; land.inputs["Detail"].default_value = 14.0; land.inputs["Roughness"].default_value = 0.62
    L.new(tc.outputs["Object"], land.inputs["Vector"])
    ramp = N.new("ShaderNodeValToRGB")
    els = ramp.color_ramp.elements
    els[0].position = 0.40; els[0].color = (0.004, 0.022, 0.085, 1)          # deep ocean
    els[1].position = 0.52; els[1].color = (0.012, 0.075, 0.19, 1)           # shelf
    for pos, col in [(0.535, (0.20, 0.17, 0.10, 1)), (0.60, (0.07, 0.15, 0.05, 1)), (0.70, (0.22, 0.19, 0.13, 1)), (0.80, (0.75, 0.76, 0.78, 1))]:
        e = els.new(pos); e.color = col
    L.new(land.outputs["Fac"], ramp.inputs["Fac"])
    # Clouds: a second, stretched noise laid over the top.
    cmap = N.new("ShaderNodeMapping"); cmap.inputs["Scale"].default_value = (1.0, 1.0, 2.4)
    cloud = N.new("ShaderNodeTexNoise"); cloud.inputs["Scale"].default_value = 3.4 / 85.0; cloud.inputs["Detail"].default_value = 15.0; cloud.inputs["Roughness"].default_value = 0.68
    L.new(tc.outputs["Object"], cmap.inputs["Vector"]); L.new(cmap.outputs["Vector"], cloud.inputs["Vector"])
    cramp = N.new("ShaderNodeValToRGB"); cramp.color_ramp.elements[0].position = 0.50; cramp.color_ramp.elements[1].position = 0.72
    L.new(cloud.outputs["Fac"], cramp.inputs["Fac"])
    mix = N.new("ShaderNodeMixRGB"); mix.inputs["Color2"].default_value = (0.93, 0.95, 0.97, 1)
    L.new(cramp.outputs["Color"], mix.inputs["Fac"]); L.new(ramp.outputs["Color"], mix.inputs["Color1"])
    L.new(mix.outputs["Color"], b.inputs["Base Color"])
    b.inputs["Roughness"].default_value = 0.7
    L.new(b.outputs["BSDF"], out.inputs["Surface"])
    return m

def atmosphere_material():
    """A thin shell that glows blue at the limb and is clear face-on."""
    m, nt, N, L = new_mat("Atmosphere")
    out = N.new("ShaderNodeOutputMaterial")
    lw = N.new("ShaderNodeLayerWeight"); lw.inputs["Blend"].default_value = 0.12
    ramp = N.new("ShaderNodeValToRGB"); ramp.color_ramp.elements[0].position = 0.55; ramp.color_ramp.elements[1].position = 1.0
    L.new(lw.outputs["Facing"], ramp.inputs["Fac"])
    em = N.new("ShaderNodeEmission"); em.inputs["Color"].default_value = (0.25, 0.55, 1.0, 1); em.inputs["Strength"].default_value = 0.9
    tr = N.new("ShaderNodeBsdfTransparent")
    mix = N.new("ShaderNodeMixShader")
    L.new(ramp.outputs["Color"], mix.inputs["Fac"]); L.new(tr.outputs["BSDF"], mix.inputs[1]); L.new(em.outputs["Emission"], mix.inputs[2])
    L.new(mix.outputs["Shader"], out.inputs["Surface"])
    m.blend_method = "BLEND"
    return m

# ---------------------------------------------------------------- the station
station = bpy.data.objects.new("ForgeRing", None)
scene.collection.objects.link(station)

def add(obj):
    obj.parent = station
    return obj

HULL = hull_material("Hull")
HULL_INNER = hull_material("HullInner", window_scale=(300.0, 30.0), lit=0.74, base=(0.30, 0.32, 0.36))
DARK = plain_metal("Dark", (0.10, 0.11, 0.13), 0.55)
TRIM = plain_metal("Trim", (0.55, 0.42, 0.22), 0.35)
SOLAR = solar_material()

# The habitat ring: a torus pressed flat, so it reads as decks rather than a tyre.
R = 6.0
bpy.ops.mesh.primitive_torus_add(major_radius=R, minor_radius=0.62, major_segments=192, minor_segments=32)
ring = add(bpy.context.object); ring.scale = (1, 1, 0.62); shade_smooth(ring); ring.data.materials.append(HULL)
# A raised rail round the rim, and a second thinner ring inboard.
for r, minor, z, mat in [(R + 0.66, 0.07, 0.0, TRIM), (R - 0.66, 0.06, 0.0, TRIM), (R, 0.05, 0.40, DARK), (R, 0.05, -0.40, DARK)]:
    bpy.ops.mesh.primitive_torus_add(major_radius=r, minor_radius=minor, major_segments=192, minor_segments=10, location=(0, 0, z))
    o = add(bpy.context.object); shade_smooth(o); o.data.materials.append(mat)
bpy.ops.mesh.primitive_torus_add(major_radius=3.3, minor_radius=0.30, major_segments=128, minor_segments=24)
inner = add(bpy.context.object); inner.scale = (1, 1, 0.7); shade_smooth(inner); inner.data.materials.append(HULL_INNER)

# The hub: a drum on the axis, housing the forge.
bpy.ops.mesh.primitive_cylinder_add(radius=1.05, depth=2.6, vertices=64)
hub = add(bpy.context.object); shade_smooth(hub); hub.data.materials.append(HULL_INNER)
for z in (1.38, -1.38):
    bpy.ops.mesh.primitive_cone_add(radius1=1.05, radius2=0.35, depth=0.5, vertices=64, location=(0, 0, z), rotation=(0 if z > 0 else math.pi, 0, 0))
    o = add(bpy.context.object); shade_smooth(o); o.data.materials.append(DARK)
bpy.ops.mesh.primitive_cylinder_add(radius=0.06, depth=3.2, location=(0, 0, 3.1))
add(bpy.context.object).data.materials.append(DARK)                                   # mast
bpy.ops.mesh.primitive_uv_sphere_add(radius=0.09, location=(0, 0, 4.75))
add(bpy.context.object).data.materials.append(emitter("Beacon", (1.0, 0.15, 0.1), 30))  # beacon

# The forge: a band of molten light round the hub's waist, and the lamp that lights the ring from within.
bpy.ops.mesh.primitive_torus_add(major_radius=1.07, minor_radius=0.16, major_segments=96, minor_segments=16)
forge = add(bpy.context.object); shade_smooth(forge); forge.data.materials.append(emitter("Forge", (1.0, 0.42, 0.08), 24))
for z in (0.62, -0.62):
    bpy.ops.mesh.primitive_torus_add(major_radius=1.07, minor_radius=0.04, major_segments=96, minor_segments=8, location=(0, 0, z))
    o = add(bpy.context.object); o.data.materials.append(emitter("ForgeLine", (0.2, 0.85, 1.0), 22))
lamp = bpy.data.lights.new("ForgeGlow", "POINT"); lamp.energy = 1500; lamp.color = (1.0, 0.55, 0.2); lamp.shadow_soft_size = 1.0
lamp_o = bpy.data.objects.new("ForgeGlow", lamp); scene.collection.objects.link(lamp_o); add(lamp_o)

# Six spokes, each a lift shaft with a collar where it meets the ring.
for i in range(6):
    a = i * math.tau / 6
    mid = (R * 0.5 + 0.5)
    bpy.ops.mesh.primitive_cylinder_add(radius=0.16, depth=R - 1.6, vertices=24, location=(math.cos(a) * mid, math.sin(a) * mid, 0), rotation=(0, math.pi / 2, a))
    o = add(bpy.context.object); shade_smooth(o); o.data.materials.append(HULL_INNER)
    bpy.ops.mesh.primitive_cylinder_add(radius=0.30, depth=0.5, vertices=24, location=(math.cos(a) * (R - 0.75), math.sin(a) * (R - 0.75), 0), rotation=(0, math.pi / 2, a))
    o = add(bpy.context.object); shade_smooth(o); o.data.materials.append(DARK)

# Docking arms and modules round the rim: uneven on purpose, as built things are.
for i in range(28):
    a = i * math.tau / 28 + random.uniform(-0.04, 0.04)
    size = (random.uniform(0.18, 0.5), random.uniform(0.12, 0.26), random.uniform(0.10, 0.24))
    r = R + 0.62 + size[0] * 0.5
    bpy.ops.mesh.primitive_cube_add(size=1, location=(math.cos(a) * r, math.sin(a) * r, random.uniform(-0.18, 0.18)), rotation=(0, 0, a))
    o = add(bpy.context.object); o.scale = size; o.data.materials.append(random.choice([DARK, HULL_INNER, TRIM]))
for i in range(40):
    a = random.uniform(0, math.tau); up = random.choice([1, -1])
    bpy.ops.mesh.primitive_cube_add(size=1, location=(math.cos(a) * R, math.sin(a) * R, up * (0.41 + random.uniform(0, 0.05))), rotation=(0, 0, a))
    o = add(bpy.context.object); o.scale = (random.uniform(0.15, 0.5), random.uniform(0.2, 0.7), random.uniform(0.04, 0.12)); o.data.materials.append(random.choice([DARK, HULL_INNER]))

# Four solar wings on booms, standing off the rim.
for i in range(4):
    a = i * math.tau / 4 + math.radians(22)
    r0 = R + 0.6
    bpy.ops.mesh.primitive_cylinder_add(radius=0.035, depth=2.2, location=(math.cos(a) * (r0 + 1.1), math.sin(a) * (r0 + 1.1), 0), rotation=(0, math.pi / 2, a))
    add(bpy.context.object).data.materials.append(DARK)
    for side in (1, -1):
        bpy.ops.mesh.primitive_plane_add(size=1, location=(math.cos(a) * (r0 + 1.35), math.sin(a) * (r0 + 1.35), side * 1.05), rotation=(math.pi / 2, 0, a + math.pi / 2))
        o = add(bpy.context.object); o.scale = (0.9, 1.8, 1); o.data.materials.append(SOLAR)
        sol = o.modifiers.new("thick", "SOLIDIFY"); sol.thickness = 0.02

# Running lights along the rim.
for i in range(48):
    a = i * math.tau / 48
    bpy.ops.mesh.primitive_uv_sphere_add(radius=0.03, location=(math.cos(a) * (R + 0.73), math.sin(a) * (R + 0.73), 0))
    add(bpy.context.object).data.materials.append(emitter("Run", (0.3, 0.9, 1.0) if i % 2 else (1.0, 0.85, 0.5), 60))

# ZYX: the spin is applied first, about the station's own axis, then the tilt. In XYZ it wobbled like a dropped coin.
station.rotation_mode = "ZYX"
station.rotation_euler = (math.radians(16), math.radians(-9), ORBIT)

# ---------------------------------------------------------------- planet, sun, stars
PLANET_R = 85.0
bpy.ops.mesh.primitive_uv_sphere_add(radius=PLANET_R, segments=192, ring_count=96, location=(18, 38, -96))
planet = bpy.context.object; shade_smooth(planet); planet.data.materials.append(planet_material())
planet.rotation_euler = (math.radians(20), math.radians(35), math.radians(40))
bpy.ops.mesh.primitive_uv_sphere_add(radius=PLANET_R * 1.009, segments=128, ring_count=64, location=planet.location)
atmo = bpy.context.object; shade_smooth(atmo); atmo.data.materials.append(atmosphere_material())
atmo.visible_shadow = False

sun = bpy.data.lights.new("Sun", "SUN"); sun.energy = 8.5; sun.angle = math.radians(0.6); sun.color = (1.0, 0.96, 0.9)
sun_o = bpy.data.objects.new("Sun", sun); scene.collection.objects.link(sun_o)
sun_o.rotation_euler = (math.radians(58), math.radians(8), math.radians(128))

world = bpy.data.worlds.new("Space"); scene.world = world; world.use_nodes = True
wn, wl = world.node_tree.nodes, world.node_tree.links
for n in list(wn): wn.remove(n)
wout = wn.new("ShaderNodeOutputWorld"); bg = wn.new("ShaderNodeBackground")
wtc = wn.new("ShaderNodeTexCoord")
# Stars: scattered cells, each a point at its centre, with its own brightness. No grid.
stars = wn.new("ShaderNodeTexVoronoi"); stars.inputs["Scale"].default_value = 260.0; stars.inputs["Randomness"].default_value = 1.0
wl.new(wtc.outputs["Generated"], stars.inputs["Vector"])
point = wn.new("ShaderNodeMapRange"); point.inputs["From Min"].default_value = 0.0; point.inputs["From Max"].default_value = 0.045
point.inputs["To Min"].default_value = 1.0; point.inputs["To Max"].default_value = 0.0
wl.new(stars.outputs["Distance"], point.inputs["Value"])
ssep = wn.new("ShaderNodeSeparateColor"); wl.new(stars.outputs["Color"], ssep.inputs["Color"])
bright = wn.new("ShaderNodeMath"); bright.operation = "POWER"; bright.inputs[1].default_value = 5.0   # most stars faint, a few bright
wl.new(ssep.outputs["Red"], bright.inputs[0])
sm = wn.new("ShaderNodeMath"); sm.operation = "MULTIPLY"; wl.new(point.outputs["Result"], sm.inputs[0]); wl.new(bright.outputs[0], sm.inputs[1])
sm2 = wn.new("ShaderNodeMath"); sm2.operation = "MULTIPLY"; sm2.inputs[1].default_value = 28.0; wl.new(sm.outputs[0], sm2.inputs[0])
scol = wn.new("ShaderNodeMixRGB"); scol.inputs["Color1"].default_value = (1.0, 0.86, 0.72, 1); scol.inputs["Color2"].default_value = (0.72, 0.85, 1.0, 1)
wl.new(ssep.outputs["Blue"], scol.inputs["Fac"])
wl.new(scol.outputs["Color"], bg.inputs["Color"]); wl.new(sm2.outputs[0], bg.inputs["Strength"])
wl.new(bg.outputs["Background"], wout.inputs["Surface"])

# ---------------------------------------------------------------- camera
cam = bpy.data.cameras.new("Cam"); cam.lens = 38; cam.clip_end = 2000
cam_o = bpy.data.objects.new("Cam", cam); scene.collection.objects.link(cam_o); scene.camera = cam_o
cam_o.location = (15.5 * math.cos(CAM) + 17.5 * math.sin(CAM), 15.5 * math.sin(CAM) - 17.5 * math.cos(CAM), 7.5)
look = Vector((0.6, 0.6, -0.9)) - cam_o.location
cam_o.rotation_euler = look.to_track_quat("-Z", "Y").to_euler()

# ---------------------------------------------------------------- render
scene.render.engine = "CYCLES"
# A graphics card when Blender can see one; otherwise the processor. Never a reason to fail.
scene.cycles.device = "CPU"
try:
    prefs = bpy.context.preferences.addons["cycles"].preferences
    for kind in ("OPTIX", "CUDA", "HIP", "ONEAPI", "METAL"):
        try:
            prefs.compute_device_type = kind
            prefs.get_devices()
            cards = [d for d in prefs.devices if d.type == kind]
            if cards:
                for d in prefs.devices:
                    d.use = d.type == kind
                scene.cycles.device = "GPU"
                break
        except Exception:
            continue
except Exception:
    pass
scene.cycles.samples = SAMPLES
# Ubuntu's own Blender package is built without OpenImageDenoise, and asking for it
# there stops the render dead ("Build without OpenImageDenoiser"): only where it exists.
scene.cycles.use_denoising = bool(getattr(bpy.app.build_options, "openimagedenoise", False))
scene.cycles.max_bounces = 6
scene.render.resolution_x = W; scene.render.resolution_y = H; scene.render.resolution_percentage = 100
scene.render.image_settings.file_format = "PNG"
scene.render.filepath = OUT
scene.view_settings.view_transform = "AgX"
try: scene.view_settings.look = "AgX - Medium High Contrast"
except Exception: pass
scene.view_settings.exposure = 0.0

# Glow round the lights, as a lens gives: the compositor's fog glare over the render.
scene.use_nodes = True
cn, cl = scene.node_tree.nodes, scene.node_tree.links
for n in list(cn): cn.remove(n)
rl = cn.new("CompositorNodeRLayers"); glare = cn.new("CompositorNodeGlare"); comp = cn.new("CompositorNodeComposite")
glare.glare_type = "FOG_GLOW"; glare.threshold = 1.6; glare.size = 7; glare.quality = "HIGH"
cl.new(rl.outputs["Image"], glare.inputs["Image"]); cl.new(glare.outputs["Image"], comp.inputs["Image"])

bpy.ops.render.render(write_still=True)
print("RENDERED", OUT)
