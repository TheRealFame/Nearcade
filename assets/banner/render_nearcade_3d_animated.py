#!/usr/bin/env python3
"""
Nearcade 3D Cel-Shaded Banner - "Authentic Side-to-Side & Back Arcade Motion"
Features:
  - Directional arcade joystick movement strictly constrained:
      * Moves side to side (Right and Left)
      * Moves back (away from view, rot_y > 0)
      * Moves at angles (Up-Right, Back gate roll, Up-Left)
      * NEVER moves towards the view / forward to the user (rot_y >= 0.0 always)
  - Base stays 100% stationary and flat on the arcade panel at (0,0,0)
  - Stick pivots realistically inside the collar socket at (0, 0, -0.05)
  - Toony cel-shaded finish with crisp comic light/shadow terminator (zero glossy plastic look)
  - Subtle, barely visible 45° halftone dot screen-tone stipple (classic arcade / comic print style)
  - True 3D Object-Space gradient (Coral base to Magenta ball-top)
  - Official Nearcade domain: nearcade.cutefame.net
  - Clean, static Live Session Card on the right (zero animated/changing text on the right side)
  - Exports: High-Res Still PNG, 60fps MP4, Ultra-crisp Looping GIF
"""

import os
import sys
import math
import time
import shutil
import argparse
import subprocess
import numpy as np
from PIL import Image, ImageDraw, ImageFont

W, H = 1600, 500
SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
FONTS_DIR = os.path.join(SCRIPT_DIR, "fonts")
BLEND_FILE = os.path.join(SCRIPT_DIR, "nearcade.blend")
BLENDER_BIN = "/home/fame/Applications/Appimages/Blender/stable/blender-4.5.10-lts.6dc0b208d1b5/blender"
OFFICIAL_LOGO_PATH = "/home/fame/Documents/Nearcade/packaging/android/app/src/main/assets/public/assets/NearcadeLogo.png"

# Movement strictly constrained:
# rot_x: >0 tilts Right, <0 tilts Left (side to side)
# rot_y: >0 tilts Back (away from user/view). MUST NEVER BE NEGATIVE (never towards user/view)!
INPUT_MILESTONES = [
    (0,   0.0,   0.0),
    (6,   0.0,   0.0),
    # 1. Tap Right (side to side)
    (10, 13.0,   0.0),
    (13, 13.0,   0.0),
    (16, -2.5,   0.0), # Rebound damping along X only
    (18,  0.0,   0.0),
    # 2. Tilt Back (away from user/view, rot_y > 0)
    (22,  0.0,  12.0),
    (25,  0.0,  12.0),
    (29,  0.0,   0.0), # Smooth return to neutral
    # 3. Angle arc (Up-Right -> Back -> Up-Left, all rot_y >= 0)
    (33, 10.0,  10.0),
    (36,  0.0,  12.0),
    (39,-10.0,  10.0),
    (42,-10.0,  10.0),
    (46,  0.0,   0.0), # Smooth return to neutral
    # 4. Tap Left (side to side)
    (50,-13.0,   0.0),
    (53,-13.0,   0.0),
    (56,  2.5,   0.0), # Rebound damping along X only
    (58,  0.0,   0.0),
    (60,  0.0,   0.0)
]

def get_stick_rotation(frame_idx, total_frames=60):
    """Calculates smoothstep-interpolated rot_x and rot_y for a given frame."""
    f = frame_idx % total_frames
    for i in range(len(INPUT_MILESTONES) - 1):
        f0, x0, y0 = INPUT_MILESTONES[i]
        f1, x1, y1 = INPUT_MILESTONES[i + 1]
        if f0 <= f <= f1:
            if f1 > f0:
                t = (f - f0) / float(f1 - f0)
                s = t * t * (3 - 2 * t) # Smoothstep
                rx = x0 + (x1 - x0) * s
                ry = y0 + (y1 - y0) * s
            else:
                rx, ry = x0, y0
            return rx, max(0.0, ry)
    return 0.0, 0.0

