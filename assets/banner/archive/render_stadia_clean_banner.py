#!/usr/bin/env python3
"""
Nearcade Cloud Gaming Banner - "Stadia Clean Edition"
Ultra-clean, minimalist cloud gaming aesthetic inspired by Google Stadia's pure
fluid gradient ribbon, generous negative space, and Nearcade's iconic joystick emblem.
No wireframe grids, no cluttered gamepad silhouettes.

Outputs:
  - SVG (vector)
  - PNG (high-res still)
  - MP4 (60fps loop)
  - GIF (animated)
"""

import os
import sys
import math
import argparse
import subprocess
import numpy as np
import cairo
from PIL import Image, ImageDraw, ImageFont

W, H = 1600, 500
SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
FONTS_DIR = os.path.join(SCRIPT_DIR, "fonts")

# Subtle, soft ambient embers (floating gently, not busy)
np.random.seed(101)
NUM_EMBERS = 18
EMBER_X = np.random.uniform(50, W - 50, NUM_EMBERS)
EMBER_Y = np.random.uniform(40, H - 40, NUM_EMBERS)
EMBER_R = np.random.uniform(2.0, 4.5, NUM_EMBERS)
EMBER_SPEED = np.random.uniform(0.6, 1.2, NUM_EMBERS)
EMBER_COLOR = np.random.choice([0, 1, 2], NUM_EMBERS) # 0: coral, 1: fuchsia, 2: cyan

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

def get_fluid_wave(t_norm, ribbon_idx, phase):
    """
    Computes smooth, silky Stadia-style undulating fluid curve.
    t_norm in [0, 1] sweeps across the banner width.
    """
    x = t_norm * W
    if ribbon_idx == 0:
        # Hero Stadia sweep: arches gracefully across the mid-bottom
        y = 280 + 110 * math.sin(t_norm * math.pi * 1.25 - 0.2 + phase) + \
            45 * math.cos(t_norm * math.pi * 2.2 - phase)
    elif ribbon_idx == 1:
        # Supporting harmonic stream
        y = 310 + 95 * math.sin(t_norm * math.pi * 1.35 + 0.8 + phase) + \
            35 * math.sin(t_norm * math.pi * 2.5 + phase)
    else:
        # Delicate atmospheric trail
        y = 230 + 70 * math.cos(t_norm * math.pi * 1.4 - phase * 0.8)
    return x, y

def draw_fluid_ribbons(ctx, phase):
    """Draws pure, silky Stadia fluid gradient waves without any wire clutter."""
    ribbon_configs = [
        # (idx, stroke_width, alpha, core)
        (0, 48, 0.28, False),  # Soft ambient aura
        (0, 18, 0.85, False),  # Vibrant body
        (0, 5,  0.95, True),   # Luminous inner core
        
        (1, 32, 0.25, False),  # Supporting aura
        (1, 12, 0.70, False),  # Supporting body
        (1, 3,  0.90, True),   # Supporting core

        (2, 22, 0.18, False),  # Whispering high stream
        (2, 6,  0.55, False),
    ]

    for r_idx, w_stroke, alpha, is_core in ribbon_configs:
        ctx.save()
        ctx.set_line_width(w_stroke)
        ctx.set_line_cap(cairo.LINE_CAP_ROUND)
        ctx.set_line_join(cairo.LINE_JOIN_ROUND)

        num_pts = 90
        for i in range(num_pts + 1):
            t_val = i / float(num_pts)
            px, py = get_fluid_wave(t_val, r_idx, phase)
            if i == 0:
                ctx.move_to(px, py)
            else:
                ctx.line_to(px, py)

        # Sweeping Stadia gradient: Coral -> Hot Fuchsia -> Electric Purple -> Cyan
        grad = cairo.LinearGradient(0, 0, W, 0)
        if is_core:
            # White-hot energetic core
            grad.add_color_stop_rgba(0.00, 255/255, 230/255, 220/255, alpha * 0.4)
            grad.add_color_stop_rgba(0.35, 255/255, 210/255, 230/255, alpha)
            grad.add_color_stop_rgba(0.70, 220/255, 190/255, 255/255, alpha)
            grad.add_color_stop_rgba(1.00, 200/255, 245/255, 255/255, alpha * 0.7)
        elif r_idx == 0:
            # Signature Stadia coral-fuchsia
            grad.add_color_stop_rgba(0.00, 255/255, 93/255, 61/255, alpha * 0.3)
            grad.add_color_stop_rgba(0.35, 255/255, 45/255, 105/255, alpha)
            grad.add_color_stop_rgba(0.70, 168/255, 85/255, 247/255, alpha)
            grad.add_color_stop_rgba(1.00, 56/255, 189/255, 248/255, alpha * 0.7)
        elif r_idx == 1:
            # Electric cyan-magenta harmonic
            grad.add_color_stop_rgba(0.00, 230/255, 30/255, 120/255, alpha * 0.3)
            grad.add_color_stop_rgba(0.40, 147/255, 51/255, 234/255, alpha)
            grad.add_color_stop_rgba(0.80, 56/255, 189/255, 248/255, alpha)
            grad.add_color_stop_rgba(1.00, 52/255, 211/255, 153/255, alpha * 0.6)
        else:
            # Soft atmospheric stream
            grad.add_color_stop_rgba(0.00, 255/255, 93/255, 61/255, alpha * 0.2)
            grad.add_color_stop_rgba(0.50, 168/255, 85/255, 247/255, alpha * 0.5)
            grad.add_color_stop_rgba(1.00, 56/255, 189/255, 248/255, alpha * 0.4)

        ctx.set_source(grad)
        ctx.stroke()
        ctx.restore()

