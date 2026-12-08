"""
Generates the airliner flight deck used by the cockpit camera: public/models/cockpit/airliner.glb.

    blender -b --factory-startup -P scripts/blender/cockpit.py -- public/models/cockpit/airliner.glb [preview.png]
    (npm run models:cockpit)

Original geometry, written from scratch: a generic two-crew glass cockpit at A320 scale (no manufacturer's drawings,
textures or logos). Everything is built procedurally, the daylight that comes in through the windows is baked by
Cycles into one texture, and the result is exported as glTF.

Frame (Blender, metres): origin on the centreline at the pilots' eye height, at the captain's eye station.
+X = left (captain's side), -Y = forward, +Z = up. The glTF export turns this into +X left, +Z forward, +Y up, the same
axes as the aircraft models. The captain's eye is at (+0.53, 0, 0); the first officer's at (-0.53, 0, 0).

Nodes the app uses:
    cockpit      everything static, one baked texture
    screens      display glass: UVs index the app's 2048x1024 canvas atlas (8 slots of 512x512, see SLOTS);
                 its material is emissive, which is how the app's shader tells glass from panel
    yoke_cpt, yoke_fo, stick_cpt, stick_fo   control columns (Boeing-style) or sidesticks (Airbus-style); the app
                 shows one pair
    seat_cpt     the captain's seat (hidden while you sit in it)
"""

import bpy
import bmesh
import json
import math
import os
import sys
from mathutils import Matrix, Vector

argv = sys.argv[sys.argv.index('--') + 1:] if '--' in sys.argv else []
OUT = os.path.abspath(argv[0] if argv else 'airliner.glb')
PREVIEW = os.path.abspath(argv[1]) if len(argv) > 1 else None
BAKE_SIZE = int(os.environ.get('COCKPIT_BAKE', '2048'))
SAMPLES = int(os.environ.get('COCKPIT_SAMPLES', '1024'))
STAGE = os.environ.get('COCKPIT_STAGE', 'full')  # 'geometry' renders a quick preview and stops before baking

FLOOR_Z = -1.18
EYE_X = 0.53

bpy.ops.wm.read_factory_settings(use_empty=True)
scene = bpy.context.scene
D2R = math.pi / 180


# ── Materials ──────────────────────────────────────────────────────────────────────────────────────────────────────


def srgb(r, g, b):
    def lin(c):
        c /= 255.0
        return c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4

    return (lin(r), lin(g), lin(b), 1.0)


MATS = {}


def mat(name, rgb, rough=0.7, metal=0.0):
    if name in MATS:
        return MATS[name]
    m = bpy.data.materials.new(name)
    m.use_nodes = True
    bsdf = m.node_tree.nodes.get('Principled BSDF')
    bsdf.inputs['Base Color'].default_value = srgb(*rgb)
    bsdf.inputs['Roughness'].default_value = rough
    bsdf.inputs['Metallic'].default_value = metal
    MATS[name] = m
    return m


M_LINING = mat('lining', (176, 178, 178), 0.8)
M_PANEL = mat('panel', (74, 86, 98), 0.6)
M_PANEL_DARK = mat('panel_dark', (48, 56, 64), 0.6)
M_GLARE = mat('glareshield', (30, 32, 35), 0.9)
M_FLOOR = mat('floor', (46, 48, 52), 0.95)
M_SEAT = mat('seat', (44, 48, 58), 0.85)
M_SEAT_FRAME = mat('seat_frame', (60, 62, 66), 0.5)
M_BEZEL = mat('bezel', (26, 28, 30), 0.5)
M_KEY_DARK = mat('key_dark', (40, 42, 46), 0.5)
M_KEY_LIGHT = mat('key_light', (168, 170, 168), 0.5)
M_KEY_WHITE = mat('key_white', (214, 214, 208), 0.5)
M_AMBER = mat('amber', (196, 128, 30), 0.5)
M_RED = mat('red', (170, 34, 30), 0.5)
M_GREEN = mat('green', (40, 140, 70), 0.5)
M_KNOB = mat('knob', (22, 22, 24), 0.5)
M_METAL = mat('metal', (120, 122, 126), 0.4, 0.6)
M_BLACK = mat('black', (16, 16, 18), 0.6)
M_WALL = mat('rear_wall', (150, 152, 152), 0.8)
M_DOOR = mat('door', (112, 116, 120), 0.7)
M_YELLOW = mat('yellow', (190, 160, 30), 0.6)


# ── Mesh building ──────────────────────────────────────────────────────────────────────────────────────────────────


class Part:
    """Accumulates boxes, cylinders and faces with per-face materials into one mesh object."""

    def __init__(self, name):
        self.name = name
        self.bm = bmesh.new()
        self.mats = []

    def mi(self, m):
        if m not in self.mats:
            self.mats.append(m)
        return self.mats.index(m)

    def _paint(self, verts, m):
        idx = self.mi(m)
        faces = {f for v in verts for f in v.link_faces}
        for f in faces:
            f.material_index = idx

    def box(self, center, size, m, rot=None, bevel=0.0):
        M = Matrix.Translation(Vector(center)) @ (rot or Matrix.Identity(4)) @ Matrix.Diagonal((*size, 1.0))
        res = bmesh.ops.create_cube(self.bm, size=1.0, matrix=M)
        verts = res['verts']
        self._paint(verts, m)
        if bevel > 0:
            edges = list({e for v in verts for e in v.link_edges})
            # New bevel faces take the material of the faces they join (all the same here).
            bmesh.ops.bevel(self.bm, geom=edges + verts, offset=bevel, segments=2, profile=0.5, affect='EDGES', clamp_overlap=True, material=self.mi(m))

    def cyl(self, a, b, r, m, segs=16, r2=None):
        a, b = Vector(a), Vector(b)
        d = b - a
        q = d.to_track_quat('Z', 'Y')
        M = Matrix.Translation((a + b) / 2) @ q.to_matrix().to_4x4()
        res = bmesh.ops.create_cone(self.bm, cap_ends=True, cap_tris=False, segments=segs, radius1=r, radius2=r if r2 is None else r2, depth=d.length, matrix=M)
        self._paint(res['verts'], m)

    def quad(self, pts, m, uvs=None):
        vs = [self.bm.verts.new(Vector(p)) for p in pts]
        f = self.bm.faces.new(vs)
        f.material_index = self.mi(m)
        if uvs:
            uv = self.bm.loops.layers.uv.verify()
            for loop, t in zip(f.loops, uvs):
                loop[uv].uv = t
        return f

    def finish(self):
        me = bpy.data.meshes.new(self.name)
        self.bm.normal_update()
        self.bm.to_mesh(me)
        self.bm.free()
        for m in self.mats:
            me.materials.append(m)
        ob = bpy.data.objects.new(self.name, me)
        scene.collection.objects.link(ob)
        return ob