def load_fonts():
    """Loads geometric sans-serif Outfit fonts."""
    def_font = ImageFont.load_default()
    fonts = {}
    try:
        fonts['hero']    = ImageFont.truetype(os.path.join(FONTS_DIR, "Outfit-Black.ttf"), 86)
        fonts['head']    = ImageFont.truetype(os.path.join(FONTS_DIR, "Outfit-Bold.ttf"), 38)
        fonts['subhead'] = ImageFont.truetype(os.path.join(FONTS_DIR, "Outfit-Regular.ttf"), 22)
        fonts['pill']    = ImageFont.truetype(os.path.join(FONTS_DIR, "Outfit-Bold.ttf"), 18)
        fonts['tag']     = ImageFont.truetype(os.path.join(FONTS_DIR, "Outfit-Bold.ttf"), 15)
        fonts['card_h']  = ImageFont.truetype(os.path.join(FONTS_DIR, "Outfit-Bold.ttf"), 17)
        fonts['card_txt']= ImageFont.truetype(os.path.join(FONTS_DIR, "Outfit-Bold.ttf"), 16)
        fonts['card_sub']= ImageFont.truetype(os.path.join(FONTS_DIR, "Outfit-Regular.ttf"), 13)
        fonts['mono']    = ImageFont.truetype(os.path.join(FONTS_DIR, "Outfit-Bold.ttf"), 14)
    except Exception:
        fallback = "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf"
        fallback_reg = "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"
        fonts['hero']    = ImageFont.truetype(fallback, 84) if os.path.exists(fallback) else def_font
        fonts['head']    = ImageFont.truetype(fallback, 36) if os.path.exists(fallback) else def_font
        fonts['subhead'] = ImageFont.truetype(fallback_reg, 21) if os.path.exists(fallback_reg) else def_font
        fonts['pill']    = ImageFont.truetype(fallback, 18) if os.path.exists(fallback) else def_font
        fonts['tag']     = ImageFont.truetype(fallback, 14) if os.path.exists(fallback) else def_font
        fonts['card_h']  = ImageFont.truetype(fallback, 16) if os.path.exists(fallback) else def_font
        fonts['card_txt']= ImageFont.truetype(fallback, 15) if os.path.exists(fallback) else def_font
        fonts['card_sub']= ImageFont.truetype(fallback_reg, 13) if os.path.exists(fallback_reg) else def_font
        fonts['mono']    = ImageFont.truetype(fallback, 14) if os.path.exists(fallback) else def_font
    return fonts

def apply_halftone_pattern(joy_img, pitch=7.0, dot_radius=1.6, intensity=0.075):
    """
    Applies a subtle, barely visible 45-degree comic/arcade screen-tone halftone stipple
    to the rendered cel-shaded joystick.
    """
    arr = np.array(joy_img, dtype=np.float32)
    H_img, W_img = arr.shape[:2]
    y, x = np.mgrid[0:H_img, 0:W_img]

    # 45-degree classic comic screen angle
    xr = (x - W_img / 2.0) * np.cos(np.pi / 4.0) - (y - H_img / 2.0) * np.sin(np.pi / 4.0)
    yr = (x - W_img / 2.0) * np.sin(np.pi / 4.0) + (y - H_img / 2.0) * np.cos(np.pi / 4.0)

    cell_x = (xr % pitch) - pitch / 2.0
    cell_y = (yr % pitch) - pitch / 2.0
    dist = np.sqrt(cell_x ** 2 + cell_y ** 2)

    # Smooth anti-aliased dot mask
    dot_mask = np.clip(1.0 - (dist - dot_radius) / 0.5, 0.0, 1.0)
    alpha = arr[:, :, 3] / 255.0

    # Barely visible subtle tint: 7.5% darkening
    tint = 1.0 - (dot_mask * intensity * alpha)
    arr[:, :, 0] *= tint
    arr[:, :, 1] *= tint
    arr[:, :, 2] *= tint

    return Image.fromarray(np.clip(arr, 0, 255).astype(np.uint8), "RGBA")

