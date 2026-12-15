#!/usr/bin/env python3
"""
Nearcade 3D Studio Banner - "Pure 3D Minimalist Edition"
Features:
  - Authentic 3D Nearcade Joystick model from nearcade.blend
  - Clean studio lighting with soft radial ambient glow (no trails, no wire grids)
  - Soft contact shadow and subtle floor reflection
  - Bold, clean Cloud Gaming typography and CTA
"""

import os
import sys
import math
import subprocess
import numpy as np
from PIL import Image, ImageDraw, ImageFont, ImageFilter

W, H = 1600, 500
SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
FONTS_DIR = os.path.join(SCRIPT_DIR, "fonts")
BLEND_FILE = "/home/fame/Documents/Nearcade/nearcade.blend"
BLENDER_BIN = "/home/fame/Applications/Appimages/Blender/stable/blender-4.5.10-lts.6dc0b208d1b5/blender"

def load_fonts():
    """Loads geometric sans-serif Outfit fonts."""
    def_font = ImageFont.load_default()
    fonts = {}
    try:
        fonts['hero']    = ImageFont.truetype(os.path.join(FONTS_DIR, "Outfit-Black.ttf"), 86)
        fonts['head']    = ImageFont.truetype(os.path.join(FONTS_DIR, "Outfit-Bold.ttf"), 38)
        fonts['subhead'] = ImageFont.truetype(os.path.join(FONTS_DIR, "Outfit-Regular.ttf"), 22)
        fonts['pill']    = ImageFont.truetype(os.path.join(FONTS_DIR, "Outfit-Bold.ttf"), 19)
        fonts['tag']     = ImageFont.truetype(os.path.join(FONTS_DIR, "Outfit-Bold.ttf"), 16)
        fonts['link']    = ImageFont.truetype(os.path.join(FONTS_DIR, "Outfit-Regular.ttf"), 20)
    except Exception:
        fallback = "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf"
        fallback_reg = "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"
        fonts['hero']    = ImageFont.truetype(fallback, 84) if os.path.exists(fallback) else def_font
        fonts['head']    = ImageFont.truetype(fallback, 36) if os.path.exists(fallback) else def_font
        fonts['subhead'] = ImageFont.truetype(fallback_reg, 21) if os.path.exists(fallback_reg) else def_font
        fonts['pill']    = ImageFont.truetype(fallback, 18) if os.path.exists(fallback) else def_font
        fonts['tag']     = ImageFont.truetype(fallback, 15) if os.path.exists(fallback) else def_font
        fonts['link']    = ImageFont.truetype(fallback_reg, 19) if os.path.exists(fallback_reg) else def_font
    return fonts

def render_3d_joystick_frame(rot_z_deg=0.0, output_path="/tmp/joystick_3d.png"):
    """Renders a single frame of the 3D joystick from nearcade.blend using Cycles CPU."""
    blend_script = f"""
import bpy
scene = bpy.context.scene
scene.render.resolution_x = 480
scene.render.resolution_y = 480
scene.render.engine = 'CYCLES'
scene.cycles.device = 'CPU'
scene.cycles.samples = 36
scene.cycles.use_denoising = True
scene.cycles.denoiser = 'OPENIMAGEDENOISE'
scene.render.film_transparent = True
scene.render.filepath = '{output_path}'

# Apply rotation if object exists
obj = bpy.data.objects.get('Sphere')
if obj:
    import math
    obj.rotation_euler.z = math.radians({rot_z_deg})

bpy.ops.render.render(write_still=True)
"""
    subprocess.run([
        BLENDER_BIN, "-b", BLEND_FILE, "--python-expr", blend_script
    ], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=True)

def create_studio_background():
    """Creates a silky smooth 32-bit floating point studio background with zero banding."""
    # Base deep obsidian background
    gx = np.linspace(0, W, W)
    gy = np.linspace(0, H, H)
    X, Y = np.meshgrid(gx, gy)

    # Keylight centered behind joystick (cx=235, cy=250)
    d = np.sqrt(((X - 235) / 1.15) ** 2 + (Y - 250) ** 2)
    
    # Smooth continuous falloff
    coral_glow = np.exp(-(d / 180.0) ** 1.8) * 0.16
    fuchsia_glow = np.exp(-(d / 340.0) ** 1.5) * 0.10
    ambient_vignette = 1.0 - 0.25 * (np.sqrt(((X - W/2) / (W/2))**2 + ((Y - H/2) / (H/2))**2))

    # Base dark tones: (10, 11, 16)
    r = (10 + coral_glow * 245 + fuchsia_glow * 220) * ambient_vignette
    g = (11 + coral_glow * 80 + fuchsia_glow * 35) * ambient_vignette
    b = (16 + coral_glow * 50 + fuchsia_glow * 140) * ambient_vignette

    # Subtle noise dither to completely eliminate 8-bit quantization banding
    dither = np.random.uniform(-0.5, 0.5, (H, W))
    r = np.clip(r + dither, 0, 255).astype(np.uint8)
    g = np.clip(g + dither, 0, 255).astype(np.uint8)
    b = np.clip(b + dither, 0, 255).astype(np.uint8)
    a = np.full((H, W), 255, dtype=np.uint8)

    rgba = np.stack([r, g, b, a], axis=-1)
    return Image.fromarray(rgba, "RGBA")