def apply_modifiers(ob):
    dg = bpy.context.evaluated_depsgraph_get()
    me = bpy.data.meshes.new_from_object(ob.evaluated_get(dg))
    old = ob.data
    ob.modifiers.clear()
    ob.data = me
    bpy.data.meshes.remove(old)


def boolean(ob, other, op):
    mod = ob.modifiers.new('bool', 'BOOLEAN')
    mod.operation = op
    mod.solver = 'EXACT'
    mod.object = other
    mod.use_self = True
    mod.use_hole_tolerant = True
    apply_modifiers(ob)


def tilt_x(deg):
    return Matrix.Rotation(deg * D2R, 4, 'X')


# ── Fuselage shell (inner skin), lofted from stations along the nose ────────────────────────────────────────────────

# (y, top, bottom, half-width) of the inner skin, relative to the eye. Full section: centre 0.60 m below the eye,
# radius 1.80 m (A320-like) aft of the flight deck; at the pilots it is still narrowing towards the nose tip, 3.1 m
# ahead of the eye.
STATIONS = [
    (1.40, 1.20, -2.40, 1.80),
    (0.60, 1.18, -2.40, 1.78),
    (0.00, 1.08, -2.38, 1.66),
    (-0.50, 0.86, -2.34, 1.55),
    (-0.90, 0.52, -2.28, 1.43),
    (-1.30, 0.08, -2.20, 1.26),
    (-1.80, -0.42, -2.06, 1.00),
    (-2.40, -0.92, -1.88, 0.64),
    (-2.90, -1.28, -1.70, 0.28),
    (-3.10, -1.46, -1.58, 0.05),
]
SEGS = 96


def station(y):
    """Catmull-Rom interpolation of (top, bottom, w) at y."""
    s = STATIONS
    ys = [p[0] for p in s]
    y = max(min(y, ys[0]), ys[-1])
    for i in range(len(s) - 1):
        if ys[i] >= y >= ys[i + 1]:
            break
    t = (ys[i] - y) / (ys[i] - ys[i + 1])
    p0 = s[max(i - 1, 0)]
    p1 = s[i]
    p2 = s[i + 1]
    p3 = s[min(i + 2, len(s) - 1)]
    out = []
    for k in (1, 2, 3):
        a, b, c, d = p0[k], p1[k], p2[k], p3[k]
        out.append(0.5 * ((2 * b) + (-a + c) * t + (2 * a - 5 * b + 4 * c - d) * t * t + (-a + 3 * b - 3 * c + d) * t ** 3))
    return out


def ring(y):
    top, bot, w = station(y)
    c, h = (top + bot) / 2, (top - bot) / 2
    return [Vector((w * math.sin(2 * math.pi * k / SEGS), y, c + h * math.cos(2 * math.pi * k / SEGS))) for k in range(SEGS)]


def ys_along():
    ys = []
    y = 1.40
    while y > -0.40:
        ys.append(y)
        y -= 0.10
    while y > -3.04:
        ys.append(y)
        y -= 0.04
    return ys


def loft(name, inward=True, cap_rear=False):
    bm = bmesh.new()
    rings = [[bm.verts.new(p) for p in ring(y)] for y in ys_along()]
    tip = bm.verts.new((0, -3.12, (STATIONS[-1][1] + STATIONS[-1][2]) / 2))
    for r0, r1 in zip(rings, rings[1:]):
        for k in range(SEGS):
            a, b, c, d = r0[k], r0[(k + 1) % SEGS], r1[(k + 1) % SEGS], r1[k]
            bm.faces.new((a, b, c, d))
    last = rings[-1]
    for k in range(SEGS):
        bm.faces.new((last[k], last[(k + 1) % SEGS], tip))
    if cap_rear:
        bm.faces.new(list(reversed(rings[0])))
    bm.normal_update()
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)  # outward for the closed solid
    if inward and not cap_rear:
        # Open tube: make the normals face the cabin (towards the axis).
        f = bm.faces[0]
        cen = f.calc_center_median()
        axis = Vector((0, cen.y, station(cen.y)[0] * 0.5 + station(cen.y)[1] * 0.5))
        if f.normal.dot(cen - axis) > 0:
            bmesh.ops.reverse_faces(bm, faces=bm.faces)
    me = bpy.data.meshes.new(name)
    bm.to_mesh(me)
    bm.free()
    ob = bpy.data.objects.new(name, me)
    scene.collection.objects.link(ob)
    return ob


# The cabin volume (closed, normals out): interior parts are clipped to it so nothing pokes through the skin.
inner = loft('inner_volume', inward=False, cap_rear=True)
inner.data.materials.append(M_LINING)  # faces a clipped part gets where it meets the skin

shell = loft('shell', inward=True)
sol = shell.modifiers.new('solid', 'SOLIDIFY')
sol.thickness = 0.05
sol.offset = -1.0  # grows outwards from the cabin-facing skin: windows get a real reveal
sol.use_even_offset = True
sol.use_rim = True
apply_modifiers(shell)
shell.data.materials.append(M_LINING)


# ── Windows: cutters shaped as seen from the eye (azimuth left of nose, elevation), rounded corners ────────────────


def direction(az, el):
    a, e = az * D2R, el * D2R
    return Vector((math.sin(a) * math.cos(e), -math.cos(a) * math.cos(e), math.sin(e)))


def rounded(corners, radius, n=6):
    pts = []
    N = len(corners)
    for i in range(N):
        p0, p1, p2 = Vector(corners[i - 1]), Vector(corners[i]), Vector(corners[(i + 1) % N])
        a = p1 + (p0 - p1).normalized() * radius
        b = p1 + (p2 - p1).normalized() * radius
        for k in range(n + 1):
            t = k / n
            pts.append((1 - t) ** 2 * a + 2 * (1 - t) * t * p1 + t * t * b)
    return pts


# (azimuth°, elevation°) corners, captain's side; mirrored for the first officer.
WINDOWS = [
    [(1.9, -21), (45, -21), (45, 13), (1.9, 22)],  # windscreen
    [(50, -12), (87, -12), (87, 15), (50, 16)],  # sliding side window
    [(93, -9), (113, -7), (113, 12), (93, 14)],  # rear side window
]