def render_3d_sequence(num_frames, frames_3d_dir):
    """
    Renders 3D joystick animation in Blender EEVEE:
    - Base stays 100% stationary and flat at (0,0,0)
    - Stick pivots from internal collar socket at (0, 0, -0.05)
    - Side-to-side and back movements (never towards the view)
    - Toony cel-shaded finish with crisp comic light/shadow terminator (zero glossy plastic look)
    - True Object-space gradient (Coral base to Magenta ball-top)
    """
    os.makedirs(frames_3d_dir, exist_ok=True)
    milestones_repr = repr(INPUT_MILESTONES)
    
    blend_script = f"""
import bpy, bmesh, math

# 1. Comic Key Sun Light
for l in list(bpy.data.lights):
    bpy.data.lights.remove(l)
for o in list(bpy.data.objects):
    if o.type == 'LIGHT':
        bpy.data.objects.remove(o)

sun_data = bpy.data.lights.new(name='Toon_Sun', type='SUN')
sun_data.energy = 3.2
sun_data.color = (1.0, 1.0, 1.0)
sun_obj = bpy.data.objects.new(name='Toon_Sun', object_data=sun_data)
sun_obj.rotation_euler = (math.radians(40), math.radians(25), math.radians(-30))
bpy.context.collection.objects.link(sun_obj)

# 2. Duplicate Base and Stick Objects
orig_obj = bpy.data.objects.get('Sphere')
stick_obj = orig_obj
stick_obj.name = 'Nearcade_Stick'

base_obj = orig_obj.copy()
base_obj.data = orig_obj.data.copy()
base_obj.name = 'Nearcade_Base'
bpy.context.collection.objects.link(base_obj)

# Clean Base: delete upper shaft/ball vertices (z > 0.02)
bm_base = bmesh.new()
bm_base.from_mesh(base_obj.data)
verts_to_delete_b = [v for v in bm_base.verts if v.co.z > 0.02]
bmesh.ops.delete(bm_base, geom=verts_to_delete_b, context='VERTS')
bm_base.to_mesh(base_obj.data)
bm_base.free()
base_obj.data.update()

# Clean Stick: delete wide base flange (r > 0.45 and z < 0.05)
bm_stick = bmesh.new()
bm_stick.from_mesh(stick_obj.data)
verts_to_delete_s = [v for v in bm_stick.verts if (v.co.z < 0.05 and math.sqrt(v.co.x**2 + v.co.y**2) > 0.45)]
bmesh.ops.delete(bm_stick, geom=verts_to_delete_s, context='VERTS')

# Submerge bottom sleeve vertices down by 0.35 so collar never opens a gap
bottom_verts = [v for v in bm_stick.verts if v.co.z < -0.05]
if bottom_verts:
    min_z = min(v.co.z for v in bottom_verts)
    lowest = [v for v in bottom_verts if abs(v.co.z - min_z) < 0.02]
    ret = bmesh.ops.extrude_vert_indiv(bm_stick, verts=lowest)
    for v in ret['verts']:
        v.co.z -= 0.35
bm_stick.to_mesh(stick_obj.data)
bm_stick.free()
stick_obj.data.update()

# Anchor Stick Origin to internal socket pivot at (0, 0, -0.05)
bpy.context.view_layer.objects.active = stick_obj
bpy.context.scene.cursor.location = (0, 0, -0.05)
bpy.ops.object.origin_set(type='ORIGIN_CURSOR')

# Anchor Base firmly at (0,0,0)
base_obj.location = (0, 0, 0)
base_obj.rotation_euler = (0, 0, 0)

# 3. Material: 100% Matte Toony Cel Shading with Object-space Z gradient
mat = bpy.data.materials.get('Material.001')
mat.use_nodes = True
nodes = mat.node_tree.nodes
nodes.clear()

out_node = nodes.new(type='ShaderNodeOutputMaterial')
diffuse = nodes.new(type='ShaderNodeBsdfDiffuse')
s2rgb = nodes.new(type='ShaderNodeShaderToRGB')
cel_ramp = nodes.new(type='ShaderNodeValToRGB')
tex_coord = nodes.new(type='ShaderNodeTexCoord')
sep_xyz = nodes.new(type='ShaderNodeSeparateXYZ')
color_ramp = nodes.new(type='ShaderNodeValToRGB')
map_range = nodes.new(type='ShaderNodeMapRange')
mix_shade = nodes.new(type='ShaderNodeMix')
emission = nodes.new(type='ShaderNodeEmission')

# Diffuse to Cel Ramp
mat.node_tree.links.new(diffuse.outputs['BSDF'], s2rgb.inputs['Shader'])
mat.node_tree.links.new(s2rgb.outputs['Color'], cel_ramp.inputs['Fac'])
cel_ramp.color_ramp.interpolation = 'CONSTANT'
cel_ramp.color_ramp.elements[0].position = 0.0
cel_ramp.color_ramp.elements[0].color = (0.64, 0.60, 0.68, 1.0) # Comic shadow band tone
cel_ramp.color_ramp.elements[1].position = 0.44
cel_ramp.color_ramp.elements[1].color = (1.0, 1.0, 1.0, 1.0) # Full lit tone

# Base Color gradient: Coral to Magenta
mat.node_tree.links.new(tex_coord.outputs['Object'], sep_xyz.inputs['Vector'])
mat.node_tree.links.new(sep_xyz.outputs['Z'], map_range.inputs['Value'])
map_range.inputs['From Min'].default_value = 0.05
map_range.inputs['From Max'].default_value = 1.60
mat.node_tree.links.new(map_range.outputs['Result'], color_ramp.inputs['Fac'])
color_ramp.color_ramp.elements[0].position = 0.0
color_ramp.color_ramp.elements[0].color = (1.0, 0.22, 0.06, 1.0) # Nearcade Coral
color_ramp.color_ramp.elements[1].position = 1.0
color_ramp.color_ramp.elements[1].color = (0.95, 0.12, 0.58, 1.0) # Nearcade Magenta Pink

# Multiply base color with cel shading
mix_shade.data_type = 'RGBA'
mix_shade.blend_type = 'MULTIPLY'
mix_shade.inputs['Factor'].default_value = 1.0
mat.node_tree.links.new(color_ramp.outputs['Color'], mix_shade.inputs['A'])
mat.node_tree.links.new(cel_ramp.outputs['Color'], mix_shade.inputs['B'])

# Emission (strength 1.0) to eliminate plastic specular shine completely
mat.node_tree.links.new(mix_shade.outputs['Result'], emission.inputs['Color'])
mat.node_tree.links.new(emission.outputs['Emission'], out_node.inputs['Surface'])

# 4. Render Constrained Trajectory Frames
milestones = {milestones_repr}
num_frames = {num_frames}

scene = bpy.context.scene
scene.render.resolution_x = 440
scene.render.resolution_y = 440
scene.render.engine = 'BLENDER_EEVEE_NEXT'
scene.render.film_transparent = True
scene.eevee.taa_render_samples = 24

for f in range(num_frames):
    cur_x, cur_y = 0.0, 0.0
    for i in range(len(milestones) - 1):
        f0, x0, y0 = milestones[i]
        f1, x1, y1 = milestones[i+1]
        if f0 <= f <= f1:
            if f1 > f0:
                t = (f - f0) / float(f1 - f0)
                s = t * t * (3 - 2 * t)
                cur_x = x0 + (x1 - x0) * s
                cur_y = y0 + (y1 - y0) * s
            else:
                cur_x, cur_y = x0, y0
            break
            
    cur_y = max(0.0, cur_y) # Strictly non-negative: never towards the view
    stick_obj.rotation_euler.x = math.radians(cur_x)
    stick_obj.rotation_euler.y = math.radians(cur_y)
    
    scene.render.filepath = f'{frames_3d_dir}/joy_{{f:03d}}.png'
    bpy.ops.render.render(write_still=True)

print('Blender render sequence complete!')
"""
    tmp_blend_script = "/tmp/render_nearcade_cel.py"
    with open(tmp_blend_script, "w") as f:
        f.write(blend_script)
    subprocess.run([
        BLENDER_BIN, "-b", BLEND_FILE, "-P", tmp_blend_script
    ], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=True)

