#!/usr/bin/env python3
"""
Nearcade Vector Banner - "The Spin" Edition
Features:
  - 360-degree rotating cyan satellite orbiter with a smooth fading comet trail
  - Minimalist arcade D-Pad core inside the glowing coral/orange ring
  - Cyberpunk arcade topographic soundwaves (coral, electric cyan, and neon violet)
  - Animated floating digital sparks drifting along the contour field
  - Pill badge with pulsating 'DIRECT P2P' indicator & v3.0.8
  - Exports: SVG (vector), PNG (still), MP4 (60fps loop), GIF (animated)
"""

import os
import sys
import math
import argparse
import subprocess
import numpy as np
import matplotlib
matplotlib.use('Agg')
import matplotlib.pyplot as plt
import cairo
from PIL import Image, ImageDraw, ImageFont

W, H = 1600, 500
SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
FONTS_DIR = os.path.join(SCRIPT_DIR, "fonts")

# Seed reproducible floating ambient sparks
np.random.seed(42)
NUM_SPARKS = 28
SPARK_X = np.random.uniform(50, W - 50, NUM_SPARKS)
SPARK_Y = np.random.uniform(30, H - 30, NUM_SPARKS)
SPARK_R = np.random.uniform(1.2, 2.8, NUM_SPARKS)
SPARK_SPEED = np.random.uniform(0.8, 1.8, NUM_SPARKS)
SPARK_COLOR = np.random.choice([0, 1, 2], NUM_SPARKS) # 0: coral, 1: cyan, 2: white

def load_fonts():
    """Loads geometric sans-serif Outfit fonts."""
    def_font = ImageFont.load_default()
    fonts = {}
    try:
        fonts['title'] = ImageFont.truetype(os.path.join(FONTS_DIR, "Outfit-Black.ttf"), 78)
        fonts['sub']   = ImageFont.truetype(os.path.join(FONTS_DIR, "Outfit-Regular.ttf"), 24)
        fonts['pill']  = ImageFont.truetype(os.path.join(FONTS_DIR, "Outfit-Bold.ttf"), 23)
        fonts['head']  = ImageFont.truetype(os.path.join(FONTS_DIR, "Outfit-Bold.ttf"), 44)
        fonts['link']  = ImageFont.truetype(os.path.join(FONTS_DIR, "Outfit-Regular.ttf"), 20)
    except Exception as e:
        fallback = "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf"
        fallback_reg = "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"
        fonts['title'] = ImageFont.truetype(fallback, 76) if os.path.exists(fallback) else def_font
        fonts['sub']   = ImageFont.truetype(fallback_reg, 23) if os.path.exists(fallback_reg) else def_font
        fonts['pill']  = ImageFont.truetype(fallback, 22) if os.path.exists(fallback) else def_font
        fonts['head']  = ImageFont.truetype(fallback, 42) if os.path.exists(fallback) else def_font
        fonts['link']  = ImageFont.truetype(fallback_reg, 19) if os.path.exists(fallback_reg) else def_font
    return fonts