cut = bmesh.new()
for side in (1, -1):
    for corners in WINDOWS:
        poly = rounded([(az * side, el) for az, el in corners], 3.0)
        near = [cut.verts.new(direction(p.x, p.y) * 0.4) for p in poly]
        far = [cut.verts.new(direction(p.x, p.y) * 4.0) for p in poly]
        n = len(poly)
        for k in range(n):
            cut.faces.new((near[k], near[(k + 1) % n], far[(k + 1) % n], far[k]))
        cut.faces.new(near)
        cut.faces.new(list(reversed(far)))
bmesh.ops.recalc_face_normals(cut, faces=cut.faces)
cut_me = bpy.data.meshes.new('cutters')
cut.to_mesh(cut_me)
cut.free()
# The boolean gives the reveal faces the cutter's material: window frames are dark, as in a real flight deck.
cut_me.materials.append(mat('frame', (52, 54, 58), 0.8))
cutters = bpy.data.objects.new('cutters', cut_me)
scene.collection.objects.link(cutters)
boolean(shell, cutters, 'DIFFERENCE')
bpy.data.objects.remove(cutters)

# Trim what no one can see: below the floor, and the nose under the coaming (hidden by the glareshield and panel).
bm = bmesh.new()
bm.from_mesh(shell.data)
bmesh.ops.bisect_plane(bm, geom=bm.verts[:] + bm.edges[:] + bm.faces[:], plane_co=(0, 0, FLOOR_Z - 0.02), plane_no=(0, 0, 1), clear_inner=True)
hidden = [f for f in bm.faces if (lambda c: c.y < -0.85 and c.z < c.y * 0.30 - 0.03)(f.calc_center_median())]
bmesh.ops.delete(bm, geom=hidden, context='FACES')
# The outer skin faces away from the cabin: no one in the seat ever sees it, yet in daylight it bakes almost white,
# takes a third of the texture and drags the exposure normalisation down. The window reveals (frame material) stay.
frame_slot = next(i for i, m in enumerate(shell.data.materials) if m and m.name.startswith('frame'))


def faces_out(f):
    c = f.calc_center_median()
    top, bot, _ = station(c.y)
    radial = c - Vector((0, c.y, (top + bot) / 2))
    return f.material_index != frame_slot and radial.length > 1e-6 and f.normal.dot(radial.normalized()) > 0.25


bm.normal_update()
bmesh.ops.delete(bm, geom=[f for f in bm.faces if faces_out(f)], context='FACES')
bm.to_mesh(shell.data)
bm.free()


# ── Interior ───────────────────────────────────────────────────────────────────────────────────────────────────────

clip_parts = []  # clipped to the cabin volume

# Floor.
p = Part('floor')
p.box((0, 0.1, FLOOR_Z - 0.03), (4.0, 3.2, 0.06), M_FLOOR)
clip_parts.append(p.finish())

# Glareshield (coaming): from its lip the top falls gently to the windscreen (the crew see a strip of it), and the
# lip's rear face carries the FCU and EFIS panels. The line over the lip is the over-the-nose view, about 17° down.
GS_LIP_Y, GS_TOP = -0.76, -0.24
GS_SLOPE = 14 * D2R
p = Part('coaming')
# Thin: the slab's rear face hangs below the lip by T_C·cos(14°), and anything deeper than ~0.1 m would curtain off
# the displays (the panel top is 0.11 m below the lip).
L_C, T_C = 1.30, 0.10
rot = Matrix.Rotation(GS_SLOPE, 4, 'X')
corner = (rot @ Vector((0, L_C / 2, T_C / 2, 0))).to_3d()  # top-rear edge relative to the slab's centre
p.box(Vector((0, GS_LIP_Y, GS_TOP)) - corner, (3.6, L_C, T_C), M_GLARE, rot=rot)
p.box((0, GS_LIP_Y - 0.03, GS_TOP - 0.055), (3.6, 0.06, 0.11), M_GLARE, bevel=0.012)
clip_parts.append(p.finish())

# Main instrument panel: face tilted back ~11°, top 4 cm behind the glareshield lip.
PANEL_TOP_Z, PANEL_BOT_Z = -0.35, -0.61
FACE_TOP_Y, FACE_BOT_Y = -0.80, -0.755
PANEL_TILT = math.atan2(FACE_TOP_Y - FACE_BOT_Y, PANEL_TOP_Z - PANEL_BOT_Z)  # negative: top is further forward
FACE_N = Vector((0, math.cos(PANEL_TILT), -math.sin(PANEL_TILT))).normalized()  # faces aft and slightly up
FACE_UP = Vector((0, math.sin(PANEL_TILT), math.cos(PANEL_TILT)))


def face_point(x, z, out=0.0):
    """Point on the main panel face at lateral x and height z, `out` metres proud of it."""
    t = (z - PANEL_BOT_Z) / (PANEL_TOP_Z - PANEL_BOT_Z)
    y = FACE_BOT_Y + (FACE_TOP_Y - FACE_BOT_Y) * t
    return Vector((x, y, z)) + FACE_N * out


ROT_FACE = Matrix.Rotation(-PANEL_TILT, 4, 'X')

p = Part('main_panel')
mid_z = (PANEL_TOP_Z + PANEL_BOT_Z) / 2
p.box(face_point(0, mid_z, -0.06), (3.6, 0.12, PANEL_TOP_Z - PANEL_BOT_Z + 0.02), M_PANEL, rot=ROT_FACE)
# Centre column runs lower, down to the pedestal (lower ECAM).
p.box(face_point(0, -0.67, -0.06), (0.46, 0.12, 0.16), M_PANEL, rot=ROT_FACE)
# Knee panels: from the panel bottom down and forward to the floor (rudder pedals live in there).
p.box((0, FACE_BOT_Y - 0.25, (PANEL_BOT_Z + FLOOR_Z) / 2), (3.6, 0.04, PANEL_BOT_Z - FLOOR_Z), M_PANEL_DARK, rot=tilt_x(-18))
clip_parts.append(p.finish())

# Side consoles (outboard of each seat) running back from the panel.
p = Part('consoles')
for s in (1, -1):
    p.box((s * 1.14, -0.28, (FLOOR_Z - 0.52) / 2), (0.38, 1.30, -0.52 - FLOOR_Z), M_PANEL, bevel=0.01)
    # Outboard, the wall lining comes in as a higher shelf under the side windows.
    p.box((s * 1.70, -0.28, (FLOOR_Z - 0.41) / 2), (0.80, 1.30, -0.41 - FLOOR_Z), M_LINING, bevel=0.015)
    # Map case lid, oxygen mask box, tiller (captain) / handset.
    p.box((s * 1.14, 0.16, -0.515), (0.20, 0.24, 0.012), M_PANEL_DARK)
    p.box((s * 1.20, 0.30, -0.47), (0.14, 0.12, 0.09), M_KEY_DARK, bevel=0.006)
    p.cyl((s * 1.12, -0.62, -0.52), (s * 1.12, -0.62, -0.49), 0.055, M_BLACK, segs=24)