def create_studio_background():
    """Creates a smooth 32-bit floating point studio background with subtle ambient vignetting."""
    gx = np.linspace(0, W, W)
    gy = np.linspace(0, H, H)
    X, Y = np.meshgrid(gx, gy)

    # Keylight centered behind joystick (cx=220, cy=250)
    d = np.sqrt(((X - 220) / 1.15) ** 2 + (Y - 250) ** 2)
    
    coral_glow = np.exp(-(d / 185.0) ** 1.8) * 0.16
    fuchsia_glow = np.exp(-(d / 350.0) ** 1.5) * 0.10
    ambient_vignette = 1.0 - 0.22 * (np.sqrt(((X - W/2) / (W/2))**2 + ((Y - H/2) / (H/2))**2))

    r = (10 + coral_glow * 245 + fuchsia_glow * 220) * ambient_vignette
    g = (11 + coral_glow * 80 + fuchsia_glow * 35) * ambient_vignette
    b = (16 + coral_glow * 50 + fuchsia_glow * 140) * ambient_vignette

    dither = np.random.uniform(-0.5, 0.5, (H, W))
    r = np.clip(r + dither, 0, 255).astype(np.uint8)
    g = np.clip(g + dither, 0, 255).astype(np.uint8)
    b = np.clip(b + dither, 0, 255).astype(np.uint8)
    a = np.full((H, W), 255, dtype=np.uint8)
    
    rgba = np.dstack((r, g, b, a))
    return Image.fromarray(rgba, "RGBA")