def render_vector_surface(frame_idx, total_frames):
    """Renders the animated vector contour field and spinning logo in Cairo."""
    surface = cairo.ImageSurface(cairo.FORMAT_ARGB32, W, H)
    ctx = cairo.Context(surface)

    # Normalized loop time: t in [0.0, 1.0)
    t = frame_idx / total_frames
    phase = 2.0 * math.pi * t

    # 1. Deep Space Vignette with subtle dark neon-violet hue
    pat = cairo.RadialGradient(W * 0.28, H * 0.52, 50, W * 0.5, H * 0.5, 1200)
    pat.add_color_stop_rgb(0, 22/255, 20/255, 30/255)
    pat.add_color_stop_rgb(0.55, 13/255, 14/255, 20/255)
    pat.add_color_stop_rgb(1, 8/255, 9/255, 13/255)
    ctx.set_source(pat)
    ctx.paint()

    # 2. Vector Topographic Soundwaves
    gx = np.linspace(0, W, 220)
    gy = np.linspace(0, H, 80)
    X, Y = np.meshgrid(gx, gy)

    lx, ly = 171.5, 257.5
    r_ring = 50.0

    # Focal centers
    c1_x = lx + 14.0 * math.sin(phase)
    c1_y = ly + 8.0 * math.cos(phase)
    d_left = np.sqrt(((X - c1_x) / 1.15) ** 2 + ((Y - c1_y) / 0.88) ** 2)

    c2_x = 1460.0 - 15.0 * math.cos(phase)
    c2_y = 210.0 + 10.0 * math.sin(phase)
    d_right = np.sqrt(((X - c2_x) / 1.55) ** 2 + ((Y - c2_y) / 1.0) ** 2)

    # Radial radar wave propagating outward from the logo
    radar = np.sin(d_left * 0.035 - phase) * 25.0

    waves = (
        np.sin(X * 0.0032 + Y * 0.0022 + phase) * 40.0 +
        np.cos(X * 0.0020 - Y * 0.0035 - phase) * 30.0 +
        radar
    )

    Z = d_left * 0.84 + d_right * 0.32 + waves

    fig, ax = plt.subplots(figsize=(16, 5))
    levels = np.linspace(Z.min() + 20, Z.max() - 20, 24)
    cs = ax.contour(X, Y, Z, levels=levels)
    plt.close(fig)

    # Stroke the contours with vibrant Nearcade cyberpunk palette
    ctx.set_line_width(1.8)
    for i, level in enumerate(cs.allsegs):
        if i % 4 == 0:
            # Nearcade signature coral-orange
            ctx.set_source_rgba(255/255, 93/255, 61/255, 0.28)
        elif i % 4 == 1:
            # Electric cyan
            ctx.set_source_rgba(56/255, 189/255, 248/255, 0.22)
        elif i % 4 == 2:
            # Neon purple / violet depth
            ctx.set_source_rgba(168/255, 85/255, 247/255, 0.18)
        else:
            # Subtle slate gold
            ctx.set_source_rgba(180/255, 195/255, 210/255, 0.12)

        for seg in level:
            if len(seg) < 2:
                continue
            ctx.move_to(seg[0, 0], seg[0, 1])
            for pt in seg[1:]:
                ctx.line_to(pt[0], pt[1])
            ctx.stroke()

    # 3. Ambient Floating Digital Sparks
    for s_i in range(NUM_SPARKS):
        # Drift seamlessly with time
        cur_x = (SPARK_X[s_i] + SPARK_SPEED[s_i] * 60 * t) % W
        cur_y = SPARK_Y[s_i] + 6.0 * math.sin(phase + s_i)
        glow_pulse = 0.4 + 0.4 * math.sin(phase * 2 + s_i * 1.5)
        
        c_mode = SPARK_COLOR[s_i]
        if c_mode == 0:
            ctx.set_source_rgba(255/255, 93/255, 61/255, glow_pulse)
        elif c_mode == 1:
            ctx.set_source_rgba(56/255, 189/255, 248/255, glow_pulse)
        else:
            ctx.set_source_rgba(255/255, 255/255, 255/255, glow_pulse * 0.8)

        ctx.arc(cur_x, cur_y, SPARK_R[s_i], 0, 2 * math.pi)
        ctx.fill()

    # 4. Nearcade Coral Ring (with rotating gradient)
    ctx.save()
    ctx.set_line_width(12.5)
    # Rotating linear gradient
    grad_angle = phase
    gx1 = lx + r_ring * math.cos(grad_angle)
    gy1 = ly + r_ring * math.sin(grad_angle)
    gx2 = lx - r_ring * math.cos(grad_angle)
    gy2 = ly - r_ring * math.sin(grad_angle)
    ring_pat = cairo.LinearGradient(gx1, gy1, gx2, gy2)
    ring_pat.add_color_stop_rgb(0, 255/255, 120/255, 70/255)
    ring_pat.add_color_stop_rgb(0.6, 255/255, 75/255, 40/255)
    ring_pat.add_color_stop_rgb(1, 220/255, 40/255, 20/255)
    ctx.set_source(ring_pat)
    ctx.arc(lx, ly, r_ring, 0, 2 * math.pi)
    ctx.stroke()

    # 5. Minimalist Arcade D-Pad core inside ring
    arm_w, arm_h = 10.0, 26.0
    ctx.set_source_rgb(32/255, 36/255, 44/255)
    ctx.rectangle(lx - arm_w/2, ly - arm_h/2, arm_w, arm_h)
    ctx.rectangle(lx - arm_h/2, ly - arm_w/2, arm_h, arm_w)
    ctx.fill()
    # Glowing center core dot
    pulse_dot = 2.8 + 0.8 * math.sin(phase * 4)
    ctx.set_source_rgb(255/255, 93/255, 61/255)
    ctx.arc(lx, ly, pulse_dot, 0, 2 * math.pi)
    ctx.fill()

    # 6. Rotating Cyan Satellite with Fading Comet Trail ("The Spin!")
    orbit_angle = -math.pi / 4.0 + phase
    trail_len = math.pi * 0.55
    trail_steps = 22
    for step in range(trail_steps):
        frac = step / float(trail_steps)
        a1 = orbit_angle - trail_len * (1.0 - frac)
        a2 = orbit_angle - trail_len * (1.0 - (frac + 0.06))
        alpha = (frac ** 2.2) * 0.75
        ctx.set_line_width(9.0 * frac + 2.0)
        ctx.set_source_rgba(56/255, 189/255, 248/255, alpha)
        ctx.arc(lx, ly, r_ring, a1, a2)
        ctx.stroke()

    # Satellite Orbiter
    sx = lx + r_ring * math.cos(orbit_angle)
    sy = ly + r_ring * math.sin(orbit_angle)
    
    # Outer glow halo
    ctx.set_source_rgba(56/255, 189/255, 248/255, 0.35)
    ctx.arc(sx, sy, 22.0, 0, 2 * math.pi)
    ctx.fill()
    # Core solid orb
    ctx.set_source_rgb(85/255, 225/255, 255/255)
    ctx.arc(sx, sy, 15.5, 0, 2 * math.pi)
    ctx.fill()
    ctx.restore()

    # 7. Pill Badge on top right
    pill_x, pill_y, pill_w, pill_h = 1265, 135, 225, 46
    r = pill_h / 2
    ctx.save()
    ctx.new_sub_path()
    ctx.arc(pill_x + pill_w - r, pill_y + r, r, -math.pi/2, math.pi/2)
    ctx.arc(pill_x + r, pill_y + r, r, math.pi/2, 3*math.pi/2)
    ctx.close_path()
    ctx.set_source_rgba(18/255, 22/255, 28/255, 0.90)
    ctx.fill_preserve()
    ctx.set_source_rgba(255/255, 93/255, 61/255, 0.55)
    ctx.set_line_width(1.8)
    ctx.stroke()

    # Pulsing live cyan indicator inside pill
    pulse_halo = 8.0 + 3.0 * math.sin(phase * 3)
    ctx.set_source_rgba(56/255, 189/255, 248/255, 0.3)
    ctx.arc(pill_x + 28, pill_y + r, pulse_halo, 0, 2 * math.pi)
    ctx.fill()

    ctx.set_source_rgb(56/255, 189/255, 248/255)
    ctx.arc(pill_x + 28, pill_y + r, 5.5, 0, 2 * math.pi)
    ctx.fill()
    ctx.restore()

    return surface