clip_parts.append(p.finish())

# Window sills / trim below the side windows and a grab handle above.
p = Part('trim')
for s in (1, -1):
    for y0, y1, z in ((-1.05, -0.06, -0.37), (0.08, 0.62, -0.30)):
        p.box((s * 1.9, (y0 + y1) / 2, z), (0.5, y1 - y0, 0.035), M_LINING, bevel=0.008)
clip_parts.append(p.finish())

# Overhead panel: underside slopes up and back from just above the windscreen.
OH_FRONT = Vector((0, -0.70, 0.40))
OH_BACK = Vector((0, 0.62, 0.88))
oh_dir = (OH_BACK - OH_FRONT).normalized()
OH_TILT = math.atan2(oh_dir.z, oh_dir.y)
ROT_OH = Matrix.Rotation(OH_TILT, 4, 'X')
OH_N = Vector((0, math.sin(OH_TILT), -math.cos(OH_TILT)))  # faces down and slightly aft... towards the crew
if OH_N.z > 0:
    OH_N = -OH_N
p = Part('overhead_body')
ctr = (OH_FRONT + OH_BACK) / 2
length = (OH_BACK - OH_FRONT).length
p.box(ctr - OH_N * 0.40, (0.86, length, 0.80), M_PANEL, rot=ROT_OH)
clip_parts.append(p.finish())

# Rear bulkhead with the flight deck door.
p = Part('rear_wall')
p.box((0, 1.33, 0), (4.0, 0.06, 4.0), M_WALL)
clip_parts.append(p.finish())

for ob in clip_parts:
    boolean(ob, inner, 'INTERSECT')

static_parts = [shell] + clip_parts

# Door and its frame on the bulkhead.
p = Part('door')
p.box((0, 1.29, FLOOR_Z + 0.98), (0.80, 0.03, 1.96), M_DOOR, bevel=0.01)
p.box((0, 1.27, FLOOR_Z + 1.04), (0.16, 0.02, 0.10), M_KEY_DARK)
p.box((-0.32, 1.26, FLOOR_Z + 0.95), (0.03, 0.04, 0.14), M_METAL)
for s in (1, -1):
    # Circuit-breaker panels on the bulkhead either side of the door.
    p.box((s * 0.85, 1.29, -0.10), (0.6, 0.03, 0.75), M_PANEL_DARK)
    for i in range(10):
        for j in range(14):
            p.box((s * 0.85 + (i - 4.5) * 0.05, 1.27, -0.10 + (j - 6.5) * 0.045), (0.012, 0.012, 0.012), M_BLACK)
static_parts.append(p.finish())


def key_grid(part, origin, right, up, normal, cols, rows, pitch, size, mats, depth=0.012):
    """A grid of square push-buttons on a panel."""
    rot = Matrix((right, up, normal)).transposed().to_4x4()
    k = 0
    for i in range(cols):
        for j in range(rows):
            c = origin + right * ((i - (cols - 1) / 2) * pitch[0]) + up * ((j - (rows - 1) / 2) * pitch[1]) + normal * (depth / 2)
            part.box(c, (size[0], size[1], depth), mats[k % len(mats)], rot=rot)
            k += 1


RIGHT = Vector((-1, 0, 0))  # the crew's right, in the cockpit frame

# Displays (bezels) and panel furniture on the main panel.
SCREEN = 0.160
BEZEL = 0.186
DISPLAYS = {
    'pfd_c': (0.62, -0.445, SCREEN),
    'nd_c': (0.42, -0.445, SCREEN),
    'ewd': (0.0, -0.445, SCREEN),
    'sd': (0.0, -0.645, SCREEN),
    'nd_f': (-0.42, -0.445, SCREEN),
    'pfd_f': (-0.62, -0.445, SCREEN),
    'isis': (0.205, -0.405, 0.080),
}
p = Part('panel_furniture')
for name, (x, z, s) in DISPLAYS.items():
    b = s + 0.026
    p.box(face_point(x, z, 0.006), (b, 0.012, b), M_BEZEL, rot=ROT_FACE, bevel=0.003)
    # Bezel buttons along the bottom edge.
    for i in range(4 if s > 0.1 else 2):
        p.box(face_point(x + (i - (1.5 if s > 0.1 else 0.5)) * 0.03, z - s / 2 - 0.004, 0.014), (0.012, 0.006, 0.006), M_KEY_DARK, rot=ROT_FACE)
# Clock, gear lever, autobrake, master warning/caution.
p.box(face_point(0.205, -0.53, 0.008), (0.07, 0.016, 0.07), M_BEZEL, rot=ROT_FACE, bevel=0.004)
p.box(face_point(-0.205, -0.47, 0.01), (0.10, 0.02, 0.16), M_PANEL_DARK, rot=ROT_FACE, bevel=0.004)
p.cyl(face_point(-0.205, -0.43, 0.02), face_point(-0.205, -0.43, 0.09), 0.008, M_METAL)
p.cyl(face_point(-0.205, -0.43, 0.09), face_point(-0.205, -0.43, 0.11), 0.022, M_KEY_WHITE, segs=20)
for i, m in enumerate((M_GREEN, M_GREEN, M_GREEN)):
    p.box(face_point(-0.17, -0.40 - i * 0.025, 0.012), (0.018, 0.008, 0.014), m, rot=ROT_FACE)
key_grid(p, face_point(-0.205, -0.575), RIGHT, FACE_UP, FACE_N, 3, 1, (0.03, 0.03), (0.022, 0.018), [M_KEY_LIGHT])
for s in (1, -1):
    p.box((s * 0.88, GS_LIP_Y + 0.004, GS_TOP - 0.06), (0.05, 0.02, 0.035), M_RED, bevel=0.003)
    p.box((s * 0.88, GS_LIP_Y + 0.004, GS_TOP - 0.10), (0.05, 0.02, 0.035), M_AMBER, bevel=0.003)
    # Chrono / side panel knobs and a few switches outboard of the PFDs.
    key_grid(p, face_point(s * 0.80, -0.42), RIGHT, FACE_UP, FACE_N, 2, 4, (0.035, 0.035), (0.024, 0.02), [M_KEY_DARK, M_KEY_LIGHT])
    p.cyl(face_point(s * 0.80, -0.55, 0.0), face_point(s * 0.80, -0.55, 0.03), 0.015, M_KNOB)