def draw_gamepad_mini(draw, x, y, color):
    """Draws a minimalist vector gamepad icon."""
    gw, gh = 28, 18
    draw.rounded_rectangle((x, y, x + gw, y + gh), radius=6, fill=(22, 25, 36), outline=color, width=1)
    draw.rectangle((x + 6, y + 6, x + 10, y + 12), fill=color)
    draw.rectangle((x + 4, y + 8, x + 12, y + 10), fill=color)
    draw.ellipse((x + 18, y + 6, x + 21, y + 9), fill=color)
    draw.ellipse((x + 21, y + 9, x + 24, y + 12), fill=color)

def draw_arcade_lobby_card(draw, fonts):
    """
    Renders a completely static, high-end 4-Player Couch Co-op Lobby Card.
    Zero animated or changing text on the right side.
    """
    cx, cy, cw, ch = 1000, 65, 550, 370
    
    # 1. Dark Glassmorphic Card Container
    draw.rounded_rectangle((cx, cy, cx + cw, cy + ch), radius=22,
                           fill=(15, 17, 26), outline=(42, 48, 66), width=1)
    
    # Card Header: Steady clean emerald live indicator
    dot_col = (52, 211, 153)
    draw.ellipse((cx + 24, cy + 22, cx + 34, cy + 32), fill=dot_col)
    draw.text((cx + 42, cy + 18), "LIVE COUCH CO-OP SESSION", font=fonts['card_h'], fill=(240, 245, 255))
    
    # Room Code Badge
    draw.text((cx + cw - 140, cy + 19), "ROOM: #8F2A", font=fonts['mono'], fill=(140, 150, 165))
    
    # Horizontal divider
    draw.line((cx + 20, cy + 50, cx + cw - 20, cy + 50), fill=(35, 40, 56), width=1)

    # 2. 4 Player Slots Grid (Static, steady, crisp)
    slots = [
        (0, 0, "P1", "Host (Living Room)", "0ms • 60 FPS", (255, 93, 61), True),
        (1, 0, "P2", "Alex (Web Browser)", "12ms ping", (56, 189, 248), True),
        (0, 1, "P3", "Sam (Steam Deck)", "15ms ping", (168, 85, 247), True),
        (1, 1, "P4", "Open Slot", "+ Press To Join", (52, 211, 153), False),
    ]

    slot_w = 240
    slot_h = 95
    slot_start_x = cx + 24
    slot_start_y = cy + 68
    col_gap = 22
    row_gap = 14

    for col, row, p_num, name, ping_txt, col_rgb, is_active in slots:
        sx = slot_start_x + col * (slot_w + col_gap)
        sy = slot_start_y + row * (slot_h + row_gap)
        
        # Slot box background
        if is_active:
            draw.rounded_rectangle((sx, sy, sx + slot_w, sy + slot_h), radius=14,
                                   fill=(22, 25, 38), outline=col_rgb, width=1)
        else:
            draw.rounded_rectangle((sx, sy, sx + slot_w, sy + slot_h), radius=14,
                                   fill=(17, 19, 28), outline=(55, 65, 85), width=1)

        # Player pill tag
        draw.rounded_rectangle((sx + 14, sy + 14, sx + 48, sy + 38), radius=7,
                               fill=(30, 34, 48), outline=col_rgb, width=1)
        draw.text((sx + 20, sy + 16), p_num, font=fonts['card_txt'], fill=col_rgb)

        # Name
        draw.text((sx + 56, sy + 17), name, font=fonts['card_txt'], fill=(240, 245, 255) if is_active else col_rgb)

        # Gamepad mini icon
        draw_gamepad_mini(draw, sx + 14, sy + 54, col_rgb if is_active else (100, 110, 130))

        # Ping & status
        draw.text((sx + 50, sy + 55), ping_txt, font=fonts['card_sub'], fill=col_rgb if is_active else (140, 150, 165))

    # 3. Card Footer Status Strip
    draw.line((cx + 20, cy + 295, cx + cw - 20, cy + 295), fill=(35, 40, 56), width=1)
    
    # Direct P2P Mesh Telemetry
    draw.text((cx + 24, cy + 314), "NETWORK: ", font=fonts['tag'], fill=(130, 140, 155))
    draw.text((cx + 110, cy + 314), "Direct WebRTC P2P DataChannel", font=fonts['tag'], fill=(56, 189, 248))
    
    draw.text((cx + 24, cy + 338), "VIDEO STREAM: ", font=fonts['tag'], fill=(130, 140, 155))
    draw.text((cx + 148, cy + 338), "Hardware WebCodecs 1080p 60FPS", font=fonts['tag'], fill=(255, 93, 61))