def draw_nearcade_joystick_emblem(ctx, cx, cy, scale, phase):
    """
    Renders Nearcade's official ball-top joystick brand icon as a clean,
    sleek vector centerpiece with a gentle floating pulse.
    """
    ctx.save()
    ctx.translate(cx, cy)
    ctx.scale(scale, scale)

    # 1. Soft atmospheric back-glow
    pulse = 0.5 + 0.5 * math.sin(phase * 2)
    glow_pat = cairo.RadialGradient(0, -10, 15, 0, 0, 110)
    glow_pat.add_color_stop_rgba(0.0, 255/255, 93/255, 61/255, 0.35 * pulse)
    glow_pat.add_color_stop_rgba(0.5, 230/255, 40/255, 120/255, 0.15 * pulse)
    glow_pat.add_color_stop_rgba(1.0, 0, 0, 0, 0.0)
    ctx.set_source(glow_pat)
    ctx.arc(0, 0, 110, 0, 2 * math.pi)
    ctx.fill()

    # 2. Sleek circular backing plate (matte dark glass)
    plate_pat = cairo.LinearGradient(0, -75, 0, 75)
    plate_pat.add_color_stop_rgb(0.0, 26/255, 28/255, 38/255)
    plate_pat.add_color_stop_rgb(1.0, 14/255, 15/255, 22/255)
    ctx.set_source(plate_pat)
    ctx.arc(0, 0, 68, 0, 2 * math.pi)
    ctx.fill()

    # Subtle glowing ring around plate
    ring_pat = cairo.LinearGradient(-50, -50, 50, 50)
    ring_pat.add_color_stop_rgba(0.0, 255/255, 120/255, 80/255, 0.8)
    ring_pat.add_color_stop_rgba(0.6, 230/255, 45/255, 120/255, 0.5)
    ring_pat.add_color_stop_rgba(1.0, 168/255, 85/255, 247/255, 0.4)
    ctx.set_source(ring_pat)
    ctx.set_line_width(2.2)
    ctx.arc(0, 0, 68, 0, 2 * math.pi)
    ctx.stroke()

    # 3. Joystick Shaft (Steel vertical bar with gradient)
    shaft_w, shaft_h = 13.0, 32.0
    shaft_x, shaft_y = -shaft_w/2, 2.0
    shaft_pat = cairo.LinearGradient(shaft_x, 0, shaft_x + shaft_w, 0)
    shaft_pat.add_color_stop_rgb(0.0, 255/255, 130/255, 100/255)
    shaft_pat.add_color_stop_rgb(0.5, 255/255, 93/255, 61/255)
    shaft_pat.add_color_stop_rgb(1.0, 200/255, 50/255, 30/255)
    ctx.set_source(shaft_pat)
    ctx.rectangle(shaft_x, shaft_y, shaft_w, shaft_h)
    ctx.fill()

    # 4. Joystick Horizontal Rounded Base
    base_w, base_h = 66.0, 16.0
    base_r = base_h / 2.0
    base_x, base_y = -base_w/2, 26.0
    base_pat = cairo.LinearGradient(0, base_y, 0, base_y + base_h)
    base_pat.add_color_stop_rgb(0.0, 255/255, 110/255, 80/255)
    base_pat.add_color_stop_rgb(1.0, 240/255, 65/255, 40/255)
    ctx.set_source(base_pat)
    ctx.new_sub_path()
    ctx.arc(base_x + base_w - base_r, base_y + base_r, base_r, -math.pi/2, math.pi/2)
    ctx.arc(base_x + base_r, base_y + base_r, base_r, math.pi/2, 3*math.pi/2)
    ctx.close_path()
    ctx.fill()

    # Base bevel highlight
    ctx.set_line_width(1.2)
    ctx.set_source_rgba(255, 255, 255, 0.35)
    ctx.stroke()

    # 5. Iconic Ball-Top (Spherical Pink-to-Coral Gradient matching Nearcade.png)
    ball_r = 30.0
    ball_cy = -14.0
    # Specular highlight offset towards top-left
    ball_pat = cairo.RadialGradient(-8, ball_cy - 8, 2, 0, ball_cy, ball_r)
    ball_pat.add_color_stop_rgb(0.00, 255/255, 185/255, 220/255) # Luminous highlight
    ball_pat.add_color_stop_rgb(0.35, 240/255, 110/255, 175/255) # True Nearcade Pink
    ball_pat.add_color_stop_rgb(0.80, 255/255, 93/255, 61/255)   # Vibrant Coral
    ball_pat.add_color_stop_rgb(1.00, 210/255, 45/255, 30/255)   # Rich deep edge
    ctx.set_source(ball_pat)
    ctx.arc(0, ball_cy, ball_r, 0, 2 * math.pi)
    ctx.fill()

    # Crisp specular glint
    ctx.set_source_rgba(255, 255, 255, 0.45)
    ctx.arc(-9, ball_cy - 9, 7.5, 0, 2 * math.pi)
    ctx.fill()

    ctx.restore()

