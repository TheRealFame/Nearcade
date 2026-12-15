#!/usr/bin/env python3
"""
Vector Banner Generator - Topographic Animated Banner
Faithfully recreates the DELOS (or Nearcade) animated vector banner.

Features:
  - Pure mathematical vector contour field with seamless periodic looping
  - True geometric vector logo with linear gradient and orbiting moon
  - Crisp typography using the official geometric sans-serif (Outfit)
  - Multi-format export: SVG (pure vector), PNG (hero still), MP4 (60fps loop), GIF (animated)
  - Toggle between exact DELOS banner or custom Nearcade banner (--mode delos | nearcade)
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

def load_fonts():
    """Loads exact Outfit TrueType fonts."""
    def_font = ImageFont.load_default()
    fonts = {}
    try:
        fonts['delos_title'] = ImageFont.truetype(os.path.join(FONTS_DIR, "Outfit-Bold.ttf"), 78)
        fonts['delos_sub']   = ImageFont.truetype(os.path.join(FONTS_DIR, "Outfit-Regular.ttf"), 24)
        fonts['pill']        = ImageFont.truetype(os.path.join(FONTS_DIR, "Outfit-Bold.ttf"), 24)
        fonts['head']        = ImageFont.truetype(os.path.join(FONTS_DIR, "Outfit-Bold.ttf"), 43)
        fonts['link']        = ImageFont.truetype(os.path.join(FONTS_DIR, "Outfit-Regular.ttf"), 20)
        
        # Nearcade variants
        fonts['nc_title']    = ImageFont.truetype(os.path.join(FONTS_DIR, "Outfit-Black.ttf"), 76)
        fonts['nc_sub']      = ImageFont.truetype(os.path.join(FONTS_DIR, "Outfit-Regular.ttf"), 23)
    except Exception as e:
        print(f"[!] Warning loading local fonts: {e}, falling back to system fonts")
        fallback = "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf"
        fallback_reg = "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"
        fonts['delos_title'] = ImageFont.truetype(fallback, 74) if os.path.exists(fallback) else def_font
        fonts['delos_sub']   = ImageFont.truetype(fallback_reg, 23) if os.path.exists(fallback_reg) else def_font
        fonts['pill']        = ImageFont.truetype(fallback, 23) if os.path.exists(fallback) else def_font
        fonts['head']        = ImageFont.truetype(fallback, 41) if os.path.exists(fallback) else def_font
        fonts['link']        = ImageFont.truetype(fallback_reg, 19) if os.path.exists(fallback_reg) else def_font
        fonts['nc_title']    = fonts['delos_title']
        fonts['nc_sub']      = fonts['delos_sub']
    return fonts

def render_vector_surface(frame_idx, total_frames, mode='delos'):
    """Renders the mathematical vector contour background, gradients, and logo geometry in Cairo."""
    surface = cairo.ImageSurface(cairo.FORMAT_ARGB32, W, H)
    ctx = cairo.Context(surface)

    # 1. Vignette Background
    pat = cairo.RadialGradient(W * 0.28, H * 0.52, 50, W * 0.5, H * 0.5, 1150)
    pat.add_color_stop_rgb(0, 20/255, 24/255, 30/255)
    pat.add_color_stop_rgb(0.55, 13/255, 16/255, 20/255)
    pat.add_color_stop_rgb(1, 9/255, 11/255, 14/255)
    ctx.set_source(pat)
    ctx.paint()

    # 2. Vector Topographic Contours (Seamless 100% periodic loop)
    phase = 2.0 * math.pi * (frame_idx / total_frames)
    
    gx = np.linspace(0, W, 220)
    gy = np.linspace(0, H, 80)
    X, Y = np.meshgrid(gx, gy)

    # Moving focal epicenters
    c1_x = 171.5 + 16.0 * math.sin(phase)
    c1_y = 257.5 + 10.0 * math.cos(phase)
    d_left = np.sqrt(((X - c1_x) / 1.15) ** 2 + ((Y - c1_y) / 0.88) ** 2)

    c2_x = 1460.0 - 14.0 * math.cos(phase)
    c2_y = 210.0 + 9.0 * math.sin(phase)
    d_right = np.sqrt(((X - c2_x) / 1.55) ** 2 + ((Y - c2_y) / 1.0) ** 2)

    c3_x = 880.0 + 18.0 * math.sin(phase * 2)
    d_center = np.sqrt(((X - c3_x) / 2.2) ** 2 + ((Y + 140) / 1.0) ** 2)

    # Harmonic wave undulations
    waves = (
        np.sin(X * 0.0031 + Y * 0.0021 + phase) * 42.0 +
        np.cos(X * 0.0019 - Y * 0.0034 - phase) * 32.0 +
        np.sin(X * 0.0012 + Y * 0.0015 + 2 * phase) * 16.0
    )

    Z = d_left * 0.86 + d_right * 0.30 - d_center * 0.22 + waves

    fig, ax = plt.subplots(figsize=(16, 5))
    levels = np.linspace(Z.min() + 25, Z.max() - 25, 23)
    cs = ax.contour(X, Y, Z, levels=levels)
    plt.close(fig)

    # Stroke the vector contours
    ctx.set_line_width(1.75)
    for i, level in enumerate(cs.allsegs):
        if i % 3 == 0:
            ctx.set_source_rgba(205/255, 180/255, 125/255, 0.22)
        elif i % 3 == 1:
            ctx.set_source_rgba(155/255, 175/255, 195/255, 0.17)
        else:
            ctx.set_source_rgba(115/255, 135/255, 155/255, 0.12)

        for seg in level:
            if len(seg) < 2:
                continue
            ctx.move_to(seg[0, 0], seg[0, 1])
            for pt in seg[1:]:
                ctx.line_to(pt[0], pt[1])
            ctx.stroke()

    # 3. Vector Logos & Badges
    if mode == 'delos':
        # Amber/Gold outer ring
        ctx.save()
        ctx.set_line_width(12.5)
        ring_pat = cairo.LinearGradient(116, 202, 227, 313)
        ring_pat.add_color_stop_rgb(0, 255/255, 192/255, 45/255)
        ring_pat.add_color_stop_rgb(1, 235/255, 138/255, 25/255)
        ctx.set_source(ring_pat)
        ctx.arc(171.5, 257.5, 49.5, 0, 2 * math.pi)
        ctx.stroke()

        # Cyan Orbiting Moon/Satellite
        ctx.set_source_rgb(62/255, 196/255, 226/255)
        ctx.arc(215.5, 210.0, 15.5, 0, 2 * math.pi)
        ctx.fill()
        ctx.restore()

        # Pill Badge on top right
        pill_x, pill_y, pill_w, pill_h = 1305, 135, 185, 46
        r = pill_h / 2
        ctx.save()
        ctx.new_sub_path()
        ctx.arc(pill_x + pill_w - r, pill_y + r, r, -math.pi/2, math.pi/2)
        ctx.arc(pill_x + r, pill_y + r, r, math.pi/2, 3*math.pi/2)
        ctx.close_path()
        ctx.set_source_rgba(18/255, 22/255, 28/255, 0.88)
        ctx.fill_preserve()
        ctx.set_source_rgba(245/255, 166/255, 35/255, 0.5)
        ctx.set_line_width(1.8)
        ctx.stroke()

        # Cyan dot inside pill
        ctx.set_source_rgb(62/255, 196/255, 226/255)
        ctx.arc(pill_x + 28, pill_y + r, 5.5, 0, 2 * math.pi)
        ctx.fill()
        ctx.restore()

    elif mode == 'nearcade':
        # Nearcade Arcade Vector Emblem (Stylized Arcade Controller Orb)
        ctx.save()
        ctx.set_line_width(12.5)
        nc_pat = cairo.LinearGradient(116, 202, 227, 313)
        nc_pat.add_color_stop_rgb(0, 255/255, 100/255, 60/255)
        nc_pat.add_color_stop_rgb(1, 255/255, 60/255, 20/255)
        ctx.set_source(nc_pat)
        ctx.arc(171.5, 257.5, 49.5, 0, 2 * math.pi)
        ctx.stroke()

        # Cyan satellite dot
        ctx.set_source_rgb(56/255, 189/255, 248/255)
        ctx.arc(215.5, 210.0, 15.5, 0, 2 * math.pi)
        ctx.fill()
        ctx.restore()

        # Pill Badge
        pill_x, pill_y, pill_w, pill_h = 1305, 135, 185, 46
        r = pill_h / 2
        ctx.save()
        ctx.new_sub_path()
        ctx.arc(pill_x + pill_w - r, pill_y + r, r, -math.pi/2, math.pi/2)
        ctx.arc(pill_x + r, pill_y + r, r, math.pi/2, 3*math.pi/2)
        ctx.close_path()
        ctx.set_source_rgba(18/255, 22/255, 28/255, 0.88)
        ctx.fill_preserve()
        ctx.set_source_rgba(255/255, 93/255, 61/255, 0.5)
        ctx.set_line_width(1.8)
        ctx.stroke()

        # Cyan dot inside pill
        ctx.set_source_rgb(56/255, 189/255, 248/255)
        ctx.arc(pill_x + 28, pill_y + r, 5.5, 0, 2 * math.pi)
        ctx.fill()
        ctx.restore()

    return surface

def render_frame(frame_idx, total_frames, fonts, mode='delos'):
    """Renders a complete frame combining Cairo vector graphics and Pillow text."""
    cairo_surf = render_vector_surface(frame_idx, total_frames, mode)
    
    buf = cairo_surf.get_data()
    stride = cairo_surf.get_stride()
    img = Image.frombuffer('RGBA', (W, H), buf, 'raw', 'BGRA', stride, 1).convert('RGB')
    draw = ImageDraw.Draw(img)

    pill_x, pill_y = 1305, 135

    if mode == 'delos':
        # 1. DELOS Title with wide geometric tracking
        title_text = 'DELOS'
        cur_x = 296
        tracking = 18
        font_title = fonts['delos_title']
        for ch in title_text:
            draw.text((cur_x, 196), ch, font=font_title, fill=(255, 255, 255))
            bbox = font_title.getbbox(ch)
            cur_x += (bbox[2] - bbox[0]) + tracking

        # 2. Tagline
        draw.text((295, 286), 'Controller-first game streaming for Android handhelds', font=fonts['delos_sub'], fill=(160, 170, 178))

        # 3. Pill version text
        draw.text((pill_x + 46, pill_y + 9), 'v1.5.0', font=fonts['pill'], fill=(245, 166, 35))

        # 4. Right side headline (Right-aligned at x=1490)
        def draw_right(txt, y_pos, font, color):
            bbox = font.getbbox(txt)
            w = bbox[2] - bbox[0]
            draw.text((1490 - w, y_pos), txt, font=font, fill=color)

        draw_right('Quality of life,', 214, fonts['head'], (255, 255, 255))
        draw_right('from your feedback', 266, fonts['head'], (245, 166, 35))
        draw_right('Full changelog on delos-stream.com', 334, fonts['link'], (140, 150, 160))

    elif mode == 'nearcade':
        nc_text = 'NEARCADE'
        cur_x = 296
        tracking = 12
        font_title = fonts['nc_title']
        for ch in nc_text:
            draw.text((cur_x, 198), ch, font=font_title, fill=(255, 255, 255))
            bbox = font_title.getbbox(ch)
            cur_x += (bbox[2] - bbox[0]) + tracking

        draw.text((295, 286), 'Zero-lag peer-to-peer arcade & couch co-op streaming', font=fonts['nc_sub'], fill=(160, 170, 178))
        draw.text((pill_x + 46, pill_y + 9), 'v3.0.8', font=fonts['pill'], fill=(255, 93, 61))

        def draw_right(txt, y_pos, font, color):
            bbox = font.getbbox(txt)
            w = bbox[2] - bbox[0]
            draw.text((1490 - w, y_pos), txt, font=font, fill=color)

        draw_right('Jump In. Play Together.', 214, fonts['head'], (255, 255, 255))
        draw_right('No servers. Zero setup.', 266, fonts['head'], (255, 93, 61))
        draw_right('Play now at nearcade.gameinstance.com', 334, fonts['link'], (140, 150, 160))

    return img

def export_svg(filename, mode='delos'):
    """Exports a pure, standalone Scalable Vector Graphic (SVG)."""
    svg_surf = cairo.SVGSurface(filename, W, H)
    ctx = cairo.Context(svg_surf)

    pat = cairo.RadialGradient(W * 0.28, H * 0.52, 50, W * 0.5, H * 0.5, 1150)
    pat.add_color_stop_rgb(0, 20/255, 24/255, 30/255)
    pat.add_color_stop_rgb(0.55, 13/255, 16/255, 20/255)
    pat.add_color_stop_rgb(1, 9/255, 11/255, 14/255)
    ctx.set_source(pat)
    ctx.paint()

    gx = np.linspace(0, W, 220)
    gy = np.linspace(0, H, 80)
    X, Y = np.meshgrid(gx, gy)
    d_left = np.sqrt(((X - 171.5) / 1.15) ** 2 + ((Y - 257.5) / 0.88) ** 2)
    d_right = np.sqrt(((X - 1460.0) / 1.55) ** 2 + ((Y - 210.0) / 1.0) ** 2)
    d_center = np.sqrt(((X - 880.0) / 2.2) ** 2 + ((Y + 140) / 1.0) ** 2)
    waves = np.sin(X * 0.0031 + Y * 0.0021) * 42.0 + np.cos(X * 0.0019 - Y * 0.0034) * 32.0
    Z = d_left * 0.86 + d_right * 0.30 - d_center * 0.22 + waves

    fig, ax = plt.subplots(figsize=(16, 5))
    levels = np.linspace(Z.min() + 25, Z.max() - 25, 23)
    cs = ax.contour(X, Y, Z, levels=levels)
    plt.close(fig)

    ctx.set_line_width(1.75)
    for i, level in enumerate(cs.allsegs):
        if i % 3 == 0:
            ctx.set_source_rgba(205/255, 180/255, 125/255, 0.22)
        elif i % 3 == 1:
            ctx.set_source_rgba(155/255, 175/255, 195/255, 0.17)
        else:
            ctx.set_source_rgba(115/255, 135/255, 155/255, 0.12)

        for seg in level:
            if len(seg) < 2:
                continue
            ctx.move_to(seg[0, 0], seg[0, 1])
            for pt in seg[1:]:
                ctx.line_to(pt[0], pt[1])
            ctx.stroke()

    ctx.set_line_width(12.5)
    accent_rgb = (255/255, 192/255, 45/255) if mode == 'delos' else (255/255, 93/255, 61/255)
    accent_sec = (235/255, 138/255, 25/255) if mode == 'delos' else (230/255, 50/255, 20/255)
    
    ring_pat = cairo.LinearGradient(116, 202, 227, 313)
    ring_pat.add_color_stop_rgb(0, *accent_rgb)
    ring_pat.add_color_stop_rgb(1, *accent_sec)
    ctx.set_source(ring_pat)
    ctx.arc(171.5, 257.5, 49.5, 0, 2 * math.pi)
    ctx.stroke()

    ctx.set_source_rgb(62/255, 196/255, 226/255)
    ctx.arc(215.5, 210.0, 15.5, 0, 2 * math.pi)
    ctx.fill()

    pill_x, pill_y, pill_w, pill_h = 1305, 135, 185, 46
    r = pill_h / 2
    ctx.new_sub_path()
    ctx.arc(pill_x + pill_w - r, pill_y + r, r, -math.pi/2, math.pi/2)
    ctx.arc(pill_x + r, pill_y + r, r, math.pi/2, 3*math.pi/2)
    ctx.close_path()
    ctx.set_source_rgba(18/255, 22/255, 28/255, 0.88)
    ctx.fill_preserve()
    ctx.set_source_rgba(accent_rgb[0], accent_rgb[1], accent_rgb[2], 0.5)
    ctx.set_line_width(1.8)
    ctx.stroke()

    ctx.set_source_rgb(62/255, 196/255, 226/255)
    ctx.arc(pill_x + 28, pill_y + r, 5.5, 0, 2 * math.pi)
    ctx.fill()

    ctx.select_font_face('Outfit', cairo.FONT_SLANT_NORMAL, cairo.FONT_WEIGHT_BOLD)
    ctx.set_font_size(78)
    ctx.set_source_rgb(1, 1, 1)

    title_txt = 'DELOS' if mode == 'delos' else 'NEARCADE'
    cur_x = 296
    tracking = 18 if mode == 'delos' else 12
    for ch in title_txt:
        ctx.move_to(cur_x, 266)
        ctx.show_text(ch)
        cur_x += ctx.text_extents(ch).x_advance + tracking

    ctx.select_font_face('Outfit', cairo.FONT_SLANT_NORMAL, cairo.FONT_WEIGHT_NORMAL)
    ctx.set_font_size(24)
    ctx.set_source_rgb(160/255, 170/255, 178/255)
    ctx.move_to(295, 308)
    sub_txt = 'Controller-first game streaming for Android handhelds' if mode == 'delos' else 'Zero-lag peer-to-peer arcade & couch co-op streaming'
    ctx.show_text(sub_txt)

    ctx.select_font_face('Outfit', cairo.FONT_SLANT_NORMAL, cairo.FONT_WEIGHT_BOLD)
    ctx.set_font_size(24)
    ctx.set_source_rgb(*accent_rgb)
    ctx.move_to(pill_x + 46, pill_y + 32)
    ctx.show_text('v1.5.0' if mode == 'delos' else 'v3.0.8')

    ctx.set_font_size(43)
    ctx.set_source_rgb(1, 1, 1)
    line1 = 'Quality of life,' if mode == 'delos' else 'Jump In. Play Together.'
    ctx.move_to(1490 - ctx.text_extents(line1).x_advance, 252)
    ctx.show_text(line1)

    ctx.set_source_rgb(*accent_rgb)
    line2 = 'from your feedback' if mode == 'delos' else 'No servers. Zero setup.'
    ctx.move_to(1490 - ctx.text_extents(line2).x_advance, 304)
    ctx.show_text(line2)

    ctx.select_font_face('Outfit', cairo.FONT_SLANT_NORMAL, cairo.FONT_WEIGHT_NORMAL)
    ctx.set_font_size(20)
    ctx.set_source_rgb(140/255, 150/255, 160/255)
    line3 = 'Full changelog on delos-stream.com' if mode == 'delos' else 'Play now at nearcade.gameinstance.com'
    ctx.move_to(1490 - ctx.text_extents(line3).x_advance, 356)
    ctx.show_text(line3)

    svg_surf.finish()
    print(f"Exported pure vector SVG: {filename}")

def main():
    parser = argparse.ArgumentParser(description="Vector Banner Remaker")
    parser.add_argument("--output-dir", default="./banner_output", help="Output directory")
    parser.add_argument("--fps", type=int, default=30, help="Frames per second")
    parser.add_argument("--duration", type=float, default=5.0, help="Loop duration in seconds")
    parser.add_argument("--mode", default="delos", choices=["delos", "nearcade"], help="Banner mode (delos | nearcade)")
    args = parser.parse_args()

    os.makedirs(args.output_dir, exist_ok=True)
    total_frames = int(args.fps * args.duration)

    print(f"Loading official geometric sans-serif fonts...")
    fonts = load_fonts()

    prefix = args.mode
    svg_path = os.path.join(args.output_dir, f"{prefix}_vector_banner.svg")
    still_path = os.path.join(args.output_dir, f"{prefix}_vector_banner.png")
    mp4_path = os.path.join(args.output_dir, f"{prefix}_vector_banner.mp4")
    gif_path = os.path.join(args.output_dir, f"{prefix}_vector_banner.gif")

    # 1. Export Pure Scalable Vector Graphic (SVG)
    export_svg(svg_path, args.mode)

    # 2. Export High-Resolution Still PNG
    first_frame = render_frame(0, total_frames, fonts, args.mode)
    first_frame.save(still_path, "PNG")
    print(f"Saved still PNG: {still_path}")

    # 3. Render Animation Frames for Video & GIF
    frames_dir = os.path.join(args.output_dir, f"frames_{prefix}")
    os.makedirs(frames_dir, exist_ok=True)
    print(f"Rendering {total_frames} animated vector frames ({args.fps} FPS, {args.duration}s)...")
    
    for i in range(total_frames):
        if i % 15 == 0 or i == total_frames - 1:
            print(f"  Frame {i+1}/{total_frames} ({(i+1)/total_frames*100:.1f}%)")
        frame_img = render_frame(i, total_frames, fonts, args.mode)
        frame_path = os.path.join(frames_dir, f"frame_{i:04d}.png")
        frame_img.save(frame_path, "PNG")

    # 4. Compile Seamless MP4 Video with FFmpeg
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

    # 5. Compile Optimized Animated GIF
    print("Compiling high-definition looping GIF...")
    palette_path = os.path.join(args.output_dir, "palette.png")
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

    print(f"\nCompleted successfully for mode: {args.mode}")
    print(f"  SVG:  {svg_path}")
    print(f"  PNG:  {still_path}")
    print(f"  MP4:  {mp4_path}")
    print(f"  GIF:  {gif_path}")

if __name__ == "__main__":
    main()