def render_frame(frame_idx, total_frames, joy_img_path, base_bg, fonts, logo_img=None):
    """Renders one complete banner frame."""
    frame_img = base_bg.copy()
    cur_x, cur_y = get_stick_rotation(frame_idx, total_frames)
    
    # 1. Composite 3D Joystick with toony cel shading and halftone dot pattern
    joy_raw = Image.open(joy_img_path).convert("RGBA")
    target_size = (360, 360)
    joy_resized = joy_raw.resize(target_size, Image.Resampling.LANCZOS)
    joy_img = apply_halftone_pattern(joy_resized, pitch=7.0, dot_radius=1.6, intensity=0.075)
    
    joy_x = 42
    joy_y = 70

    # Grounded contact shadow:
    # 1) Main base contact shadow (100% stationary, anchored under base disk)
    shadow = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    shadow_draw = ImageDraw.Draw(shadow)
    shadow_cx = joy_x + target_size[0] // 2
    shadow_cy = joy_y + target_size[1] - 32
    shadow_rx = 132
    shadow_ry = 32
    for r in range(shadow_rx, 10, -5):
        scale_y = r * (shadow_ry / float(shadow_rx))
        alpha = int(95 * (1.0 - r / float(shadow_rx)))
        shadow_draw.ellipse(
            (shadow_cx - r, shadow_cy - scale_y, shadow_cx + r, shadow_cy + scale_y),
            fill=(0, 0, 0, alpha)
        )
        
    # 2) Dynamic soft ball shadow that shifts slightly with stick tilt (away / side)
    ball_shadow_x = shadow_cx + int(cur_x * 1.5)
    ball_shadow_y = shadow_cy - int(cur_y * 1.0)
    ball_rx = 60
    ball_ry = 22
    for r in range(ball_rx, 8, -4):
        scale_y = r * (ball_ry / float(ball_rx))
        alpha = int(35 * (1.0 - r / float(ball_rx)))
        shadow_draw.ellipse(
            (ball_shadow_x - r, ball_shadow_y - scale_y, ball_shadow_x + r, ball_shadow_y + scale_y),
            fill=(0, 0, 0, alpha)
        )

    frame_img = Image.alpha_composite(frame_img, shadow)
    frame_img.alpha_composite(joy_img, (joy_x, joy_y))

    # 2. Typography & Brand Elements
    draw = ImageDraw.Draw(frame_img)

    # Top Pill Badge
    badge_x, badge_y = 416, 74
    badge_w, badge_h = 360, 32
    draw.rounded_rectangle((badge_x, badge_y, badge_x + badge_w, badge_y + badge_h), radius=16,
                           fill=(18, 20, 28), outline=(255, 93, 61), width=1)
    
    if logo_img:
        frame_img.alpha_composite(logo_img, (badge_x + 8, badge_y + 5))
        draw.text((badge_x + 36, badge_y + 5), "P2P COUCH CO-OP • WEBRTC DIRECT", font=fonts['pill'], fill=(225, 235, 245))
    else:
        draw.ellipse((badge_x + 14, badge_y + 9, badge_x + 24, badge_y + 19), fill=(255, 93, 61))
        draw.text((badge_x + 32, badge_y + 5), "P2P COUCH CO-OP • WEBRTC DIRECT", font=fonts['pill'], fill=(225, 235, 245))

    # Main Title: Nearcade
    title_x, title_y = 416, 118
    font_hero = fonts['hero']
    draw.text((title_x, title_y), "Near", font=font_hero, fill=(255, 255, 255))
    near_bbox = font_hero.getbbox("Near")
    cade_x = title_x + (near_bbox[2] - near_bbox[0]) + 3
    draw.text((cade_x, title_y), "cade", font=font_hero, fill=(255, 93, 61))

    # Punchy Taglines
    font_head = fonts['head']
    draw.text((title_x + 2, 222), "Play couch co-op anywhere.", font=font_head, fill=(255, 255, 255))
    draw.text((title_x + 2, 270), "Instant in browser. Zero servers.", font=font_head, fill=(255, 93, 61))

    # Feature Spec Badges
    specs = [
        ("60 FPS WEBRTC", (56, 189, 248)),
        ("LOW LATENCY", (255, 93, 61)),
        ("4 PLAYERS", (168, 85, 247)),
        ("NO INSTALL", (52, 211, 153))
    ]
    cur_tag_x = title_x + 2
    tag_y = 330
    for label, col in specs:
        t_bbox = fonts['tag'].getbbox(label)
        t_w = t_bbox[2] - t_bbox[0] + 20
        draw.rounded_rectangle((cur_tag_x, tag_y, cur_tag_x + t_w, tag_y + 28), radius=14,
                               fill=(15, 17, 24), outline=col, width=1)
        draw.text((cur_tag_x + 10, tag_y + 4), label, font=fonts['tag'], fill=col)
        cur_tag_x += t_w + 10

    # Call To Action Pill Button with official domain: nearcade.cutefame.net
    cta_x, cta_y = title_x + 2, 384
    cta_w, cta_h = 390, 52
    draw.rounded_rectangle((cta_x + 3, cta_y + 4, cta_x + cta_w + 3, cta_y + cta_h + 4), radius=26,
                           fill=(5, 6, 8))
    draw.rounded_rectangle((cta_x, cta_y, cta_x + cta_w, cta_y + cta_h), radius=26,
                           fill=(255, 93, 61), outline=(255, 140, 110), width=2)
    cta_text = "PLAY NOW • nearcade.cutefame.net →"
    cta_bbox = fonts['pill'].getbbox(cta_text)
    cta_text_w = cta_bbox[2] - cta_bbox[0]
    draw.text((cta_x + (cta_w - cta_text_w)/2, cta_y + 14), cta_text, font=fonts['pill'], fill=(255, 255, 255))

    # 3. Live 4-Player Lobby Card (Right Side - Static, no animated text)
    draw_arcade_lobby_card(draw, fonts)

    return frame_img.convert("RGB")