def render_vector_surface(frame_idx, total_frames):
    """Renders the clean, elegant vector background in Cairo."""
    surface = cairo.ImageSurface(cairo.FORMAT_ARGB32, W, H)
    ctx = cairo.Context(surface)

    t = frame_idx / float(total_frames)
    phase = 2.0 * math.pi * t

    # 1. Velvety Deep Obsidian & Dark Violet Void (Zero wireframe grid)
    bg = cairo.RadialGradient(W * 0.25, H * 0.48, 80, W * 0.5, H * 0.5, 1250)
    bg.add_color_stop_rgb(0.00, 20/255, 15/255, 28/255)  # Velvet violet heart
    bg.add_color_stop_rgb(0.55, 12/255, 13/255, 20/255)  # Obsidian charcoal
    bg.add_color_stop_rgb(1.00, 7/255, 8/255, 12/255)    # Midnight pure black
    ctx.set_source(bg)
    ctx.paint()

    # 2. Fluid Stadia Ribbon Waves (Pure silk, zero wires)
    draw_fluid_ribbons(ctx, phase)

    # 3. Soft Floating Embers (Delicate depth)
    for s_i in range(NUM_EMBERS):
        cur_x = (EMBER_X[s_i] + EMBER_SPEED[s_i] * 35 * t) % W
        cur_y = EMBER_Y[s_i] + 7.0 * math.sin(phase + s_i * 1.2)
        glow_pulse = 0.35 + 0.35 * math.sin(phase * 2 + s_i)
        
        c_mode = EMBER_COLOR[s_i]
        if c_mode == 0:
            ctx.set_source_rgba(255/255, 93/255, 61/255, glow_pulse)
        elif c_mode == 1:
            ctx.set_source_rgba(240/255, 75/255, 160/255, glow_pulse)
        else:
            ctx.set_source_rgba(56/255, 189/255, 248/255, glow_pulse * 0.8)

        ctx.arc(cur_x, cur_y, EMBER_R[s_i], 0, 2 * math.pi)
        ctx.fill()

    # 4. Clean Nearcade Joystick Emblem (Hero on left, gently breathing)
    float_y = 250.0 + 7.0 * math.sin(phase)
    draw_nearcade_joystick_emblem(ctx, 195.0, float_y, 1.35, phase)

    return surface

