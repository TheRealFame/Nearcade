#!/usr/bin/env python3
"""
Nearcade Cloud Gaming Banner - "Stadia & Luna Cloud Gaming Edition"
Inspired by Google Stadia's sweeping neon-coral energy ribbons,
cloud gaming controller silhouettes, and ultra-fast streaming aesthetics.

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

# Seed reproducible streaming packet particles
np.random.seed(777)
NUM_PACKETS = 45
PACKET_T_OFFSET = np.random.uniform(0, 1, NUM_PACKETS)
PACKET_TRACK = np.random.choice([0, 1, 2, 3], NUM_PACKETS)
PACKET_SPEED = np.random.uniform(0.9, 1.6, NUM_PACKETS)
PACKET_SIZE = np.random.uniform(2.5, 4.5, NUM_PACKETS)

def load_fonts():
    """Loads geometric sans-serif Outfit fonts."""
    def_font = ImageFont.load_default()
    fonts = {}
    try:
        fonts['hero']   = ImageFont.truetype(os.path.join(FONTS_DIR, "Outfit-Black.ttf"), 82)
        fonts['head']   = ImageFont.truetype(os.path.join(FONTS_DIR, "Outfit-Bold.ttf"), 42)
        fonts['subhead']= ImageFont.truetype(os.path.join(FONTS_DIR, "Outfit-Regular.ttf"), 22)
        fonts['pill']   = ImageFont.truetype(os.path.join(FONTS_DIR, "Outfit-Bold.ttf"), 20)
        fonts['tag']    = ImageFont.truetype(os.path.join(FONTS_DIR, "Outfit-Bold.ttf"), 16)
        fonts['link']   = ImageFont.truetype(os.path.join(FONTS_DIR, "Outfit-Regular.ttf"), 20)
    except Exception:
        fallback = "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf"
        fallback_reg = "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"
        fonts['hero']   = ImageFont.truetype(fallback, 80) if os.path.exists(fallback) else def_font
        fonts['head']   = ImageFont.truetype(fallback, 40) if os.path.exists(fallback) else def_font
        fonts['subhead']= ImageFont.truetype(fallback_reg, 21) if os.path.exists(fallback_reg) else def_font
        fonts['pill']   = ImageFont.truetype(fallback, 19) if os.path.exists(fallback) else def_font
        fonts['tag']    = ImageFont.truetype(fallback, 15) if os.path.exists(fallback) else def_font
        fonts['link']   = ImageFont.truetype(fallback_reg, 19) if os.path.exists(fallback_reg) else def_font
    return fonts

def get_ribbon_point(t_param, ribbon_id, phase):
    """
    Computes (x, y) along Stadia-style dynamic sweeping curves across the canvas.
    t_param in [0, 1] goes from left to right.
    """
    x = t_param * W
    # Multi-frequency organic swoosh
    if ribbon_id == 0:
        # Main Stadia hero ribbon: dips low on left, arches high in center, sweeps right
        y = 310 + 130 * math.sin(t_param * math.pi * 1.3 - 0.2 + phase) + \
            40 * math.cos(t_param * math.pi * 2.6 - phase)
    elif ribbon_id == 1:
        # Supporting ribbon flowing underneath
        y = 350 + 110 * math.sin(t_param * math.pi * 1.4 + 1.2 + phase) + \
            50 * math.sin(t_param * math.pi * 2.1 + phase)
    elif ribbon_id == 2:
        # High supersonic crest ribbon
        y = 190 + 90 * math.cos(t_param * math.pi * 1.5 - phase) + \
            35 * math.sin(t_param * math.pi * 2.8 + phase * 1.2)
    else:
        # Low bassline ribbon
        y = 420 + 60 * math.sin(t_param * math.pi * 1.2 - 1.0 + phase)
    return x, y

def draw_sweeping_ribbons(ctx, phase):
    """Draws layered translucent Stadia-style gradients & sweeping speed streams."""
    # Ribbon definitions: (id, width, start_color, mid_color, end_color, alpha)
    ribbons = [
        # (id, width, [r,g,b], [r,g,b], [r,g,b], alpha)
        # 1. Broad backdrop neon glow
        (0, 58, (255, 75, 55), (230, 30, 120), (140, 50, 240), 0.25),
        # 2. Main hot Stadia ribbon
        (0, 22, (255, 110, 60), (255, 45, 105), (170, 70, 255), 0.85),
        # 3. Inner lightning core
        (0, 6, (255, 220, 190), (255, 140, 180), (220, 170, 255), 0.95),
        
        # 4. Secondary cyan-fuchsia stream (Luna / Stadia hybrid)
        (1, 38, (230, 40, 130), (130, 40, 230), (20, 190, 240), 0.30),
        (1, 14, (255, 50, 150), (160, 60, 255), (40, 210, 255), 0.75),
        (1, 4, (255, 180, 220), (210, 170, 255), (180, 245, 255), 0.90),

        # 5. High atmospheric ribbon
        (2, 28, (255, 93, 61), (255, 60, 140), (80, 180, 255), 0.35),
        (2, 8, (255, 130, 90), (255, 90, 170), (120, 210, 255), 0.70),

        # 6. Deep bottom bassline ribbon
        (3, 40, (180, 40, 200), (255, 70, 80), (255, 140, 50), 0.20),
        (3, 12, (210, 50, 230), (255, 80, 100), (255, 160, 60), 0.50),
    ]

    for rib_id, stroke_w, c_start, c_mid, c_end, alpha in ribbons:
        ctx.save()
        ctx.set_line_width(stroke_w)
        ctx.set_line_cap(cairo.LINE_CAP_ROUND)
        ctx.set_line_join(cairo.LINE_JOIN_ROUND)

        # Build path
        num_steps = 100
        for i in range(num_steps + 1):
            t_val = i / float(num_steps)
            px, py = get_ribbon_point(t_val, rib_id, phase)
            if i == 0:
                ctx.move_to(px, py)
            else:
                ctx.line_to(px, py)

        # Flowing linear gradient across the width
        grad = cairo.LinearGradient(0, 0, W, 0)
        grad.add_color_stop_rgba(0.0, c_start[0]/255, c_start[1]/255, c_start[2]/255, alpha * 0.4)
        grad.add_color_stop_rgba(0.35, c_start[0]/255, c_start[1]/255, c_start[2]/255, alpha)
        grad.add_color_stop_rgba(0.70, c_mid[0]/255, c_mid[1]/255, c_mid[2]/255, alpha)
        grad.add_color_stop_rgba(1.0, c_end[0]/255, c_end[1]/255, c_end[2]/255, alpha * 0.8)

        ctx.set_source(grad)
        ctx.stroke()
        ctx.restore()

def draw_streaming_photons(ctx, t_loop, phase):
    """Draws high-speed data stream packets traveling along ribbons with comet tails."""
    for i in range(NUM_PACKETS):
        track = PACKET_TRACK[i]
        speed = PACKET_SPEED[i]
        # Current progress along path [0, 1]
        t_prog = (PACKET_T_OFFSET[i] + t_loop * speed) % 1.0
        
        px, py = get_ribbon_point(t_prog, track, phase)
        # Tail point
        tail_prog = max(0.0, t_prog - 0.035 * speed)
        tx, ty = get_ribbon_point(tail_prog, track, phase)

        # Pulse brightness
        brightness = 0.6 + 0.4 * math.sin(phase * 3 + i)
        
        ctx.save()
        comet_grad = cairo.LinearGradient(tx, ty, px, py)
        comet_grad.add_color_stop_rgba(0.0, 1, 1, 1, 0.0)
        if track % 2 == 0:
            # Coral / fuchsia photon
            comet_grad.add_color_stop_rgba(0.6, 255/255, 93/255, 61/255, 0.5 * brightness)
            comet_grad.add_color_stop_rgba(1.0, 255/255, 230/255, 220/255, 1.0 * brightness)
        else:
            # Electric cyan / neon blue photon
            comet_grad.add_color_stop_rgba(0.6, 56/255, 189/255, 248/255, 0.5 * brightness)
            comet_grad.add_color_stop_rgba(1.0, 220/255, 250/255, 255/255, 1.0 * brightness)

        ctx.set_source(comet_grad)
        ctx.set_line_width(PACKET_SIZE[i])
        ctx.set_line_cap(cairo.LINE_CAP_ROUND)
        ctx.move_to(tx, ty)
        ctx.line_to(px, py)
        ctx.stroke()

        # Head flare
        ctx.set_source_rgba(1, 1, 1, 0.95 * brightness)
        ctx.arc(px, py, PACKET_SIZE[i] * 0.9, 0, 2 * math.pi)
        ctx.fill()
        ctx.restore()

def draw_cloud_controller(ctx, cx, cy, scale, phase):
    """
    Renders a futuristic cloud gaming gamepad silhouette inspired by Google Stadia's
    iconic controller geometry with glowing neon triggers, d-pad, ABXY pods, and
    the Nearcade ball-top joystick core!
    """
    ctx.save()
    ctx.translate(cx, cy)
    ctx.scale(scale, scale)

    # 1. Subtle Outer Holographic Halo
    halo_pat = cairo.RadialGradient(0, 0, 80, 0, 0, 220)
    halo_pat.add_color_stop_rgba(0.0, 255/255, 75/255, 55/255, 0.22)
    halo_pat.add_color_stop_rgba(0.5, 180/255, 40/255, 220/255, 0.12)
    halo_pat.add_color_stop_rgba(1.0, 0, 0, 0, 0.0)
    ctx.set_source(halo_pat)
    ctx.arc(0, 0, 220, 0, 2 * math.pi)
    ctx.fill()

    # 2. Ergonomic Controller Body Path
    ctx.new_sub_path()
    # Left grip
    ctx.move_to(-125, -55)
    ctx.curve_to(-145, -55, -165, -30, -170, 20)
    ctx.curve_to(-175, 70, -145, 125, -105, 120)
    ctx.curve_to(-75, 115, -60, 60, -45, 40)
    # Center bottom bridge
    ctx.curve_to(-25, 30, 25, 30, 45, 40)
    # Right grip
    ctx.curve_to(60, 60, 75, 115, 105, 120)
    ctx.curve_to(145, 125, 175, 70, 170, 20)
    ctx.curve_to(165, -30, 145, -55, 125, -55)
    # Center top bridge (triggers area)
    ctx.curve_to(90, -65, 40, -60, 0, -60)
    ctx.curve_to(-40, -60, -90, -65, -125, -55)
    ctx.close_path()

    # Body fill with deep sleek Stadia midnight matte finish
    body_pat = cairo.LinearGradient(0, -70, 0, 130)
    body_pat.add_color_stop_rgb(0.0, 26/255, 28/255, 38/255)
    body_pat.add_color_stop_rgb(0.5, 17/255, 18/255, 26/255)
    body_pat.add_color_stop_rgb(1.0, 11/255, 12/255, 18/255)
    ctx.set_source(body_pat)
    ctx.fill_preserve()

    # Rim lighting edge stroke
    rim_pat = cairo.LinearGradient(-150, -60, 150, 120)
    rim_pat.add_color_stop_rgba(0.0, 255/255, 93/255, 61/255, 0.70)
    rim_pat.add_color_stop_rgba(0.5, 168/255, 85/255, 247/255, 0.40)
    rim_pat.add_color_stop_rgba(1.0, 56/255, 189/255, 248/255, 0.60)
    ctx.set_source(rim_pat)
    ctx.set_line_width(2.5)
    ctx.stroke()

    # 3. Grip Accent Seams (Stadia / Xbox style)
    ctx.set_line_width(1.5)
    ctx.set_source_rgba(255, 255, 255, 0.08)
    ctx.move_to(-110, -35)
    ctx.curve_to(-125, 15, -115, 65, -95, 100)
    ctx.stroke()
    ctx.move_to(110, -35)
    ctx.curve_to(125, 15, 115, 65, 95, 100)
    ctx.stroke()

    # 4. Left Thumbstick / D-Pad
    # Dual analog sticks recessed wells (Stadia parallel stick configuration)
    stick_l_x, stick_l_y = -48, 20
    stick_r_x, stick_r_y = 48, 20

    for sx, sy in [(stick_l_x, stick_l_y), (stick_r_x, stick_r_y)]:
        # Recessed well with subtle orange/coral rim (Stadia Founder's style)
        ctx.set_source_rgb(10/255, 11/255, 16/255)
        ctx.arc(sx, sy, 26, 0, 2 * math.pi)
        ctx.fill()
        # Stadia accent underglow ring
        ctx.set_line_width(1.8)
        ctx.set_source_rgba(255/255, 93/255, 61/255, 0.65)
        ctx.arc(sx, sy, 26, 0, 2 * math.pi)
        ctx.stroke()
        # Stick cap with subtle gradient
        stick_pat = cairo.RadialGradient(sx - 3, sy - 3, 2, sx, sy, 19)
        stick_pat.add_color_stop_rgb(0.0, 42/255, 46/255, 60/255)
        stick_pat.add_color_stop_rgb(1.0, 22/255, 24/255, 34/255)
        ctx.set_source(stick_pat)
        ctx.arc(sx, sy, 19, 0, 2 * math.pi)
        ctx.fill()
        # Outer stick ridge
        ctx.set_line_width(1.0)
        ctx.set_source_rgba(255, 255, 255, 0.15)
        ctx.arc(sx, sy, 19, 0, 2 * math.pi)
        ctx.stroke()
        # Thumb dimple
        ctx.set_source_rgb(14/255, 15/255, 22/255)
        ctx.arc(sx, sy, 11, 0, 2 * math.pi)
        ctx.fill()

    # D-pad (upper left) with crisp beveled arms & directional markers
    dpad_x, dpad_y = -86, -18
    d_arm_w, d_arm_h = 10.0, 28.0
    ctx.set_source_rgb(28/255, 30/255, 42/255)
    ctx.rectangle(dpad_x - d_arm_w/2, dpad_y - d_arm_h/2, d_arm_w, d_arm_h)
    ctx.rectangle(dpad_x - d_arm_h/2, dpad_y - d_arm_w/2, d_arm_h, d_arm_w)
    ctx.fill()
    # D-pad bevel stroke
    ctx.set_line_width(1.0)
    ctx.set_source_rgba(255, 255, 255, 0.18)
    ctx.rectangle(dpad_x - d_arm_w/2, dpad_y - d_arm_h/2, d_arm_w, d_arm_h)
    ctx.rectangle(dpad_x - d_arm_h/2, dpad_y - d_arm_w/2, d_arm_h, d_arm_w)
    ctx.stroke()
    # D-pad center pivot
    ctx.set_source_rgb(18/255, 19/255, 26/255)
    ctx.arc(dpad_x, dpad_y, 4.5, 0, 2 * math.pi)
    ctx.fill()

    # 5. Right ABXY Diamond Face Buttons (with iconic neon illumination)
    b_center_x, b_center_y = 86, -18
    b_rad = 8.5
    b_dist = 17.5
    # (x_off, y_off, color_rgb, letter)
    buttons = [
        (0, -b_dist, (244, 63, 94), "Y"),    # Top: Magenta / Red
        (b_dist, 0, (255, 93, 61), "B"),     # Right: Nearcade Coral
        (0, b_dist, (16, 185, 129), "A"),    # Bottom: Emerald Green
        (-b_dist, 0, (56, 189, 248), "X"),   # Left: Electric Cyan
    ]

    for bx_off, by_off, col, lbl in buttons:
        btn_x = b_center_x + bx_off
        btn_y = b_center_y + by_off
        
        # Subtle button glow halo
        ctx.set_source_rgba(col[0]/255, col[1]/255, col[2]/255, 0.35)
        ctx.arc(btn_x, btn_y, b_rad + 4.0, 0, 2 * math.pi)
        ctx.fill()

        # Dark glossy button body
        ctx.set_source_rgb(20/255, 22/255, 32/255)
        ctx.arc(btn_x, btn_y, b_rad, 0, 2 * math.pi)
        ctx.fill()

        # Glowing button ring
        ctx.set_line_width(1.5)
        ctx.set_source_rgb(col[0]/255, col[1]/255, col[2]/255)
        ctx.arc(btn_x, btn_y, b_rad, 0, 2 * math.pi)
        ctx.stroke()

        # Letter text
        ctx.select_font_face("Sans", cairo.FONT_SLANT_NORMAL, cairo.FONT_WEIGHT_BOLD)
        ctx.set_font_size(9.5)
        ctx.set_source_rgb(255/255, 255/255, 255/255)
        ext = ctx.text_extents(lbl)
        ctx.move_to(btn_x - ext.width/2 - ext.x_bearing, btn_y - ext.height/2 - ext.y_bearing)
        ctx.show_text(lbl)

    # 6. Center: Nearcade Ball-Top Joystick Emblem (The "Stadia Home" Button)
    home_x, home_y = 0, -22
    # Pulsing halo ring
    pulse_val = 0.5 + 0.5 * math.sin(phase * 2)
    ctx.set_source_rgba(255/255, 93/255, 61/255, 0.25 * pulse_val)
    ctx.arc(home_x, home_y, 20.0 + 3.0 * pulse_val, 0, 2 * math.pi)
    ctx.fill()

    # Sleek circular home bevel
    ctx.set_source_rgb(18/255, 20/255, 28/255)
    ctx.arc(home_x, home_y, 16.0, 0, 2 * math.pi)
    ctx.fill()
    ctx.set_line_width(1.5)
    ctx.set_source_rgba(255/255, 93/255, 61/255, 0.8)
    ctx.arc(home_x, home_y, 16.0, 0, 2 * math.pi)
    ctx.stroke()

    # Draw the Nearcade Joystick icon inside the home button
    # Base shaft & ball-top:
    # Shaft
    ctx.set_source_rgb(255/255, 93/255, 61/255)
    ctx.rectangle(home_x - 1.8, home_y + 1, 3.6, 6.5)
    ctx.fill()
    # Horizontal base pill
    ctx.set_line_width(2.5)
    ctx.set_line_cap(cairo.LINE_CAP_ROUND)
    ctx.move_to(home_x - 6.5, home_y + 8)
    ctx.line_to(home_x + 6.5, home_y + 8)
    ctx.stroke()
    # Ball-top with Stadia pink-to-coral gradient
    ball_pat = cairo.RadialGradient(home_x - 1.5, home_y - 4.5, 0.5, home_x, home_y - 3, 6.0)
    ball_pat.add_color_stop_rgb(0.0, 255/255, 140/255, 190/255) # Pink top
    ball_pat.add_color_stop_rgb(1.0, 255/255, 75/255, 45/255)   # Coral base
    ctx.set_source(ball_pat)
    ctx.arc(home_x, home_y - 2.5, 5.5, 0, 2 * math.pi)
    ctx.fill()

    # 4 micro LED player indicator dots under the home button
    for p_i in range(4):
        led_x = home_x - 9.0 + p_i * 6.0
        led_y = home_y + 16.0
        if p_i == 0:
            ctx.set_source_rgb(255/255, 93/255, 61/255) # P1 active
        else:
            ctx.set_source_rgb(45/255, 48/255, 62/255) # Inactive
        ctx.arc(led_x, led_y, 1.4, 0, 2 * math.pi)
        ctx.fill()

    ctx.restore()

def render_vector_surface(frame_idx, total_frames):
    """Renders the complete animated vector background in Cairo."""
    surface = cairo.ImageSurface(cairo.FORMAT_ARGB32, W, H)
    ctx = cairo.Context(surface)

    t = frame_idx / float(total_frames)
    phase = 2.0 * math.pi * t

    # 1. Deep Space Cosmic Void (Luna / Stadia atmosphere)
    bg = cairo.RadialGradient(W * 0.22, H * 0.45, 60, W * 0.5, H * 0.5, 1300)
    bg.add_color_stop_rgb(0.0, 24/255, 16/255, 34/255)   # Deep rich violet core
    bg.add_color_stop_rgb(0.5, 13/255, 14/255, 22/255)   # Dark indigo transit
    bg.add_color_stop_rgb(1.0, 7/255, 8/255, 12/255)     # Deep obsidian space
    ctx.set_source(bg)
    ctx.paint()

    # 2. Subtle Sweeping Perspective Cyber Floor / Cloud Stream Grid (very faint & sleek)
    ctx.save()
    ctx.set_line_width(0.75)
    horizon_y = 170
    grid_vp_x = W * 0.25
    # Receding perspective lines
    for gx in np.linspace(-300, W + 500, 32):
        ctx.set_source_rgba(255/255, 93/255, 61/255, 0.04)
        ctx.move_to(grid_vp_x, horizon_y)
        ctx.line_to(gx, H)
        ctx.stroke()
    # Horizontal grid depth lines
    for i in range(1, 14):
        gy = horizon_y + (H - horizon_y) * ((i / 14.0) ** 2.2)
        ctx.set_source_rgba(56/255, 189/255, 248/255, 0.035 * (i / 14.0))
        ctx.move_to(0, gy)
        ctx.line_to(W, gy)
        ctx.stroke()
    ctx.restore()

    # 3. Dynamic Sweeping Stadia Energy Ribbons
    draw_sweeping_ribbons(ctx, phase)

    # 4. High-Speed Streaming Photons (Packets traveling along ribbons)
    draw_streaming_photons(ctx, t, phase)

    # 5. Cloud Gamepad Hero Vector Silhouette (Positioned dynamically on the left)
    # Controller gently floats with a silky vertical breath
    float_y = 250.0 + 8.0 * math.sin(phase)
    ctrl_x = 265.0
    draw_cloud_controller(ctx, ctrl_x, float_y, 1.22, phase)

    # 6. Stream Connection Wave Radiating From Controller to the Right
    ctx.save()
    pulse_r = (phase * 18.0) % 180.0
    ctx.set_line_width(1.4)
    ctx.set_source_rgba(56/255, 189/255, 248/255, max(0.0, 0.35 * (1.0 - pulse_r / 180.0)))
    ctx.arc(ctrl_x, float_y, 180 + pulse_r, -math.pi/4, math.pi/4)
    ctx.stroke()
    ctx.restore()

    return surface

def render_frame(frame_idx, total_frames, fonts):
    """Combines vector surface with bold Cloud Gaming typography."""
    cairo_surf = render_vector_surface(frame_idx, total_frames)

    buf = cairo_surf.get_data()
    stride = cairo_surf.get_stride()
    img = Image.frombuffer('RGBA', (W, H), buf, 'raw', 'BGRA', stride, 1).convert('RGB')
    draw = ImageDraw.Draw(img)

    t = frame_idx / float(total_frames)
    phase = 2.0 * math.pi * t

    # 1. Cloud Gaming Top Badge (Glass Pill)
    badge_x, badge_y = 530, 78
    badge_w, badge_h = 425, 36
    draw.rounded_rectangle((badge_x, badge_y, badge_x + badge_w, badge_y + badge_h), radius=18,
                           fill=(18, 20, 30), outline=(255, 93, 61), width=1)
    # Glowing dot
    draw.ellipse((badge_x + 16, badge_y + 11, badge_x + 28, badge_y + 23), fill=(255, 93, 61))
    draw.text((badge_x + 36, badge_y + 7), "CLOUD GAMING ARCHITECTURE • P2P", font=fonts['pill'], fill=(225, 235, 245))

    # 2. Main Title: Nearcade (Tight, bold Stadia-style wordmark)
    title_x, title_y = 528, 126
    font_hero = fonts['hero']
    draw.text((title_x, title_y), "Near", font=font_hero, fill=(255, 255, 255))
    near_bbox = font_hero.getbbox("Near")
    cade_x = title_x + (near_bbox[2] - near_bbox[0]) + 3
    draw.text((cade_x, title_y), "cade", font=font_hero, fill=(255, 93, 61))

    # 3. High-Impact Cloud Gaming Punchline (Stadia / Luna inspired)
    font_head = fonts['head']
    draw.text((title_x + 2, 230), "Play couch co-op anywhere.", font=font_head, fill=(255, 255, 255))
    draw.text((title_x + 2, 282), "Instant stream. Zero servers.", font=font_head, fill=(255, 93, 61))

    # 4. Stream Feature Micro-Pills (Like Stadia / xCloud spec chips)
    specs = [
        ("60 FPS WEBRTC", (56, 189, 248)),
        ("LOW LATENCY", (255, 93, 61)),
        ("4 PLAYERS", (168, 85, 247)),
        ("BROWSER READY", (52, 211, 153))
    ]
    cur_tag_x = title_x + 2
    tag_y = 352
    for label, col in specs:
        t_bbox = fonts['tag'].getbbox(label)
        t_w = t_bbox[2] - t_bbox[0] + 24
        # Pill outline
        draw.rounded_rectangle((cur_tag_x, tag_y, cur_tag_x + t_w, tag_y + 30), radius=15,
                               fill=(15, 17, 24), outline=col, width=1)
        draw.text((cur_tag_x + 12, tag_y + 5), label, font=fonts['tag'], fill=col)
        cur_tag_x += t_w + 14

    # 5. Bottom Right Call To Action (Play Now Button Pill)
    cta_x, cta_y = 1130, 388
    cta_w, cta_h = 410, 56
    draw.rounded_rectangle((cta_x, cta_y, cta_x + cta_w, cta_y + cta_h), radius=28,
                           fill=(255, 93, 61), outline=(255, 140, 110), width=2)
    cta_text = "PLAY NOW • nearcade.gameinstance.com →"
    cta_bbox = fonts['pill'].getbbox(cta_text)
    cta_text_w = cta_bbox[2] - cta_bbox[0]
    draw.text((cta_x + (cta_w - cta_text_w)/2, cta_y + 16), cta_text, font=fonts['pill'], fill=(255, 255, 255))

    return img

    return img

def export_svg(filename):
    """Exports a pure vector SVG of the Stadia Cloud edition."""
    svg_surf = cairo.SVGSurface(filename, W, H)
    ctx = cairo.Context(svg_surf)

    # Background
    bg = cairo.RadialGradient(W * 0.22, H * 0.45, 60, W * 0.5, H * 0.5, 1300)
    bg.add_color_stop_rgb(0.0, 24/255, 16/255, 34/255)
    bg.add_color_stop_rgb(0.5, 13/255, 14/255, 22/255)
    bg.add_color_stop_rgb(1.0, 7/255, 8/255, 12/255)
    ctx.set_source(bg)
    ctx.paint()

    # Perspective Grid
    ctx.save()
    ctx.set_line_width(0.75)
    horizon_y = 170
    grid_vp_x = W * 0.25
    for gx in np.linspace(-300, W + 500, 32):
        ctx.set_source_rgba(255/255, 93/255, 61/255, 0.04)
        ctx.move_to(grid_vp_x, horizon_y)
        ctx.line_to(gx, H)
        ctx.stroke()
    for i in range(1, 14):
        gy = horizon_y + (H - horizon_y) * ((i / 14.0) ** 2.2)
        ctx.set_source_rgba(56/255, 189/255, 248/255, 0.035 * (i / 14.0))
        ctx.move_to(0, gy)
        ctx.line_to(W, gy)
        ctx.stroke()
    ctx.restore()

    # Ribbons & Controller
    draw_sweeping_ribbons(ctx, 0.0)
    draw_streaming_photons(ctx, 0.0, 0.0)
    draw_cloud_controller(ctx, 265.0, 250.0, 1.22, 0.0)

    # Save SVG
    svg_surf.finish()

def main():
    parser = argparse.ArgumentParser(description="Render Nearcade Stadia/Luna Cloud Gaming Banner")
    parser.add_argument("--output-dir", default=os.path.join(SCRIPT_DIR, "output"))
    parser.add_argument("--fps", type=int, default=30)
    parser.add_argument("--duration", type=float, default=5.0)
    parser.add_argument("--still-only", action="store_true")
    args = parser.parse_args()

    os.makedirs(args.output_dir, exist_ok=True)
    frames_dir = os.path.join(args.output_dir, "frames_cloud")
    os.makedirs(frames_dir, exist_ok=True)

    print("Loading fonts...")
    fonts = load_fonts()

    svg_path = os.path.join(args.output_dir, "nearcade_cloud_banner.svg")
    export_svg(svg_path)
    print(f"Exported pure vector SVG: {svg_path}")

    # Render Still PNG
    still_img = render_frame(0, 150, fonts)
    png_path = os.path.join(args.output_dir, "nearcade_cloud_banner.png")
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
    mp4_path = os.path.join(args.output_dir, "nearcade_cloud_banner.mp4")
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
    gif_path = os.path.join(args.output_dir, "nearcade_cloud_banner.gif")
    palette_path = os.path.join(args.output_dir, "palette_cloud.png")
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

    print("\nNearcade Cloud Gaming Banner generated successfully!")
    print(f"  SVG:  {svg_path}")
    print(f"  PNG:  {png_path}")
    print(f"  MP4:  {mp4_path}")
    print(f"  GIF:  {gif_path}")

if __name__ == "__main__":
    main()