def render_frame(frame_idx, total_frames, fonts):
    """Combines vector surface with crisp geometric typography."""
    cairo_surf = render_vector_surface(frame_idx, total_frames)
    
    buf = cairo_surf.get_data()
    stride = cairo_surf.get_stride()
    img = Image.frombuffer('RGBA', (W, H), buf, 'raw', 'BGRA', stride, 1).convert('RGB')
    draw = ImageDraw.Draw(img)

    pill_x, pill_y = 1265, 135

    # 1. NEARCADE Title with wide geometric tracking
    nc_text = 'NEARCADE'
    cur_x = 296
    tracking = 14
    font_title = fonts['title']
    for ch in nc_text:
        draw.text((cur_x, 196), ch, font=font_title, fill=(255, 255, 255))
        bbox = font_title.getbbox(ch)
        cur_x += (bbox[2] - bbox[0]) + tracking

    # 2. Tagline
    draw.text((295, 286), 'Zero-latency peer-to-peer arcade & couch co-op streaming', font=fonts['sub'], fill=(160, 172, 182))

    # 3. Pill version text
    draw.text((pill_x + 46, pill_y + 10), 'P2P DIRECT • v3.0.8', font=fonts['pill'], fill=(255, 93, 61))

    # 4. Right side headline (Right-aligned at x=1490)
    def draw_right(txt, y_pos, font, color):
        bbox = font.getbbox(txt)
        w = bbox[2] - bbox[0]
        draw.text((1490 - w, y_pos), txt, font=font, fill=color)

    draw_right('Jump In. Play Together.', 214, fonts['head'], (255, 255, 255))
    draw_right('No servers. Zero setup.', 266, fonts['head'], (255, 93, 61))
    draw_right('Play now at nearcade.gameinstance.com', 334, fonts['link'], (140, 150, 160))

    return img