def render_frame(frame_idx, total_frames, fonts):
    """Combines vector surface with clean, uncluttered typography."""
    cairo_surf = render_vector_surface(frame_idx, total_frames)

    buf = cairo_surf.get_data()
    stride = cairo_surf.get_stride()
    img = Image.frombuffer('RGBA', (W, H), buf, 'raw', 'BGRA', stride, 1).convert('RGB')
    draw = ImageDraw.Draw(img)

    t = frame_idx / float(total_frames)
    phase = 2.0 * math.pi * t

    # 1. Clean Top Pill Badge
    badge_x, badge_y = 350, 72
    badge_w, badge_h = 360, 34
    draw.rounded_rectangle((badge_x, badge_y, badge_x + badge_w, badge_y + badge_h), radius=17,
                           fill=(18, 20, 28), outline=(255, 93, 61), width=1)
    # Glowing dot
    draw.ellipse((badge_x + 16, badge_y + 10, badge_x + 26, badge_y + 20), fill=(255, 93, 61))
    draw.text((badge_x + 36, badge_y + 6), "P2P CLOUD GAMING • WEBRTC", font=fonts['pill'], fill=(225, 235, 245))

    # 2. Main Title: Nearcade
    title_x, title_y = 348, 118
    font_hero = fonts['hero']
    draw.text((title_x, title_y), "Near", font=font_hero, fill=(255, 255, 255))
    near_bbox = font_hero.getbbox("Near")
    cade_x = title_x + (near_bbox[2] - near_bbox[0]) + 3
    draw.text((cade_x, title_y), "cade", font=font_hero, fill=(255, 93, 61))

    # 3. Punchy Tagline with Generous Breathing Room
    font_head = fonts['head']
    draw.text((title_x + 2, 222), "Play couch co-op anywhere.", font=font_head, fill=(255, 255, 255))
    draw.text((title_x + 2, 270), "Instant in browser. Zero servers.", font=font_head, fill=(255, 93, 61))

    # 4. Clean Feature Spec Badges
    specs = [
        ("60 FPS WEBRTC", (56, 189, 248)),
        ("LOW LATENCY", (255, 93, 61)),
        ("4 PLAYERS", (168, 85, 247)),
        ("NO INSTALL", (52, 211, 153))
    ]
    cur_tag_x = title_x + 2
    tag_y = 332
    for label, col in specs:
        t_bbox = fonts['tag'].getbbox(label)
        t_w = t_bbox[2] - t_bbox[0] + 22
        draw.rounded_rectangle((cur_tag_x, tag_y, cur_tag_x + t_w, tag_y + 28), radius=14,
                               fill=(15, 17, 24), outline=col, width=1)
        draw.text((cur_tag_x + 11, tag_y + 4), label, font=fonts['tag'], fill=col)
        cur_tag_x += t_w + 12

    # 5. Clean Action Pill underneath Specs
    cta_x, cta_y = title_x + 2, 386
    cta_w, cta_h = 420, 52
    # Drop shadow
    draw.rounded_rectangle((cta_x + 3, cta_y + 4, cta_x + cta_w + 3, cta_y + cta_h + 4), radius=26,
                           fill=(6, 7, 10))
    # Main button
    draw.rounded_rectangle((cta_x, cta_y, cta_x + cta_w, cta_y + cta_h), radius=26,
                           fill=(255, 93, 61), outline=(255, 140, 110), width=2)
    cta_text = "PLAY NOW • nearcade.gameinstance.com →"
    cta_bbox = fonts['pill'].getbbox(cta_text)
    cta_text_w = cta_bbox[2] - cta_bbox[0]
    draw.text((cta_x + (cta_w - cta_text_w)/2, cta_y + 14), cta_text, font=fonts['pill'], fill=(255, 255, 255))

    return img