static_parts.append(p.finish())

# FCU and EFIS control panels on the glareshield's rear face.
FCU_Y = GS_LIP_Y + 0.006
p = Part('fcu')
p.box((0, FCU_Y - 0.012, -0.297), (0.80, 0.03, 0.085), M_PANEL, bevel=0.004)
for x in (0.30, 0.10, -0.10, -0.30):
    p.cyl((x, FCU_Y + 0.0, -0.318), (x, FCU_Y + 0.028, -0.318), 0.016, M_KNOB, segs=20)
    p.cyl((x, FCU_Y + 0.028, -0.318), (x, FCU_Y + 0.034, -0.318), 0.013, M_KEY_DARK, segs=20)
for x in (0.20, 0.0, -0.20, -0.36):
    p.box((x, FCU_Y + 0.006, -0.325), (0.03, 0.012, 0.016), M_KEY_LIGHT)
for s in (1, -1):
    p.box((s * 0.62, FCU_Y - 0.012, -0.297), (0.30, 0.03, 0.085), M_PANEL, bevel=0.004)
    for i, x in enumerate((0.52, 0.60, 0.68, 0.74)):
        if i < 2:
            p.cyl((s * x, FCU_Y, -0.310), (s * x, FCU_Y + 0.025, -0.310), 0.014, M_KNOB, segs=18)
        else:
            p.box((s * x, FCU_Y + 0.005, -0.275), (0.022, 0.01, 0.016), M_KEY_LIGHT)
    key_grid(p, Vector((s * 0.62, FCU_Y + 0.003, -0.270)), RIGHT, Vector((0, 0, 1)), Vector((0, 1, 0)), 5, 1, (0.026, 0.02), (0.02, 0.014), [M_KEY_DARK])
static_parts.append(p.finish())

# Centre pedestal: MCDUs at the front, thrust levers, then radio and transponder panels.
PED_TOP = -0.75
p = Part('pedestal')
p.box((0, -0.12, (PED_TOP + FLOOR_Z) / 2), (0.46, 1.22, PED_TOP - FLOOR_Z), M_PANEL, bevel=0.01)
for s in (1, -1):
    # MCDU bodies, raised at the front so they face the crew.
    body_c = Vector((s * 0.112, -0.58, PED_TOP + 0.05))
    rot = tilt_x(22)
    p.box(body_c, (0.20, 0.24, 0.05), M_PANEL_DARK, rot=rot, bevel=0.004)
    n = (rot @ Vector((0, 0, 1, 0))).to_3d()
    fwd = (rot @ Vector((0, -1, 0, 0))).to_3d()
    top = body_c + n * 0.025
    # Line-select keys either side of the screen, then the keyboard.
    for side in (1, -1):
        key_grid(p, top + fwd * 0.055 + RIGHT * (side * 0.085), RIGHT, fwd, n, 1, 6, (0.0, 0.013), (0.012, 0.008), [M_KEY_DARK], depth=0.006)
    key_grid(p, top - fwd * 0.055 + RIGHT * 0.0, RIGHT, fwd, n, 6, 6, (0.026, 0.017), (0.02, 0.012), [M_KEY_DARK, M_KEY_DARK, M_KEY_LIGHT], depth=0.007)
# Thrust lever quadrant.
p.box((0, -0.26, PED_TOP + 0.03), (0.22, 0.30, 0.06), M_PANEL_DARK, bevel=0.01)
for s in (1, -1):
    p.box((s * 0.045, -0.26, PED_TOP + 0.062), (0.012, 0.24, 0.004), M_BLACK)
# Speed brake (captain's side), flap lever (first officer's), parking brake, trim wheels.
p.box((0.18, -0.30, PED_TOP + 0.005), (0.04, 0.20, 0.01), M_BLACK)
p.box((-0.18, -0.30, PED_TOP + 0.005), (0.04, 0.20, 0.01), M_BLACK)
p.cyl((0.18, -0.36, PED_TOP), (0.18, -0.33, PED_TOP + 0.10), 0.007, M_METAL)
p.box((0.18, -0.325, PED_TOP + 0.11), (0.05, 0.03, 0.03), M_KNOB, bevel=0.006)
p.cyl((-0.18, -0.28, PED_TOP), (-0.18, -0.30, PED_TOP + 0.09), 0.007, M_METAL)
p.box((-0.18, -0.30, PED_TOP + 0.10), (0.06, 0.04, 0.025), M_KEY_LIGHT, bevel=0.006)
for s in (1, -1):
    p.cyl((s * 0.235, -0.22, PED_TOP - 0.10), (s * 0.255, -0.22, PED_TOP - 0.10), 0.11, M_BLACK, segs=28)
    # Radio management / audio panels.
    for j, y in enumerate((-0.02, 0.14, 0.30)):
        c = Vector((s * 0.112, y, PED_TOP + 0.002))
        p.box(c, (0.21, 0.14, 0.006), M_PANEL_DARK)
        key_grid(p, c + Vector((0, 0, 0.003)), RIGHT, Vector((0, -1, 0)), Vector((0, 0, 1)), 5, 3, (0.034, 0.03), (0.024, 0.018), [M_KEY_DARK, M_KEY_LIGHT, M_KEY_DARK], depth=0.008)
static_parts.append(p.finish())

# Thrust levers.
p = Part('thrust_levers')
for s in (1, -1):
    base = Vector((s * 0.045, -0.24, PED_TOP + 0.05))
    tip = base + Vector((0, -0.05, 0.16))
    p.cyl(base, tip, 0.009, M_METAL)
    p.box(tip + Vector((0, 0, 0.01)), (0.07, 0.035, 0.03), M_BLACK, bevel=0.008)
static_parts.append(p.finish())

# Overhead panel face: sub-panels and button grids.
p = Part('overhead_face')
oh_right = RIGHT
oh_up = oh_dir.copy()  # "up" on the panel = towards the back
for j in range(6):
    t = 0.08 + j * 0.155
    for i, x in enumerate((0.27, 0.0, -0.27)):
        c = OH_FRONT + oh_dir * (t * length) + Vector((x, 0, 0)) + OH_N * 0.003
        rot = Matrix((oh_right, oh_up, OH_N)).transposed().to_4x4()
        p.box(c, (0.25, 0.17, 0.006), M_PANEL_DARK, rot=rot)
        cols, rows = (5, 3) if (i + j) % 2 == 0 else (4, 2)
        mats = [M_KEY_DARK, M_KEY_WHITE, M_KEY_DARK, M_AMBER if j % 3 == 0 else M_KEY_DARK]
        key_grid(p, c + OH_N * 0.003, oh_right, oh_up, OH_N, cols, rows, (0.045, 0.05), (0.026, 0.026), mats, depth=0.012)
        if (i + j) % 3 == 1:
            for k in range(3):
                kc = c + oh_right * ((k - 1) * 0.06) - oh_up * 0.065 + OH_N * 0.003
                p.cyl(kc, kc + OH_N * 0.02, 0.011, M_KNOB, segs=14)