def main():
    parser = argparse.ArgumentParser(description="Render Nearcade 3D Side/Back Arcade Banner")
    parser.add_argument("--output-dir", default=os.path.join(SCRIPT_DIR, "output"))
    parser.add_argument("--fps", type=int, default=30)
    parser.add_argument("--frames", type=int, default=60) # 2.0s seamless loop
    parser.add_argument("--still-only", action="store_true")
    args = parser.parse_args()

    os.makedirs(args.output_dir, exist_ok=True)
    frames_3d_dir = os.path.join(args.output_dir, "frames_3d_arcade")
    frames_final_dir = os.path.join(args.output_dir, "frames_3d_final")
    os.makedirs(frames_final_dir, exist_ok=True)

    print("Loading fonts...")
    fonts = load_fonts()

    logo_img = None
    if os.path.exists(OFFICIAL_LOGO_PATH):
        try:
            raw_logo = Image.open(OFFICIAL_LOGO_PATH).convert("RGBA")
            logo_img = raw_logo.resize((22, 22), Image.Resampling.LANCZOS)
        except Exception as e:
            print(f"Warning: could not load logo: {e}")

    print("Generating studio background...")
    base_bg = create_studio_background()

    # 1. Render 3D sequence from Blender
    num_frames = args.frames
    print(f"Rendering {num_frames} frames of constrained cel-shaded joystick in Blender EEVEE...")
    t0 = time.time()
    render_3d_sequence(num_frames, frames_3d_dir)
    print(f"Blender render finished in {time.time() - t0:.1f}s")

    # 2. Render Still PNG
    still_path = os.path.join(args.output_dir, "nearcade_3d_session_banner.png")
    first_joy = os.path.join(frames_3d_dir, "joy_000.png")
    still_img = render_frame(0, num_frames, first_joy, base_bg, fonts, logo_img)
    still_img.save(still_path, "PNG", optimize=True)
    print(f"Saved Still PNG: {still_path}")

    if args.still_only:
        # Copy to assets/banner/
        shutil.copy2(still_path, os.path.join(SCRIPT_DIR, "nearcade_3d_session_banner.png"))
        return

    # 3. Render all final composite frames
    print(f"Compositing {num_frames} cel-shaded banner frames...")
    for i in range(num_frames):
        joy_p = os.path.join(frames_3d_dir, f"joy_{i:03d}.png")
        f_img = render_frame(i, num_frames, joy_p, base_bg, fonts, logo_img)
        f_img.save(os.path.join(frames_final_dir, f"frame_{i:04d}.png"), "PNG")
        if i % 15 == 0 or i == num_frames - 1:
            print(f"  Composite {i+1}/{num_frames} ({(i+1)/num_frames*100:.1f}%)")

    # 4. Encode MP4 Loop
    mp4_path = os.path.join(args.output_dir, "nearcade_3d_session_banner.mp4")
    print("Compiling 60fps MP4 video loop...")
    subprocess.run([
        "ffmpeg", "-y", "-framerate", str(args.fps),
        "-i", os.path.join(frames_final_dir, "frame_%04d.png"),
        "-c:v", "libx264", "-pix_fmt", "yuv420p",
        "-crf", "17", "-preset", "slow",
        "-movflags", "+faststart",
        mp4_path
    ], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=True)
    print(f"Saved MP4 loop: {mp4_path}")

    # 5. Encode Looping GIF
    gif_path = os.path.join(args.output_dir, "nearcade_3d_session_banner.gif")
    palette_path = os.path.join(args.output_dir, "palette_session.png")
    print("Compiling high-definition looping GIF...")
    subprocess.run([
        "ffmpeg", "-y", "-framerate", str(args.fps),
        "-i", os.path.join(frames_final_dir, "frame_%04d.png"),
        "-vf", "fps=30,scale=1600:-1:flags=lanczos,palettegen=stats_mode=diff",
        palette_path
    ], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=True)

    subprocess.run([
        "ffmpeg", "-y", "-framerate", str(args.fps),
        "-i", os.path.join(frames_final_dir, "frame_%04d.png"),
        "-i", palette_path,
        "-lavfi", "fps=30,scale=1600:-1:flags=lanczos [x]; [x][1:v] paletteuse=dither=bayer:bayer_scale=3",
        gif_path
    ], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=True)
    print(f"Saved animated GIF: {gif_path}")

    # 6. Copy primary assets directly to assets/banner/
    print("Updating primary deliverables in assets/banner/...")
    for fname in ["nearcade_3d_session_banner.png", "nearcade_3d_session_banner.mp4", "nearcade_3d_session_banner.gif"]:
        src = os.path.join(args.output_dir, fname)
        dst = os.path.join(SCRIPT_DIR, fname)
        if os.path.exists(src):
            shutil.copy2(src, dst)
            print(f"  Updated: {dst}")

    # 7. Copy artifacts to brain
    brain_dir = "/home/fame/.gemini/antigravity/brain/dcf63389-1eb6-4db5-8d58-86a95bb35b10"
    for fname in ["nearcade_3d_session_banner.png", "nearcade_3d_session_banner.mp4", "nearcade_3d_session_banner.gif"]:
        src = os.path.join(args.output_dir, fname)
        dst = os.path.join(brain_dir, fname)
        if os.path.exists(src):
            shutil.copy2(src, dst)
            print(f"Copied to brain: {dst}")

    print("\nNearcade 3D Cel-Shaded Banner completed successfully!")

if __name__ == "__main__":
    main()