def export_svg(filename):
    """Exports a pure vector SVG of the Nearcade spin banner."""
    svg_surf = cairo.SVGSurface(filename, W, H)
    ctx = cairo.Context(svg_surf)

    pat = cairo.RadialGradient(W * 0.28, H * 0.52, 50, W * 0.5, H * 0.5, 1200)
    pat.add_color_stop_rgb(0, 22/255, 20/255, 30/255)
    pat.add_color_stop_rgb(0.55, 13/255, 14/255, 20/255)
    pat.add_color_stop_rgb(1, 8/255, 9/255, 13/255)
    ctx.set_source(pat)
    ctx.paint()

    gx = np.linspace(0, W, 220)
    gy = np.linspace(0, H, 80)
    X, Y = np.meshgrid(gx, gy)
    lx, ly = 171.5, 257.5
    r_ring = 50.0

    d_left = np.sqrt(((X - lx) / 1.15) ** 2 + ((Y - ly) / 0.88) ** 2)
    d_right = np.sqrt(((X - 1460.0) / 1.55) ** 2 + ((Y - 210.0) / 1.0) ** 2)
    radar = np.sin(d_left * 0.035) * 25.0
    waves = np.sin(X * 0.0032 + Y * 0.0022) * 40.0 + np.cos(X * 0.0020 - Y * 0.0035) * 30.0 + radar
    Z = d_left * 0.84 + d_right * 0.32 + waves

    fig, ax = plt.subplots(figsize=(16, 5))
    levels = np.linspace(Z.min() + 20, Z.max() - 20, 24)
    cs = ax.contour(X, Y, Z, levels=levels)
    plt.close(fig)

    ctx.set_line_width(1.8)
    for i, level in enumerate(cs.allsegs):
        if i % 4 == 0:
            ctx.set_source_rgba(255/255, 93/255, 61/255, 0.28)
        elif i % 4 == 1:
            ctx.set_source_rgba(56/255, 189/255, 248/255, 0.22)
        elif i % 4 == 2:
            ctx.set_source_rgba(168/255, 85/255, 247/255, 0.18)
        else:
            ctx.set_source_rgba(180/255, 195/255, 210/255, 0.12)

        for seg in level:
            if len(seg) < 2:
                continue
            ctx.move_to(seg[0, 0], seg[0, 1])
            for pt in seg[1:]:
                ctx.line_to(pt[0], pt[1])
            ctx.stroke()

    # Coral Ring
    ctx.set_line_width(12.5)
    ring_pat = cairo.LinearGradient(lx - r_ring, ly - r_ring, lx + r_ring, ly + r_ring)
    ring_pat.add_color_stop_rgb(0, 255/255, 120/255, 70/255)
    ring_pat.add_color_stop_rgb(1, 220/255, 40/255, 20/255)
    ctx.set_source(ring_pat)
    ctx.arc(lx, ly, r_ring, 0, 2 * math.pi)
    ctx.stroke()

    # D-Pad
    arm_w, arm_h = 10.0, 26.0
    ctx.set_source_rgb(32/255, 36/255, 44/255)
    ctx.rectangle(lx - arm_w/2, ly - arm_h/2, arm_w, arm_h)
    ctx.rectangle(lx - arm_h/2, ly - arm_w/2, arm_h, arm_w)
    ctx.fill()
    ctx.set_source_rgb(255/255, 93/255, 61/255)
    ctx.arc(lx, ly, 3.0, 0, 2 * math.pi)
    ctx.fill()

    # Satellite at -45 deg with trail
    orbit_angle = -math.pi / 4.0
    trail_len = math.pi * 0.55
    for step in range(20):
        frac = step / 20.0
        a1 = orbit_angle - trail_len * (1.0 - frac)
        a2 = orbit_angle - trail_len * (1.0 - (frac + 0.06))
        ctx.set_line_width(9.0 * frac + 2.0)
        ctx.set_source_rgba(56/255, 189/255, 248/255, frac**2 * 0.75)
        ctx.arc(lx, ly, r_ring, a1, a2)
        ctx.stroke()

    sx = lx + r_ring * math.cos(orbit_angle)
    sy = ly + r_ring * math.sin(orbit_angle)
    ctx.set_source_rgba(56/255, 189/255, 248/255, 0.35)
    ctx.arc(sx, sy, 22.0, 0, 2 * math.pi)
    ctx.fill()
    ctx.set_source_rgb(85/255, 225/255, 255/255)
    ctx.arc(sx, sy, 15.5, 0, 2 * math.pi)
    ctx.fill()

    # Pill
    pill_x, pill_y, pill_w, pill_h = 1265, 135, 225, 46
    r = pill_h / 2
    ctx.new_sub_path()
    ctx.arc(pill_x + pill_w - r, pill_y + r, r, -math.pi/2, math.pi/2)
    ctx.arc(pill_x + r, pill_y + r, r, math.pi/2, 3*math.pi/2)
    ctx.close_path()
    ctx.set_source_rgba(18/255, 22/255, 28/255, 0.90)
    ctx.fill_preserve()
    ctx.set_source_rgba(255/255, 93/255, 61/255, 0.55)
    ctx.set_line_width(1.8)
    ctx.stroke()

    ctx.set_source_rgb(56/255, 189/255, 248/255)
    ctx.arc(pill_x + 28, pill_y + r, 5.5, 0, 2 * math.pi)
    ctx.fill()

    # Typography
    ctx.select_font_face('Outfit', cairo.FONT_SLANT_NORMAL, cairo.FONT_WEIGHT_BOLD)
    ctx.set_font_size(78)
    ctx.set_source_rgb(1, 1, 1)

    cur_x = 296
    for ch in 'NEARCADE':
        ctx.move_to(cur_x, 266)
        ctx.show_text(ch)
        cur_x += ctx.text_extents(ch).x_advance + 14

    ctx.select_font_face('Outfit', cairo.FONT_SLANT_NORMAL, cairo.FONT_WEIGHT_NORMAL)
    ctx.set_font_size(24)
    ctx.set_source_rgb(160/255, 172/255, 182/255)
    ctx.move_to(295, 308)
    ctx.show_text('Zero-latency peer-to-peer arcade & couch co-op streaming')

    ctx.select_font_face('Outfit', cairo.FONT_SLANT_NORMAL, cairo.FONT_WEIGHT_BOLD)
    ctx.set_font_size(23)
    ctx.set_source_rgb(255/255, 93/255, 61/255)
    ctx.move_to(pill_x + 46, pill_y + 32)
    ctx.show_text('P2P DIRECT • v3.0.8')

    ctx.set_font_size(44)
    ctx.set_source_rgb(1, 1, 1)
    l1 = 'Jump In. Play Together.'
    ctx.move_to(1490 - ctx.text_extents(l1).x_advance, 252)
    ctx.show_text(l1)

    ctx.set_source_rgb(255/255, 93/255, 61/255)
    l2 = 'No servers. Zero setup.'
    ctx.move_to(1490 - ctx.text_extents(l2).x_advance, 304)
    ctx.show_text(l2)

    ctx.select_font_face('Outfit', cairo.FONT_SLANT_NORMAL, cairo.FONT_WEIGHT_NORMAL)
    ctx.set_font_size(20)
    ctx.set_source_rgb(140/255, 150/255, 160/255)
    l3 = 'Play now at nearcade.gameinstance.com'
    ctx.move_to(1490 - ctx.text_extents(l3).x_advance, 356)
    ctx.show_text(l3)

    svg_surf.finish()
    print(f"Exported pure vector SVG: {filename}")