static_parts.append(p.finish())

# Rudder pedals.
p = Part('pedals')
for s in (1, -1):
    for dx in (0.09, -0.09):
        c = Vector((s * EYE_X + dx, -0.98, FLOOR_Z + 0.17))
        p.box(c, (0.08, 0.02, 0.20), M_METAL, rot=tilt_x(-30), bevel=0.005)
static_parts.append(p.finish())

# First officer's seat (part of the static mesh) and the captain's (its own node).


def seat(part, x):
    pan_c = Vector((x, 0.10, -0.78))
    part.box(pan_c, (0.50, 0.50, 0.12), M_SEAT, bevel=0.03)
    back = tilt_x(10)
    part.box((x, 0.40, -0.34), (0.50, 0.13, 0.78), M_SEAT, rot=back, bevel=0.035)
    part.box((x, 0.47, 0.13), (0.30, 0.10, 0.20), M_SEAT, rot=back, bevel=0.03)
    part.box((x, 0.10, (FLOOR_Z - 0.84) / 2), (0.30, 0.40, -0.84 - FLOOR_Z), M_SEAT_FRAME)
    for s in (1, -1):
        part.box((x + s * 0.27, 0.18, -0.58), (0.05, 0.36, 0.05), M_SEAT, bevel=0.015)
        part.box((x + s * 0.27, 0.32, -0.66), (0.03, 0.04, 0.14), M_SEAT_FRAME)
    # Seat rails on the floor.
    for s in (1, -1):
        part.box((x + s * 0.12, 0.05, FLOOR_Z + 0.01), (0.04, 1.1, 0.02), M_METAL)


p = Part('seat_fo')
seat(p, -EYE_X)
static_parts.append(p.finish())

p = Part('seat_cpt')
seat(p, EYE_X)
seat_cpt = p.finish()

# Sidesticks (outboard, on the side consoles) and control columns.
sticks = []
for s, name in ((1, 'stick_cpt'), (-1, 'stick_fo')):
    p = Part(name)
    base = Vector((s * 1.10, -0.24, -0.52))
    p.box(base + Vector((0, 0, 0.01)), (0.10, 0.12, 0.02), M_BLACK, bevel=0.006)
    p.cyl(base + Vector((0, 0, 0.02)), base + Vector((0, 0.01, 0.07)), 0.022, M_BLACK, r2=0.016)
    grip_a = base + Vector((0, 0.01, 0.07))
    grip_b = base + Vector((0, -0.03, 0.19))
    p.cyl(grip_a, grip_b, 0.024, M_BLACK, segs=18)
    p.box(grip_b + Vector((0, -0.01, 0.0)), (0.05, 0.07, 0.03), M_BLACK, rot=tilt_x(-15), bevel=0.012)
    p.box(grip_b + Vector((0, -0.04, 0.012)), (0.012, 0.012, 0.012), M_RED)
    sticks.append(p.finish())

yokes = []
for s, name in ((1, 'yoke_cpt'), (-1, 'yoke_fo')):
    x = s * EYE_X
    p = Part(name)
    foot = Vector((x, -0.66, FLOOR_Z))
    hub = Vector((x, -0.50, -0.50))
    p.cyl(foot, hub, 0.035, M_KEY_DARK, segs=16)
    p.box((x, -0.65, FLOOR_Z + 0.06), (0.14, 0.20, 0.12), M_KEY_DARK, bevel=0.02)
    p.cyl(hub, hub + Vector((0, 0.06, 0.0)), 0.04, M_BLACK, segs=16)
    wheel = hub + Vector((0, 0.07, 0.02))
    p.box(wheel, (0.30, 0.03, 0.03), M_BLACK, bevel=0.01)
    for side in (1, -1):
        p.cyl(wheel + Vector((side * 0.15, 0, 0)), wheel + Vector((side * 0.17, 0, 0.11)), 0.018, M_BLACK, segs=14)
    p.box(wheel + Vector((0, 0.016, 0.0)), (0.06, 0.01, 0.04), M_PANEL_DARK)
    yokes.append(p.finish())

bpy.data.objects.remove(inner)

# ── Display glass, UV-mapped into the app's canvas atlas ───────────────────────────────────────────────────────────

ATLAS_W, ATLAS_H = 2048, 1024
SLOTS = {
    'pfd_c': (0, 0, 512, 512),
    'nd_c': (512, 0, 512, 512),
    'ewd': (1024, 0, 512, 512),
    'sd': (1536, 0, 512, 512),
    'nd_f': (0, 512, 512, 512),
    'pfd_f': (512, 512, 512, 512),
    'mcdu': (1024, 512, 512, 392),
    'isis': (1536, 512, 512, 512),
}
FCU_WINDOWS = [('spd', 0.30), ('hdg', 0.12), ('alt', -0.10), ('vs', -0.28)]
for i, (name, _) in enumerate(FCU_WINDOWS):
    SLOTS['fcu_' + name] = (1024 + i * 128, 920, 128, 52)


def atlas_uv(rect):
    x, y, w, h = rect
    u0, u1 = x / ATLAS_W, (x + w) / ATLAS_W
    v_top, v_bot = 1 - y / ATLAS_H, 1 - (y + h) / ATLAS_H
    # bottom-left, bottom-right, top-right, top-left as the crew sees them
    return [(u0, v_bot), (u1, v_bot), (u1, v_top), (u0, v_top)]


def screen_quad(part, centre, right, up, w, h, rect):
    hw, hh = right * (w / 2), up * (h / 2)
    pts = [centre - hw - hh, centre + hw - hh, centre + hw + hh, centre - hw + hh]
    part.quad(pts, M_SCREEN, atlas_uv(rect))


M_SCREEN = bpy.data.materials.new('screen')
M_SCREEN.use_nodes = True
bs = M_SCREEN.node_tree.nodes.get('Principled BSDF')
bs.inputs['Base Color'].default_value = (0, 0, 0, 1)
bs.inputs['Emission Color'].default_value = (1, 1, 1, 1)
bs.inputs['Emission Strength'].default_value = 1.0