def export_svg(filename):
    """Exports a pure vector SVG of the Clean Stadia edition."""
    svg_surf = cairo.SVGSurface(filename, W, H)
    ctx = cairo.Context(svg_surf)

    # Background
    bg = cairo.RadialGradient(W * 0.25, H * 0.48, 80, W * 0.5, H * 0.5, 1250)
    bg.add_color_stop_rgb(0.00, 20/255, 15/255, 28/255)
    bg.add_color_stop_rgb(0.55, 12/255, 13/255, 20/255)
    bg.add_color_stop_rgb(1.00, 7/255, 8/255, 12/255)
    ctx.set_source(bg)
    ctx.paint()

    # Fluid Ribbons & Joystick
    draw_fluid_ribbons(ctx, 0.0)
    draw_nearcade_joystick_emblem(ctx, 195.0, 250.0, 1.35, 0.0)

    svg_surf.finish()

def main():
    parser = argparse.ArgumentParser(description="Render Nearcade Stadia Clean Banner")
    parser.add_argument("--output-dir", default=os.path.join(SCRIPT_DIR, "output"))
    parser.add_argument("--fps", type=int, default=30)
    parser.add_argument("--duration", type=float, default=5.0)
    parser.add_argument("--still-only", action="store_true")
    args = parser.parse_args()

    os.makedirs(args.output_dir, exist_ok=True)
    frames_dir = os.path.join(args.output_dir, "frames_clean")
    os.makedirs(frames_dir, exist_ok=True)

    print("Loading fonts...")
    fonts = load_fonts()

    svg_path = os.path.join(args.output_dir, "nearcade_clean_banner.svg")
    export_svg(svg_path)
    print(f"Exported pure vector SVG: {svg_path}")

    # Render Still PNG
    still_img = render_frame(0, 150, fonts)
    png_path = os.path.join(args.output_dir, "nearcade_clean_banner.png")
    still_img.save(png_path, "PNG", optimize=True)
    print(f"Saved still PNG: {png_path}")

    if args.still_only:
        return

    total_frames = int(args.fps * args.duration)
    print(f"Rendering {total_frames} animated vector frames ({args.fps} FPS, {args.duration}s)...")
    for i in range(total_frames):
        f_img = render_frame(i, total_frames, fonts)
        f_path = os.path.join(frames_dir, f"frame_{i:04d}.png")
        f_img.save(f_path, "PNG")
        if i % 15 == 0 or i == total_frames - 1:
            print(f"  Frame {i+1}/{total_frames} ({(i+1)/total_frames*100:.1f}%)")

    # Encode 60fps MP4
    mp4_path = os.path.join(args.output_dir, "nearcade_clean_banner.mp4")
    print("Compiling 60fps MP4 video loop...")
    ffmpeg_mp4 = [
        "ffmpeg", "-y", "-framerate", str(args.fps),
        "-i", os.path.join(frames_dir, "frame_%04d.png"),
        "-c:v", "libx264", "-pix_fmt", "yuv420p",
        "-crf", "17", "-preset", "slow",
        "-movflags", "+faststart",
        mp4_path
    ]
    subprocess.run(ffmpeg_mp4, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=True)
    print(f"Saved MP4 loop: {mp4_path}")

    # Encode High-Definition GIF
    gif_path = os.path.join(args.output_dir, "nearcade_clean_banner.gif")
    palette_path = os.path.join(args.output_dir, "palette_clean.png")
    print("Compiling high-definition looping GIF...")
    subprocess.run([
        "ffmpeg", "-y", "-framerate", str(args.fps),
        "-i", os.path.join(frames_dir, "frame_%04d.png"),
        "-vf", "fps=30,scale=1600:-1:flags=lanczos,palettegen=stats_mode=diff",
        palette_path
    ], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=True)

    subprocess.run([
        "ffmpeg", "-y", "-framerate", str(args.fps),
        "-i", os.path.join(frames_dir, "frame_%04d.png"),
        "-i", palette_path,
        "-lavfi", "fps=30,scale=1600:-1:flags=lanczos [x]; [x][1:v] paletteuse=dither=bayer:bayer_scale=3",
        gif_path
    ], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=True)
    print(f"Saved animated GIF: {gif_path}")

    print("\nNearcade Clean Stadia Banner generated successfully!")
    print(f"  SVG:  {svg_path}")
    print(f"  PNG:  {png_path}")
    print(f"  MP4:  {mp4_path}")
    print(f"  GIF:  {gif_path}")

if __name__ == "__main__":
    main()