def render_banner(joystick_img_path, output_path, fonts):
    """Assembles the final studio banner with the 3D model and typography."""
    base_bg = create_studio_background()
    
    # Load 3D joystick render
    joy_raw = Image.open(joystick_img_path).convert("RGBA")
    # Resize to target display dimensions (approx 360x360)
    target_size = (360, 360)
    joy_img = joy_raw.resize(target_size, Image.Resampling.LANCZOS)
    
    joy_x = 55
    joy_y = 65

    # Contact shadow under the 3D model
    shadow = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    shadow_draw = ImageDraw.Draw(shadow)
    shadow_cx = joy_x + target_size[0] // 2
    shadow_cy = joy_y + target_size[1] - 30
    shadow_rx = 135
    shadow_ry = 32
    for r in range(shadow_rx, 10, -5):
        scale_y = r * (shadow_ry / float(shadow_rx))
        alpha = int(85 * (1.0 - r / float(shadow_rx)))
        shadow_draw.ellipse(
            (shadow_cx - r, shadow_cy - scale_y, shadow_cx + r, shadow_cy + scale_y),
            fill=(0, 0, 0, alpha)
        )
    base_bg = Image.alpha_composite(base_bg, shadow)

    # Paste 3D Joystick
    base_bg.alpha_composite(joy_img, (joy_x, joy_y))

    # Draw Typography
    draw = ImageDraw.Draw(base_bg)

    # 1. Clean Top Pill Badge
    badge_x, badge_y = 480, 78
    badge_w, badge_h = 360, 34
    draw.rounded_rectangle((badge_x, badge_y, badge_x + badge_w, badge_y + badge_h), radius=17,
                           fill=(18, 20, 28), outline=(255, 93, 61), width=1)
    # Glowing coral dot
    draw.ellipse((badge_x + 16, badge_y + 10, badge_x + 26, badge_y + 20), fill=(255, 93, 61))
    draw.text((badge_x + 36, badge_y + 6), "P2P CLOUD GAMING • WEBRTC", font=fonts['pill'], fill=(225, 235, 245))

    # 2. Main Title: Nearcade
    title_x, title_y = 478, 126
    font_hero = fonts['hero']
    draw.text((title_x, title_y), "Near", font=font_hero, fill=(255, 255, 255))
    near_bbox = font_hero.getbbox("Near")
    cade_x = title_x + (near_bbox[2] - near_bbox[0]) + 3
    draw.text((cade_x, title_y), "cade", font=font_hero, fill=(255, 93, 61))

    # 3. Punchy Tagline with Generous Breathing Room
    font_head = fonts['head']
    draw.text((title_x + 2, 230), "Play couch co-op anywhere.", font=font_head, fill=(255, 255, 255))
    draw.text((title_x + 2, 278), "Instant in browser. Zero servers.", font=font_head, fill=(255, 93, 61))

    # 4. Clean Feature Spec Badges
    specs = [
        ("60 FPS WEBRTC", (56, 189, 248)),
        ("LOW LATENCY", (255, 93, 61)),
        ("4 PLAYERS", (168, 85, 247)),
        ("NO INSTALL", (52, 211, 153))
    ]
    cur_tag_x = title_x + 2
    tag_y = 338
    for label, col in specs:
        t_bbox = fonts['tag'].getbbox(label)
        t_w = t_bbox[2] - t_bbox[0] + 24
        draw.rounded_rectangle((cur_tag_x, tag_y, cur_tag_x + t_w, tag_y + 30), radius=15,
                               fill=(15, 17, 24), outline=col, width=1)
        draw.text((cur_tag_x + 12, tag_y + 5), label, font=fonts['tag'], fill=col)
        cur_tag_x += t_w + 14

    # 5. Call To Action Pill Button
    cta_x, cta_y = title_x + 2, 392
    cta_w, cta_h = 420, 52
    # Drop shadow
    draw.rounded_rectangle((cta_x + 3, cta_y + 4, cta_x + cta_w + 3, cta_y + cta_h + 4), radius=26,
                           fill=(5, 6, 8))
    # Main button
    draw.rounded_rectangle((cta_x, cta_y, cta_x + cta_w, cta_y + cta_h), radius=26,
                           fill=(255, 93, 61), outline=(255, 140, 110), width=2)
    cta_text = "PLAY NOW • nearcade.gameinstance.com →"
    cta_bbox = fonts['pill'].getbbox(cta_text)
    cta_text_w = cta_bbox[2] - cta_bbox[0]
    draw.text((cta_x + (cta_w - cta_text_w)/2, cta_y + 14), cta_text, font=fonts['pill'], fill=(255, 255, 255))

    # Convert to RGB and save
    final_img = base_bg.convert("RGB")
    final_img.save(output_path, "PNG", optimize=True)
    print(f"Saved: {output_path}")

def main():
    fonts = load_fonts()
    output_dir = os.path.join(SCRIPT_DIR, "output")
    os.makedirs(output_dir, exist_ok=True)
    
    # Use the denoised 3D render from /tmp if available, else re-render
    joy_path = "/tmp/nearcade_3d_denoised.png"
    if not os.path.exists(joy_path):
        print("Rendering 3D joystick from nearcade.blend...")
        render_3d_joystick_frame(0.0, joy_path)

    out_png = os.path.join(output_dir, "nearcade_3d_banner.png")
    render_banner(joy_path, out_png, fonts)

if __name__ == "__main__":
    main()