def main():
    parser = argparse.ArgumentParser(description="Nearcade Spin Vector Banner")
    parser.add_argument("--output-dir", default="./banner_output", help="Output directory")
    parser.add_argument("--fps", type=int, default=30, help="Frames per second")
    parser.add_argument("--duration", type=float, default=5.0, help="Loop duration in seconds")
    args = parser.parse_args()

    os.makedirs(args.output_dir, exist_ok=True)
    total_frames = int(args.fps * args.duration)

    print("Loading fonts...")
    fonts = load_fonts()

    svg_path = os.path.join(args.output_dir, "nearcade_spin_banner.svg")
    still_path = os.path.join(args.output_dir, "nearcade_spin_banner.png")
    mp4_path = os.path.join(args.output_dir, "nearcade_spin_banner.mp4")
    gif_path = os.path.join(args.output_dir, "nearcade_spin_banner.gif")

    # 1. Export SVG
    export_svg(svg_path)

    # 2. Export Still PNG
    first_frame = render_frame(0, total_frames, fonts)
    first_frame.save(still_path, "PNG")
    print(f"Saved still PNG: {still_path}")

    # 3. Render 150 Animated Vector Frames
    frames_dir = os.path.join(args.output_dir, "frames_spin")
    os.makedirs(frames_dir, exist_ok=True)
    print(f"Rendering {total_frames} animated vector frames ({args.fps} FPS, {args.duration}s)...")

    for i in range(total_frames):
        if i % 15 == 0 or i == total_frames - 1:
            print(f"  Frame {i+1}/{total_frames} ({(i+1)/total_frames*100:.1f}%)")
        frame_img = render_frame(i, total_frames, fonts)
        frame_path = os.path.join(frames_dir, f"frame_{i:04d}.png")
        frame_img.save(frame_path, "PNG")

    # 4. Compile 60fps MP4 Loop with FFmpeg
    print("Compiling 60fps MP4 video loop...")
    ffmpeg_cmd = [
        "ffmpeg", "-y",
        "-framerate", str(args.fps),
        "-i", os.path.join(frames_dir, "frame_%04d.png"),
        "-c:v", "libx264",
        "-pix_fmt", "yuv420p",
        "-crf", "17",
        "-preset", "slow",
        mp4_path
    ]
    subprocess.run(ffmpeg_cmd, check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    print(f"Saved MP4 loop: {mp4_path}")

    # 5. Compile Animated GIF
    print("Compiling high-definition looping GIF...")
    palette_path = os.path.join(args.output_dir, "palette_spin.png")
    subprocess.run([
        "ffmpeg", "-y",
        "-i", mp4_path,
        "-vf", "fps=30,scale=1600:-1:flags=lanczos,palettegen",
        palette_path
    ], check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

    subprocess.run([
        "ffmpeg", "-y",
        "-i", mp4_path,
        "-i", palette_path,
        "-lavfi", "fps=30,scale=1600:-1:flags=lanczos [x]; [x][1:v] paletteuse=dither=bayer:bayer_scale=3",
        gif_path
    ], check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    print(f"Saved animated GIF: {gif_path}")

    print("\nNearcade Spin Banner generated successfully!")
    print(f"  SVG:  {svg_path}")
    print(f"  PNG:  {still_path}")
    print(f"  MP4:  {mp4_path}")
    print(f"  GIF:  {gif_path}")

if __name__ == "__main__":
    main()