p = Part('screens')
for name, (x, z, s) in DISPLAYS.items():
    screen_quad(p, face_point(x, z, 0.0125), RIGHT, FACE_UP, s, s, SLOTS[name])
for side in (1, -1):
    rot = tilt_x(22)
    n = (rot @ Vector((0, 0, 1, 0))).to_3d()
    fwd = (rot @ Vector((0, -1, 0, 0))).to_3d()
    c = Vector((side * 0.112, -0.58, PED_TOP + 0.05)) + n * 0.0262 + fwd * 0.055
    screen_quad(p, c, RIGHT, fwd, 0.105, 0.080, SLOTS['mcdu'])
for name, x in FCU_WINDOWS:
    screen_quad(p, Vector((x, FCU_Y + 0.0045, -0.280)), RIGHT, Vector((0, 0, 1)), 0.064, 0.026, SLOTS['fcu_' + name])
screens = p.finish()


# ── Join, unwrap, bake ─────────────────────────────────────────────────────────────────────────────────────────────


def select_only(obs, active=None):
    bpy.ops.object.select_all(action='DESELECT')
    for o in obs:
        o.select_set(True)
    bpy.context.view_layer.objects.active = active or obs[0]


select_only(static_parts, static_parts[0])
bpy.ops.object.join()
cockpit = bpy.context.view_layer.objects.active
cockpit.name = 'cockpit'
cockpit.data.name = 'cockpit'

baked = [cockpit, seat_cpt] + sticks + yokes
for o in baked:
    for uvl in list(o.data.uv_layers):
        o.data.uv_layers.remove(uvl)
    o.data.uv_layers.new(name='UVMap')

# One shared UV space for every baked object (multi-object edit packs them together).
select_only(baked, cockpit)
bpy.ops.object.mode_set(mode='EDIT')
bpy.ops.mesh.select_all(action='SELECT')
bpy.ops.uv.smart_project(angle_limit=math.radians(55), island_margin=0.0015, area_weight=0.0, correct_aspect=True, scale_to_bounds=False)
bpy.ops.object.mode_set(mode='OBJECT')
for o in baked + [screens]:
    o.data.shade_flat() if hasattr(o.data, 'shade_flat') else None

# Daylight: a bright overcast-ish sky (horizon brightest), dull ground below the horizon.
world = bpy.data.worlds.new('sky')
scene.world = world
world.use_nodes = True
wn = world.node_tree.nodes
wl = world.node_tree.links
bg = wn.get('Background')
coord = wn.new('ShaderNodeTexCoord')
sep = wn.new('ShaderNodeSeparateXYZ')
ramp = wn.new('ShaderNodeValToRGB')
wl.new(coord.outputs['Generated'], sep.inputs[0])
wl.new(sep.outputs['Z'], ramp.inputs['Fac'])
# Generated coordinates for the world are the view direction: map z from -1..1 onto the ramp (0.5 = horizon).
mr = wn.new('ShaderNodeMapRange')
mr.inputs['From Min'].default_value = -1.0
mr.inputs['From Max'].default_value = 1.0
wl.new(sep.outputs['Z'], mr.inputs['Value'])
wl.new(mr.outputs['Result'], ramp.inputs['Fac'])
els = ramp.color_ramp.elements
els[0].position = 0.0
els[0].color = (0.10, 0.09, 0.08, 1)
els[1].position = 1.0
els[1].color = (0.34, 0.48, 0.80, 1)
e = els.new(0.47)
e.color = (0.22, 0.20, 0.18, 1)
e = els.new(0.51)
e.color = (1.0, 1.0, 1.02, 1)
e = els.new(0.62)
e.color = (0.72, 0.80, 0.95, 1)
wl.new(ramp.outputs['Color'], bg.inputs['Color'])
bg.inputs['Strength'].default_value = 1.6

scene.render.engine = 'CYCLES'
scene.cycles.samples = SAMPLES
try:
    prefs = bpy.context.preferences.addons['cycles'].preferences
    for kind in ('OPTIX', 'CUDA', 'HIP', 'METAL', 'ONEAPI'):
        try:
            prefs.compute_device_type = kind
        except TypeError:
            continue
        prefs.get_devices()
        gpus = [d for d in prefs.devices if d.type == kind]
        if gpus:
            for d in prefs.devices:
                d.use = d.type == kind
            scene.cycles.device = 'GPU'
            print('cockpit: baking on', kind, [d.name for d in gpus])
            break
except Exception as err:  # CPU is fine, just slower
    print('cockpit: GPU unavailable, using CPU', err)


def preview(path, look=(0, -10), samples=48):
    """Render from the captain's eye; look = (azimuth left of the nose, elevation) in degrees."""
    cam_data = bpy.data.cameras.new('eye')
    cam_data.angle = 80 * D2R
    cam_data.clip_start = 0.02
    cam = bpy.data.objects.new('eye', cam_data)
    scene.collection.objects.link(cam)
    cam.location = (EYE_X, 0.0, 0.0)
    # Blender cameras look down -Z: tilting 90° about X looks along +Y, then 180° about Z faces the nose (-Y).
    cam.rotation_euler = ((90 + look[1]) * D2R, 0, (180 + look[0]) * D2R)
    scene.camera = cam
    scene.render.resolution_x, scene.render.resolution_y = 1600, 900
    scene.cycles.samples = samples
    scene.cycles.use_denoising = True
    scene.view_settings.view_transform = 'Standard'
    scene.render.filepath = path
    seat_cpt.hide_render = True
    bpy.ops.render.render(write_still=True)
    seat_cpt.hide_render = False
    bpy.data.objects.remove(cam)
    scene.cycles.samples = SAMPLES


if STAGE == 'geometry':
    for o in sticks:
        o.hide_render = True
    if PREVIEW:
        preview(PREVIEW)
        preview(PREVIEW.replace('.png', '_left.png'), (65, -12))
        preview(PREVIEW.replace('.png', '_right.png'), (-60, -15))
        preview(PREVIEW.replace('.png', '_up.png'), (0, 45))
        preview(PREVIEW.replace('.png', '_down.png'), (-10, -50))
        preview(PREVIEW.replace('.png', '_panel.png'), (-8, -28))
    sys.exit(0)

img = bpy.data.images.new('cockpit_bake', BAKE_SIZE, BAKE_SIZE, alpha=False, float_buffer=True)
for o in baked:
    for i, m in enumerate(o.data.materials):
        if m is None:
            o.data.materials[i] = M_LINING
for m in {m for o in baked for m in o.data.materials}:
    nt = m.node_tree
    node = nt.nodes.new('ShaderNodeTexImage')
    node.image = img
    nt.nodes.active = node

scene.render.bake.use_pass_direct = True
scene.render.bake.use_pass_indirect = True
scene.render.bake.use_pass_color = True
scene.render.bake.margin = 10
scene.render.bake.margin_type = 'EXTEND'
scene.cycles.max_bounces = 6
scene.cycles.diffuse_bounces = 4

# Pass 1: the static flight deck, with neither control type casting shadows (the app shows one or the other).
screens.hide_render = True
for o in sticks + yokes:
    o.hide_render = True
select_only([cockpit, seat_cpt], cockpit)
bpy.ops.object.bake(type='DIFFUSE', pass_filter={'DIRECT', 'INDIRECT', 'COLOR'}, use_clear=True, margin=10)
# Pass 2: the controls themselves, lit by the finished room.
for o in sticks + yokes:
    o.hide_render = False
select_only(sticks + yokes, sticks[0])
bpy.ops.object.bake(type='DIFFUSE', pass_filter={'DIRECT', 'INDIRECT', 'COLOR'}, use_clear=False, margin=10)

# Normalise exposure into the 8-bit range (the app's shader scales by daylight anyway) and write sRGB JPEG.
import numpy as np  # noqa: E402  (bundled with Blender)

px = np.empty(BAKE_SIZE * BAKE_SIZE * 4, dtype=np.float32)
img.pixels.foreach_get(px)
px = px.reshape(-1, 4)


def smooth(rgb, n, passes=2):
    """Edge-preserving 3x3 smoothing of bake noise (neighbours of very different brightness barely mix)."""
    img = rgb.reshape(n, n, 3)
    for _ in range(passes):
        lum = img @ np.array([0.2126, 0.7152, 0.0722], dtype=np.float32)
        acc = np.zeros_like(img)
        wsum = np.zeros((n, n, 1), dtype=np.float32)
        for dy in (-1, 0, 1):
            for dx in (-1, 0, 1):
                sh = np.roll(np.roll(img, dy, 0), dx, 1)
                sl = np.roll(np.roll(lum, dy, 0), dx, 1)
                k = 1.0 if dx == dy == 0 else (0.6 if dx == 0 or dy == 0 else 0.4)
                w = (k * np.exp(-(((sl - lum) / (0.15 * lum + 0.003)) ** 2)))[..., None].astype(np.float32)
                acc += sh * w
                wsum += w
        img = acc / wsum
    return img.reshape(-1, 3)


px[:, :3] = smooth(px[:, :3], BAKE_SIZE)
lum = px[:, :3] @ np.array([0.2126, 0.7152, 0.0722], dtype=np.float32)
valid = lum > 1e-5
gain = float(0.92 / max(np.percentile(lum[valid], 99.5), 1e-4))
lin = np.clip(px[:, :3] * gain, 0, 1)
srgb_px = np.where(lin <= 0.0031308, lin * 12.92, 1.055 * np.power(lin, 1 / 2.4) - 0.055)
out = np.concatenate([srgb_px, np.ones((srgb_px.shape[0], 1), np.float32)], axis=1).astype(np.float32)
tex = bpy.data.images.new('cockpit', BAKE_SIZE, BAKE_SIZE, alpha=False, float_buffer=False)
tex.colorspace_settings.name = 'sRGB'
tex.pixels.foreach_set(out.ravel())
jpg = os.path.join(os.path.dirname(OUT), 'cockpit_bake.jpg')
tex.filepath_raw = jpg
tex.file_format = 'JPEG'
scene.render.image_settings.quality = 90
tex.save()
tex = bpy.data.images.load(jpg, check_existing=False)
tex.name = 'cockpit'

# Final material: the baked texture only.
final = bpy.data.materials.new('cockpit')
final.use_nodes = True
nt = final.node_tree
tn = nt.nodes.new('ShaderNodeTexImage')
tn.image = tex
pb = nt.nodes.get('Principled BSDF')
nt.links.new(tn.outputs['Color'], pb.inputs['Base Color'])
pb.inputs['Roughness'].default_value = 1.0
for o in baked:
    o.data.materials.clear()
    o.data.materials.append(final)
    o.data.polygons.foreach_set('material_index', [0] * len(o.data.polygons))
screens.hide_render = False

if PREVIEW:
    # Unlit preview of the bake: what the app shows at midday.
    em = nt.nodes.new('ShaderNodeEmission')
    nt.links.new(tn.outputs['Color'], em.inputs['Color'])
    out_node = nt.nodes.get('Material Output')
    old = out_node.inputs['Surface'].links[0].from_socket
    nt.links.new(em.outputs['Emission'], out_node.inputs['Surface'])
    for o in yokes:
        o.hide_render = True
    preview(PREVIEW, samples=16)
    preview(PREVIEW.replace('.png', '_left.png'), (65, -12), samples=16)
    preview(PREVIEW.replace('.png', '_right.png'), (-60, -15), samples=16)
    preview(PREVIEW.replace('.png', '_up.png'), (0, 45), samples=16)
    preview(PREVIEW.replace('.png', '_back.png'), (-140, -5), samples=16)
    for o in yokes:
        o.hide_render = False
    nt.links.new(old, out_node.inputs['Surface'])
    nt.nodes.remove(em)

# ── Export ─────────────────────────────────────────────────────────────────────────────────────────────────────────

select_only([cockpit, screens, seat_cpt] + sticks + yokes, cockpit)
os.makedirs(os.path.dirname(OUT), exist_ok=True)
bpy.ops.export_scene.gltf(
    filepath=OUT,
    export_format='GLB',
    use_selection=True,
    export_yup=True,
    export_apply=True,
    export_texcoords=True,
    export_normals=False,
    export_materials='EXPORT',
    export_image_format='AUTO',
    export_cameras=False,
    export_lights=False,
    export_animations=False,
    export_extras=False,
    export_draco_mesh_compression_enable=True,
    export_draco_mesh_compression_level=7,
    export_draco_position_quantization=16,
    export_draco_texcoord_quantization=14,
)
os.remove(jpg)
meta = {
    'eye': {'captain': [EYE_X, 0, 0]},
    'atlas': {'width': ATLAS_W, 'height': ATLAS_H, 'slots': SLOTS},
    'exposureGain': gain,
    'shellRadius': 1.86 + 0.07,
    'shellCentreBelowEye': 0.60,
}
with open(OUT.replace('.glb', '.json'), 'w') as fh:
    json.dump(meta, fh, indent=2)
print('cockpit: wrote', OUT, 'gain', round(gain, 3))
