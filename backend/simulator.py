"""
TurtleBot3 Web Controller — Simulation Module
Generates a virtual room with walls/obstacles, simulates robot movement,
LiDAR raytracing, progressive SLAM map, camera frames, and object detection.
Broadcasts through the same WebSocket channels as real robot data.

Path planning uses a collision grid + A* pathfinding so the robot never
clips through walls or obstacles.
"""

import asyncio
import base64
import heapq
import io
import math
import random
import struct
import time
import threading
from dataclasses import dataclass, field


# ── Room Geometry ───────────────────────────────────────────────────

@dataclass
class Wall:
    """Line segment wall: (x1,y1) -> (x2,y2)."""
    x1: float
    y1: float
    x2: float
    y2: float


@dataclass
class Obstacle:
    """Rectangular obstacle with a label for detection."""
    x: float       # centre x
    y: float       # centre y
    w: float       # width
    h: float       # height
    label: str = "obstacle"


@dataclass
class SimRoom:
    """Defines the simulated environment."""
    walls: list     # list of Wall
    obstacles: list  # list of Obstacle
    width: float = 5.0
    height: float = 4.0


def build_default_room() -> SimRoom:
    """Create a realistic room: 5m × 4m with furniture."""
    W, H = 5.0, 4.0
    hw, hh = W / 2, H / 2  # half-dims; room centred at (0, 0)

    # Outer walls
    walls = [
        Wall(-hw, -hh, hw, -hh),   # bottom
        Wall(hw, -hh, hw, hh),     # right
        Wall(hw, hh, -hw, hh),     # top
        Wall(-hw, hh, -hw, -hh),   # left
    ]

    # Internal wall / partition (partial wall on left side)
    walls.append(Wall(-hw, 0.5, -1.0, 0.5))

    obstacles = [
        Obstacle(x=1.5, y=1.2, w=0.8, h=0.5, label="table"),
        Obstacle(x=1.8, y=0.6, w=0.4, h=0.4, label="chair"),
        Obstacle(x=-1.5, y=-1.0, w=0.5, h=0.5, label="box"),
        Obstacle(x=-0.5, y=1.5, w=0.3, h=0.3, label="backpack"),
        Obstacle(x=0.8, y=-1.3, w=0.4, h=0.6, label="person"),
    ]

    # Convert obstacles to wall segments (4 sides each)
    for obs in obstacles:
        ox, oy, ow, oh = obs.x, obs.y, obs.w / 2, obs.h / 2
        walls += [
            Wall(ox - ow, oy - oh, ox + ow, oy - oh),
            Wall(ox + ow, oy - oh, ox + ow, oy + oh),
            Wall(ox + ow, oy + oh, ox - ow, oy + oh),
            Wall(ox - ow, oy + oh, ox - ow, oy - oh),
        ]

    return SimRoom(walls=walls, obstacles=obstacles, width=W, height=H)


# ── Raytrace helpers ────────────────────────────────────────────────

def _ray_segment_intersect(ox, oy, dx, dy, x1, y1, x2, y2):
    """
    Returns distance t from origin (ox,oy) along direction (dx,dy) to
    the intersection with segment (x1,y1)-(x2,y2), or None.
    """
    sx, sy = x2 - x1, y2 - y1
    denom = dx * sy - dy * sx
    if abs(denom) < 1e-12:
        return None
    t = ((x1 - ox) * sy - (y1 - oy) * sx) / denom
    u = ((x1 - ox) * dy - (y1 - oy) * dx) / denom
    if t > 0.01 and 0 <= u <= 1:
        return t
    return None


def raytrace(ox, oy, angle, walls, max_range=3.5):
    """Cast a single ray, return distance to nearest wall or max_range."""
    dx = math.cos(angle)
    dy = math.sin(angle)
    best = max_range
    for w in walls:
        t = _ray_segment_intersect(ox, oy, dx, dy, w.x1, w.y1, w.x2, w.y2)
        if t is not None and t < best:
            best = t
    return best


def generate_scan(x, y, theta, walls, num_rays=360, max_range=3.5):
    """Generate a full LiDAR scan message dict."""
    angle_min = 0.0
    angle_max = 2 * math.PI if hasattr(math, 'PI') else 2 * math.pi
    angle_inc = 2 * math.pi / num_rays
    ranges = []
    for i in range(num_rays):
        a = theta + angle_min + i * angle_inc
        r = raytrace(x, y, a, walls, max_range)
        # Add slight noise
        r += random.gauss(0, 0.005)
        r = max(0.12, min(max_range, r))
        ranges.append(round(r, 3))
    return {
        "angle_min": angle_min,
        "angle_max": angle_max,
        "angle_increment": angle_inc,
        "range_min": 0.12,
        "range_max": max_range,
        "ranges": ranges,
    }


# ── Occupancy Grid ─────────────────────────────────────────────────

class OccupancyGrid:
    """Maintains a progressively-revealed occupancy grid."""

    def __init__(self, width_m, height_m, resolution=0.05):
        self.resolution = resolution
        self.grid_w = int(width_m / resolution) + 1
        self.grid_h = int(height_m / resolution) + 1
        self.origin_x = -width_m / 2
        self.origin_y = -height_m / 2
        # -1 = unknown (default), 0 = free, 100 = occupied
        self.data = [-1] * (self.grid_w * self.grid_h)

    def world_to_grid(self, wx, wy):
        gx = int((wx - self.origin_x) / self.resolution)
        gy = int((wy - self.origin_y) / self.resolution)
        return gx, gy

    def set_cell(self, gx, gy, val):
        if 0 <= gx < self.grid_w and 0 <= gy < self.grid_h:
            self.data[gy * self.grid_w + gx] = val

    def get_cell(self, gx, gy):
        if 0 <= gx < self.grid_w and 0 <= gy < self.grid_h:
            return self.data[gy * self.grid_w + gx]
        return -1

    def reveal_from_scan(self, robot_x, robot_y, robot_theta, scan_ranges,
                         walls, num_rays=360, max_range=3.5):
        """Mark free cells along each ray and occupied at endpoints."""
        angle_inc = 2 * math.pi / num_rays
        for i in range(num_rays):
            a = robot_theta + i * angle_inc
            r = scan_ranges[i]
            if r <= 0.12 or r >= max_range:
                continue
            dx = math.cos(a)
            dy = math.sin(a)
            # Mark free along the ray
            step = self.resolution * 0.5
            dist = 0.12
            while dist < r - self.resolution:
                fx = robot_x + dx * dist
                fy = robot_y + dy * dist
                gx, gy = self.world_to_grid(fx, fy)
                if self.get_cell(gx, gy) != 100:  # Don't overwrite walls
                    self.set_cell(gx, gy, 0)
                dist += step
            # Mark occupied at endpoint
            hx = robot_x + dx * r
            hy = robot_y + dy * r
            gx, gy = self.world_to_grid(hx, hy)
            self.set_cell(gx, gy, 100)

    def to_msg(self):
        """Return a ROS-compatible OccupancyGrid dict."""
        return {
            "info": {
                "width": self.grid_w,
                "height": self.grid_h,
                "resolution": self.resolution,
                "origin": {
                    "position": {"x": self.origin_x, "y": self.origin_y, "z": 0},
                    "orientation": {"x": 0, "y": 0, "z": 0, "w": 1},
                },
            },
            "data": self.data,
        }


# ── Fake Camera Frame ──────────────────────────────────────────────

def _make_bmp_rgb(width, height, pixels):
    """Create a BMP image from flat RGB pixel bytes."""
    row_size = (width * 3 + 3) & ~3  # rows padded to 4-byte boundary
    pixel_size = row_size * height
    file_size = 54 + pixel_size

    header = struct.pack('<2sIHHI', b'BM', file_size, 0, 0, 54)
    info = struct.pack('<IiiHHIIiiII', 40, width, -height, 1, 24, 0,
                       pixel_size, 2835, 2835, 0, 0)

    rows = bytearray()
    for y in range(height):
        for x in range(width):
            idx = (y * width + x) * 3
            r, g, b = pixels[idx], pixels[idx + 1], pixels[idx + 2]
            rows += struct.pack('BBB', b, g, r)  # BMP = BGR
        # Pad row
        rows += b'\x00' * (row_size - width * 3)

    return header + info + bytes(rows)


def _generate_camera_frame(robot_x, robot_y, robot_theta, room, frame_w=160, frame_h=120):
    """
    Generate a simple overhead-view camera frame as base64 JPEG.
    Since we might not have PIL, we'll generate a BMP and return it as b64.
    The frontend can handle BMP via Blob URL.
    If PIL is available, we'll generate a proper JPEG with a room overview.
    """
    try:
        from PIL import Image, ImageDraw, ImageFont
        return _generate_pil_frame(robot_x, robot_y, robot_theta, room, frame_w, frame_h)
    except ImportError:
        return _generate_simple_frame(robot_x, robot_y, robot_theta, room, frame_w, frame_h)


def _generate_pil_frame(robot_x, robot_y, robot_theta, room, w, h):
    """Generate a simulated first-person camera view using PIL."""
    from PIL import Image, ImageDraw

    img = Image.new('RGB', (w, h), (30, 30, 40))
    draw = ImageDraw.Draw(img)

    # Draw a simple simulated "camera view" - floor + horizon + objects
    # Horizon at 40% from top
    horizon_y = int(h * 0.4)
    # Sky/ceiling
    draw.rectangle([0, 0, w, horizon_y], fill=(20, 25, 35))
    # Floor gradient
    for y in range(horizon_y, h):
        t = (y - horizon_y) / (h - horizon_y)
        grey = int(40 + 60 * t)
        draw.line([(0, y), (w, y)], fill=(grey - 10, grey - 5, grey))

    # Draw walls at horizon line
    draw.line([(0, horizon_y), (w, horizon_y)], fill=(80, 80, 100), width=2)

    # Project obstacles into camera view
    fov = math.pi / 3  # 60° camera FOV
    for obs in room.obstacles:
        # Vector from robot to obstacle
        dx = obs.x - robot_x
        dy = obs.y - robot_y
        dist = math.sqrt(dx * dx + dy * dy)
        if dist < 0.1 or dist > 3.5:
            continue

        # Angle to obstacle relative to robot heading
        angle_to_obs = math.atan2(dy, dx) - robot_theta
        # Normalise to [-pi, pi]
        while angle_to_obs > math.pi:
            angle_to_obs -= 2 * math.pi
        while angle_to_obs < -math.pi:
            angle_to_obs += 2 * math.pi

        if abs(angle_to_obs) > fov / 2:
            continue  # Not in field of view

        # Project onto screen x
        screen_x = int(w / 2 + (angle_to_obs / (fov / 2)) * (w / 2))
        # Size inversely proportional to distance
        apparent_w = int(max(10, obs.w * 80 / dist))
        apparent_h = int(max(15, obs.h * 120 / dist))

        # Colour by type
        if obs.label == "person":
            color = (200, 80, 80)
        elif obs.label == "chair":
            color = (120, 90, 60)
        elif obs.label == "table":
            color = (90, 70, 50)
        else:
            color = (80, 100, 120)

        bx1 = screen_x - apparent_w // 2
        by1 = horizon_y - apparent_h // 4
        bx2 = screen_x + apparent_w // 2
        by2 = horizon_y + apparent_h * 3 // 4

        draw.rectangle([bx1, by1, bx2, by2], fill=color, outline=(255, 255, 255))
        # Label
        try:
            draw.text((bx1 + 2, by1 + 2), obs.label[:6], fill=(255, 255, 255))
        except Exception:
            pass

    # "SIM" watermark
    draw.text((w - 30, 4), "SIM", fill=(100, 100, 100))

    buf = io.BytesIO()
    img.save(buf, format='JPEG', quality=50)
    return base64.b64encode(buf.getvalue()).decode()


def _generate_simple_frame(robot_x, robot_y, robot_theta, room, w, h):
    """Fallback: simple BMP-based frame when PIL is not available."""
    pixels = bytearray(w * h * 3)
    horizon_y = int(h * 0.4)

    for y in range(h):
        for x in range(w):
            idx = (y * w + x) * 3
            if y < horizon_y:
                # Ceiling
                pixels[idx] = 20
                pixels[idx + 1] = 25
                pixels[idx + 2] = 35
            else:
                # Floor gradient
                t = (y - horizon_y) / max(1, h - horizon_y)
                g = int(40 + 60 * t)
                pixels[idx] = g - 10
                pixels[idx + 1] = g - 5
                pixels[idx + 2] = g

    # Horizon line
    for x in range(w):
        idx = (horizon_y * w + x) * 3
        pixels[idx] = 80
        pixels[idx + 1] = 80
        pixels[idx + 2] = 100

    bmp_data = _make_bmp_rgb(w, h, bytes(pixels))
    return base64.b64encode(bmp_data).decode()


# ── Collision Grid ──────────────────────────────────────────────────

class CollisionGrid:
    """
    Binary occupancy grid built from room walls and obstacles.
    Cells are marked occupied (True) if they fall inside or within
    robot_radius of any wall segment or obstacle boundary.
    Used exclusively for A* pathfinding — not the SLAM map.
    """

    ROBOT_RADIUS = 0.18   # metres — inflation around every obstacle edge
    RESOLUTION   = 0.05   # metres per cell

    def __init__(self, room: SimRoom):
        self.resolution = self.RESOLUTION
        self.room = room

        # Grid covers the room interior with a small margin
        margin = 0.1
        self.origin_x = -room.width / 2 - margin
        self.origin_y = -room.height / 2 - margin
        world_w = room.width + 2 * margin
        world_h = room.height + 2 * margin

        self.grid_w = int(math.ceil(world_w / self.resolution)) + 1
        self.grid_h = int(math.ceil(world_h / self.resolution)) + 1

        # occupied[gy][gx] = True means "robot cannot be here"
        self.occupied = [[False] * self.grid_w for _ in range(self.grid_h)]
        self._build()

    # ── coordinate helpers ──────────────────────────────────────────

    def world_to_cell(self, wx, wy):
        gx = int((wx - self.origin_x) / self.resolution)
        gy = int((wy - self.origin_y) / self.resolution)
        return gx, gy

    def cell_to_world(self, gx, gy):
        wx = self.origin_x + (gx + 0.5) * self.resolution
        wy = self.origin_y + (gy + 0.5) * self.resolution
        return wx, wy

    def in_bounds(self, gx, gy):
        return 0 <= gx < self.grid_w and 0 <= gy < self.grid_h

    def is_free(self, gx, gy):
        if not self.in_bounds(gx, gy):
            return False
        return not self.occupied[gy][gx]

    # ── grid construction ───────────────────────────────────────────

    def _build(self):
        """Rasterise all wall segments and obstacles onto the grid."""
        inflate_cells = int(math.ceil(self.ROBOT_RADIUS / self.resolution))

        # 1. Mark cells whose centre is within ROBOT_RADIUS of any wall segment
        for wall in self.room.walls:
            self._mark_segment(wall.x1, wall.y1, wall.x2, wall.y2, inflate_cells)

        # 2. Also directly mark obstacle interiors (with inflation)
        for obs in self.room.obstacles:
            hx = obs.w / 2 + self.ROBOT_RADIUS
            hy = obs.h / 2 + self.ROBOT_RADIUS
            x_lo, y_lo = obs.x - hx, obs.y - hy
            x_hi, y_hi = obs.x + hx, obs.y + hy
            gx0, gy0 = self.world_to_cell(x_lo, y_lo)
            gx1, gy1 = self.world_to_cell(x_hi, y_hi)
            for gy in range(max(0, gy0 - 1), min(self.grid_h, gy1 + 2)):
                for gx in range(max(0, gx0 - 1), min(self.grid_w, gx1 + 2)):
                    self.occupied[gy][gx] = True

    def _mark_segment(self, x1, y1, x2, y2, inflate_cells):
        """
        Walk along the segment and mark every cell within inflate_cells of it.
        Uses a dense sampling approach: sample points every half-cell along
        the segment, then inflate each sample.
        """
        length = math.hypot(x2 - x1, y2 - y1)
        if length < 1e-9:
            return
        steps = max(2, int(math.ceil(length / (self.resolution * 0.5))))
        for i in range(steps + 1):
            t = i / steps
            sx = x1 + t * (x2 - x1)
            sy = y1 + t * (y2 - y1)
            cgx, cgy = self.world_to_cell(sx, sy)
            r = inflate_cells + 1
            for dy in range(-r, r + 1):
                for dx in range(-r, r + 1):
                    nx, ny = cgx + dx, cgy + dy
                    if not self.in_bounds(nx, ny):
                        continue
                    # Check actual world distance so inflation is circular
                    wx, wy = self.cell_to_world(nx, ny)
                    dist = _point_segment_dist(wx, wy, x1, y1, x2, y2)
                    if dist <= self.ROBOT_RADIUS:
                        self.occupied[ny][nx] = True


def _point_segment_dist(px, py, x1, y1, x2, y2):
    """Minimum distance from point (px,py) to line segment (x1,y1)-(x2,y2)."""
    dx, dy = x2 - x1, y2 - y1
    len_sq = dx * dx + dy * dy
    if len_sq < 1e-12:
        return math.hypot(px - x1, py - y1)
    t = max(0.0, min(1.0, ((px - x1) * dx + (py - y1) * dy) / len_sq))
    cx = x1 + t * dx
    cy = y1 + t * dy
    return math.hypot(px - cx, py - cy)


# ── A* Pathfinder ────────────────────────────────────────────────────

def astar(cgrid: CollisionGrid, start_w, start_y, goal_wx, goal_wy):
    """
    A* on the CollisionGrid.  Returns a list of (world_x, world_y) waypoints
    from start to goal (inclusive), or an empty list if no path exists.

    Uses 8-connected neighbours with diagonal cost sqrt(2).
    """
    sx, sy = cgrid.world_to_cell(start_w, start_y)
    gx, gy = cgrid.world_to_cell(goal_wx, goal_wy)

    # Snap start/goal to nearest free cell if they land on an occupied one
    sx, sy = _nearest_free(cgrid, sx, sy)
    gx, gy = _nearest_free(cgrid, gx, gy)

    if sx is None or gx is None:
        return []

    if (sx, sy) == (gx, gy):
        return [(goal_wx, goal_wy)]

    # Priority queue: (f, g, (gx, gy))
    OPEN = []
    heapq.heappush(OPEN, (0.0, 0.0, (sx, sy)))

    came_from = {}
    g_score = {(sx, sy): 0.0}

    # Neighbours: 8-connected
    DIRS = [
        (1, 0, 1.0), (-1, 0, 1.0), (0, 1, 1.0), (0, -1, 1.0),
        (1, 1, math.sqrt(2)), (1, -1, math.sqrt(2)),
        (-1, 1, math.sqrt(2)), (-1, -1, math.sqrt(2)),
    ]

    def heuristic(ax, ay):
        return math.hypot(ax - gx, ay - gy)

    visited = set()

    while OPEN:
        f, g, (cx, cy) = heapq.heappop(OPEN)

        if (cx, cy) in visited:
            continue
        visited.add((cx, cy))

        if (cx, cy) == (gx, gy):
            # Reconstruct path
            path_cells = []
            node = (cx, cy)
            while node in came_from:
                path_cells.append(node)
                node = came_from[node]
            path_cells.append((sx, sy))
            path_cells.reverse()
            # Convert to world coords and smooth
            world_path = [cgrid.cell_to_world(c[0], c[1]) for c in path_cells]
            return _smooth_path(world_path)

        for ddx, ddy, cost in DIRS:
            nx, ny = cx + ddx, cy + ddy
            if not cgrid.is_free(nx, ny):
                continue
            # Diagonal move: check that both cardinal neighbours are free
            # to avoid corner-cutting through obstacles
            if ddx != 0 and ddy != 0:
                if not cgrid.is_free(cx + ddx, cy) or not cgrid.is_free(cx, cy + ddy):
                    continue
            new_g = g + cost
            if new_g < g_score.get((nx, ny), float('inf')):
                g_score[(nx, ny)] = new_g
                came_from[(nx, ny)] = (cx, cy)
                heapq.heappush(OPEN, (new_g + heuristic(nx, ny), new_g, (nx, ny)))

    return []  # No path found


def _nearest_free(cgrid: CollisionGrid, gx, gy, max_search=20):
    """BFS from (gx,gy) to find the nearest free cell. Returns (gx,gy) or None."""
    if cgrid.is_free(gx, gy):
        return gx, gy
    from collections import deque
    q = deque()
    q.append((gx, gy))
    seen = {(gx, gy)}
    while q:
        cx, cy = q.popleft()
        if cgrid.is_free(cx, cy):
            return cx, cy
        dist = max(abs(cx - gx), abs(cy - gy))
        if dist > max_search:
            return None, None
        for dx, dy in [(1,0),(-1,0),(0,1),(0,-1),(1,1),(1,-1),(-1,1),(-1,-1)]:
            nx, ny = cx + dx, cy + dy
            if (nx, ny) not in seen and cgrid.in_bounds(nx, ny):
                seen.add((nx, ny))
                q.append((nx, ny))
    return None, None


def _smooth_path(world_path):
    """
    Light path smoothing: use string-pulling (greedy line-of-sight) to remove
    redundant intermediate waypoints, reducing zig-zagging on the grid.
    We skip this and return the full path; downstream code can optionally call
    a finer smoother.  For now just thin collinear runs.
    """
    if len(world_path) <= 2:
        return world_path
    result = [world_path[0]]
    i = 0
    while i < len(world_path) - 1:
        # Extend as far as possible while direction is roughly constant
        j = i + 1
        while j < len(world_path) - 1:
            # Check if world_path[i]->world_path[j+1] is approximately collinear
            ax, ay = world_path[j][0] - world_path[i][0], world_path[j][1] - world_path[i][1]
            bx, by = world_path[j+1][0] - world_path[i][0], world_path[j+1][1] - world_path[i][1]
            cross = ax * by - ay * bx
            if abs(cross) > 0.05:  # significant direction change
                break
            j += 1
        result.append(world_path[j])
        i = j
    return result


# ── Exploration Waypoints ────────────────────────────────────────────

def generate_exploration_waypoints(room: SimRoom, cgrid: CollisionGrid):
    """
    Boustrophedon (lawn-mower) coverage pattern.
    Divides the room into horizontal rows spaced ROW_SPACING apart.
    Alternates left-to-right and right-to-left.
    Skips waypoints whose grid cell is occupied.
    Returns list of (world_x, world_y).
    """
    ROW_SPACING = 1.0    # metres between rows (wider for faster coverage)
    COL_SPACING = 0.6    # metres between columns within a row
    MARGIN = 0.35        # keep away from walls

    hw = room.width / 2 - MARGIN
    hh = room.height / 2 - MARGIN

    # Y positions for rows (bottom to top)
    y_positions = []
    y = -hh
    while y <= hh + 1e-6:
        y_positions.append(y)
        y += ROW_SPACING

    # X positions (dense sampling, we filter free ones)
    x_positions = []
    x = -hw
    while x <= hw + 1e-6:
        x_positions.append(x)
        x += COL_SPACING

    waypoints = [(0.0, 0.0)]  # always start at origin

    for row_idx, wy in enumerate(y_positions):
        xs = x_positions if row_idx % 2 == 0 else list(reversed(x_positions))
        for wx in xs:
            gx, gy = cgrid.world_to_cell(wx, wy)
            ngx, ngy = _nearest_free(cgrid, gx, gy, max_search=5)
            if ngx is None:
                continue
            actual_wx, actual_wy = cgrid.cell_to_world(ngx, ngy)
            # Clamp back to room bounds
            actual_wx = max(-hw, min(hw, actual_wx))
            actual_wy = max(-hh, min(hh, actual_wy))
            waypoints.append((round(actual_wx, 3), round(actual_wy, 3)))

    # Return to origin at the end
    waypoints.append((0.0, 0.0))
    return waypoints


# ── Simulator Engine ────────────────────────────────────────────────

class Simulator:
    """Runs a complete simulation of the Auto Map workflow."""

    def __init__(self, broadcast_fn):
        self.broadcast = broadcast_fn
        self.active = False
        self._task = None

        self.room = build_default_room()
        self.cgrid = None       # CollisionGrid for pathfinding
        self.grid = None        # OccupancyGrid (SLAM map)
        self.robot_x = 0.0
        self.robot_y = 0.0
        self.robot_theta = 0.0
        self.speed = 0.5        # m/s robot movement speed (fast for big rooms)
        self.tick_rate = 10     # Hz
        self.detected_objects = []
        self._detection_cooldown = {}

        # ── Saved map state for relocalization ────────────────────────
        # When an exploration run finishes we snapshot the SLAM map +
        # CollisionGrid so the user can later "load saved map" and the
        # robot will localize itself anywhere within that snapshot.
        self._saved_room = None
        self._saved_grid = None
        self._saved_cgrid = None
        self._saved_detected = []

        # Localization mode (set after load_saved_map())
        self.localizing = False
        self._loc_uncertainty = 0.0   # decreases as scan-matching converges

    def start(self):
        self.active = True
        self.room = build_default_room()
        self.cgrid = CollisionGrid(self.room)
        self.grid = OccupancyGrid(
            self.room.width + 1.0,  # extra margin
            self.room.height + 1.0,
            resolution=0.05,
        )
        self.robot_x = 0.0
        self.robot_y = 0.0
        self.robot_theta = 0.0
        self.detected_objects = []
        self._detection_cooldown = {}

    def stop(self):
        self.active = False
        if self._task:
            self._task.cancel()
            self._task = None

    async def run(self):
        """Main simulation coroutine — drives the robot and broadcasts data."""
        # Build high-level waypoints using boustrophedon pattern
        waypoints = generate_exploration_waypoints(self.room, self.cgrid)

        # Pre-compute A* path segments between consecutive waypoints.
        # We store a flat list of fine-grained path steps (world coords).
        full_path = self._build_full_path(waypoints)

        path_idx = 0
        tick = 0
        dt = 1.0 / self.tick_rate
        total_ticks = 0
        explore_start = time.monotonic()

        # Broadcast initial "mapping started" state
        self.broadcast({"type": "explore_status", "data": {
            "state": "detecting",
            "current_target": None,
            "frontiers_found": len(waypoints),
            "frontiers_explored": 0,
            "frontiers_failed": 0,
            "elapsed_seconds": 0,
        }})

        # Track which high-level waypoint we're heading toward
        # for status reporting
        wp_idx = 0
        wp_progress_map = {}  # path_idx -> wp_idx mapping
        _flat_idx = 0
        for _wi, _wp in enumerate(waypoints):
            seg = astar(self.cgrid,
                        waypoints[_wi - 1][0] if _wi > 0 else 0.0,
                        waypoints[_wi - 1][1] if _wi > 0 else 0.0,
                        _wp[0], _wp[1])
            if not seg:
                seg = [_wp]
            for _pt in seg:
                wp_progress_map[_flat_idx] = _wi
                _flat_idx += 1

        while self.active and path_idx < len(full_path):
            target_x, target_y = full_path[path_idx]
            wp_idx = wp_progress_map.get(path_idx, wp_idx)

            # Distance to next path step
            ddx = target_x - self.robot_x
            ddy = target_y - self.robot_y
            dist = math.sqrt(ddx * ddx + ddy * ddy)

            if dist < self.cgrid.resolution * 1.5:
                # Close enough — advance to the next path step
                path_idx += 1
                continue

            # Turn towards the next step
            target_angle = math.atan2(ddy, ddx)
            angle_diff = target_angle - self.robot_theta
            while angle_diff > math.pi:
                angle_diff -= 2 * math.pi
            while angle_diff < -math.pi:
                angle_diff += 2 * math.pi

            # Smooth turning at up to 3.0 rad/s
            max_turn = 3.0 * dt
            if abs(angle_diff) > max_turn:
                self.robot_theta += max_turn if angle_diff > 0 else -max_turn
            else:
                self.robot_theta = target_angle

            # Move forward only when roughly aligned (within 30°)
            if abs(angle_diff) < math.pi / 6:
                move = min(self.speed * dt, dist)
                new_x = self.robot_x + math.cos(self.robot_theta) * move
                new_y = self.robot_y + math.sin(self.robot_theta) * move
                # Final collision guard: reject move if new position is occupied
                if self._position_free(new_x, new_y):
                    self.robot_x = new_x
                    self.robot_y = new_y

            # Normalise theta
            while self.robot_theta > math.pi:
                self.robot_theta -= 2 * math.pi
            while self.robot_theta < -math.pi:
                self.robot_theta += 2 * math.pi

            # ── Generate and broadcast data ──

            # 1. Odom / Pose
            yaw = self.robot_theta
            self.broadcast({"type": "odom", "data": {
                "pose": {"pose": {
                    "position": {"x": self.robot_x, "y": self.robot_y, "z": 0},
                    "orientation": {
                        "x": 0, "y": 0,
                        "z": math.sin(yaw / 2),
                        "w": math.cos(yaw / 2),
                    },
                }},
            }})

            # 2. LiDAR scan (every tick)
            scan = generate_scan(self.robot_x, self.robot_y, self.robot_theta,
                                 self.room.walls, num_rays=360, max_range=3.5)
            self.broadcast({"type": "scan", "data": scan})

            # 3. Map (every 10 ticks = 1 Hz)
            self.grid.reveal_from_scan(
                self.robot_x, self.robot_y, self.robot_theta,
                scan["ranges"], self.room.walls,
            )
            if tick % 10 == 0:
                self.broadcast({"type": "map", "data": self.grid.to_msg()})

            # 4. Camera frame (every 3 ticks ≈ 3 fps to avoid data flood)
            if tick % 3 == 0:
                frame_b64 = _generate_camera_frame(
                    self.robot_x, self.robot_y, self.robot_theta, self.room,
                )
                fmt = "jpeg"
                try:
                    import PIL
                    fmt = "jpeg"
                except ImportError:
                    fmt = "bmp"
                self.broadcast({"type": "camera", "data": {
                    "format": fmt,
                    "data": frame_b64,
                }})

            # 5. Simulated detections (when near an obstacle)
            self._check_detections(tick)

            # 6. Exploration status (every 20 ticks)
            if tick % 20 == 0:
                elapsed = time.monotonic() - explore_start
                frontiers = []
                for i in range(wp_idx, min(wp_idx + 5, len(waypoints))):
                    wx_f, wy_f = waypoints[i]
                    frontiers.append({
                        "x": round(wx_f, 3),
                        "y": round(wy_f, 3),
                        "size": 8,
                        "is_target": (i == wp_idx),
                    })
                cur_wp_x, cur_wp_y = waypoints[min(wp_idx, len(waypoints) - 1)]
                self.broadcast({"type": "explore_frontiers", "data": {
                    "frontiers": frontiers,
                }})
                self.broadcast({"type": "explore_status", "data": {
                    "state": "navigating",
                    "current_target": {"x": round(cur_wp_x, 2), "y": round(cur_wp_y, 2)},
                    "frontiers_found": len(waypoints),
                    "frontiers_explored": wp_idx,
                    "frontiers_failed": 0,
                    "elapsed_seconds": round(elapsed),
                }})

            tick += 1
            total_ticks += 1
            await asyncio.sleep(dt)

        # ── Exploration complete ──
        if self.active:
            self.broadcast({"type": "map", "data": self.grid.to_msg()})
            self.broadcast({"type": "explore_frontiers", "data": {"frontiers": []}})
            # Persist the discovered map so the user can later "load" it
            # and relocalize after the robot is placed somewhere new.
            self.save_current_map()
            self.broadcast({"type": "localization_status", "data": {
                "state": "map_saved",
                "uncertainty": 0.0,
                "pose": {"x": round(self.robot_x, 3),
                         "y": round(self.robot_y, 3),
                         "theta": round(self.robot_theta, 3)},
            }})
            self.broadcast({"type": "explore_status", "data": {
                "state": "complete",
                "current_target": None,
                "frontiers_found": len(waypoints),
                "frontiers_explored": len(waypoints),
                "frontiers_failed": 0,
                "elapsed_seconds": round(time.monotonic() - explore_start),
            }})

        self.active = False

    # ── Internal helpers ────────────────────────────────────────────

    def _build_full_path(self, waypoints):
        """
        Convert a list of high-level waypoints into a flat list of fine-grained
        (world_x, world_y) path steps by running A* between each consecutive pair.
        """
        full = []
        prev_x, prev_y = 0.0, 0.0
        for wx, wy in waypoints:
            segment = astar(self.cgrid, prev_x, prev_y, wx, wy)
            if segment:
                full.extend(segment)
            else:
                # A* failed (unreachable) — add raw waypoint as fallback
                # so the status counter still advances; the collision guard
                # in run() will prevent the robot from entering walls.
                full.append((wx, wy))
            prev_x, prev_y = wx, wy
        return full

    def _position_free(self, wx, wy):
        """Return True if the world position is not inside an occupied cell."""
        gx, gy = self.cgrid.world_to_cell(wx, wy)
        return self.cgrid.is_free(gx, gy)

    def _check_detections(self, tick):
        """Simulate object detection when robot is near obstacles."""
        for obs in self.room.obstacles:
            dx = obs.x - self.robot_x
            dy = obs.y - self.robot_y
            dist = math.sqrt(dx * dx + dy * dy)

            # Detect within 2m, FOV check
            if dist > 2.0 or dist < 0.1:
                continue

            angle_to_obs = math.atan2(dy, dx) - self.robot_theta
            while angle_to_obs > math.pi:
                angle_to_obs -= 2 * math.pi
            while angle_to_obs < -math.pi:
                angle_to_obs += 2 * math.pi

            if abs(angle_to_obs) > math.pi / 3:
                continue  # Not in FOV

            # Cooldown: don't spam same detection
            cooldown = self._detection_cooldown.get(obs.label, 0)
            if tick - cooldown < 30:
                continue
            self._detection_cooldown[obs.label] = tick

            # Check if already detected
            existing = next((o for o in self.detected_objects if o["label"] == obs.label
                             and abs(o["x"] - obs.x) < 0.5 and abs(o["y"] - obs.y) < 0.5), None)
            if existing:
                existing["count"] += 1
                existing["confidence"] = min(0.95, existing["confidence"] + 0.05)
            else:
                obj = {
                    "id": f"sim-{len(self.detected_objects)}",
                    "label": obs.label,
                    "confidence": 0.7 + random.random() * 0.2,
                    "x": round(obs.x, 2),
                    "y": round(obs.y, 2),
                    "count": 1,
                    "action": "pending",
                    "crop": "",
                }
                self.detected_objects.append(obj)

            # Broadcast detection overlay
            nx = 0.5 + (angle_to_obs / (math.pi / 3))
            bw = max(0.05, 0.15 / dist)
            bh = max(0.08, 0.2 / dist)
            det = {
                "label": obs.label,
                "confidence": 0.7 + random.random() * 0.2,
                "bbox": [
                    max(0, nx - bw / 2),
                    max(0, 0.3 - bh / 2),
                    min(1, nx + bw / 2),
                    min(1, 0.3 + bh / 2),
                ],
                "obstacle": obs.label in ("table", "chair", "box", "person"),
            }
            self.broadcast({"type": "detections", "data": [det]})

    def get_objects(self):
        """Return accumulated detected objects (for annotation modal)."""
        for obj in self.detected_objects:
            if not obj.get("crop"):
                obj["crop"] = self._make_crop_thumbnail(obj["label"])
        return self.detected_objects

    # ── Map persistence & Relocalization ────────────────────────────

    def save_current_map(self):
        """Snapshot the current room + occupancy grid + collision grid.

        Called automatically when an exploration run completes, and can also
        be called manually from the /api/mapping/save endpoint in sim mode.
        """
        if self.room and self.grid and self.cgrid:
            self._saved_room = self.room
            # Deep-copy occupancy grid data (just the list of ints)
            saved = OccupancyGrid(self.room.width + 1.0,
                                  self.room.height + 1.0,
                                  resolution=self.grid.resolution)
            saved.data = list(self.grid.data)
            saved.grid_w = self.grid.grid_w
            saved.grid_h = self.grid.grid_h
            saved.origin_x = self.grid.origin_x
            saved.origin_y = self.grid.origin_y
            self._saved_grid = saved
            self._saved_cgrid = self.cgrid
            self._saved_detected = list(self.detected_objects)
            return True
        return False

    def has_saved_map(self) -> bool:
        return self._saved_grid is not None and self._saved_room is not None

    def load_saved_map(self, x_hint: float = 0.0, y_hint: float = 0.0,
                       theta_hint: float = 0.0) -> bool:
        """Switch into localization mode using the previously saved map.

        Simulates the robot being placed somewhere in the mapped area: we
        teleport it to (x_hint, y_hint, theta_hint) — or, if the caller
        wants the "I have no idea where I am" experience, they can pass
        (0,0,0) and then call set_pose_estimate() afterwards.

        Returns True on success.
        """
        if not self.has_saved_map():
            return False

        # Restore environment
        self.room = self._saved_room
        self.grid = self._saved_grid
        self.cgrid = self._saved_cgrid
        self.detected_objects = list(self._saved_detected)

        # Snap hint to nearest free cell so we don't spawn inside a wall
        gx, gy = self.cgrid.world_to_cell(x_hint, y_hint)
        fgx, fgy = _nearest_free(self.cgrid, gx, gy, max_search=30)
        if fgx is not None:
            wx, wy = self.cgrid.cell_to_world(fgx, fgy)
            self.robot_x = wx
            self.robot_y = wy
        else:
            self.robot_x = x_hint
            self.robot_y = y_hint
        self.robot_theta = theta_hint

        self.localizing = True
        self._loc_uncertainty = 0.6  # start "unsure" — converges to 0 with scans

        # Re-broadcast the saved map so the frontend redraws it
        self.broadcast({"type": "map", "data": self.grid.to_msg()})
        # Broadcast initial pose
        self.broadcast({"type": "odom", "data": self._odom_payload()})
        # Initial scan (gives the user something to look at)
        scan = generate_scan(self.robot_x, self.robot_y, self.robot_theta,
                             self.room.walls, num_rays=360, max_range=3.5)
        self.broadcast({"type": "scan", "data": scan})
        # Status badge
        self.broadcast({"type": "localization_status", "data": {
            "state": "localizing",
            "uncertainty": round(self._loc_uncertainty, 3),
            "pose": {"x": round(self.robot_x, 3),
                     "y": round(self.robot_y, 3),
                     "theta": round(self.robot_theta, 3)},
        }})

        # If we're not already running a sim loop, start a localization-only
        # loop that just streams scan/odom and gradually reduces uncertainty.
        if not self.active:
            try:
                loop = asyncio.get_event_loop()
                self.active = True
                self._task = loop.create_task(self._run_localization_loop())
            except RuntimeError:
                # No running loop (e.g. test harness); skip background task
                pass
        return True

    def set_pose_estimate(self, x: float, y: float, theta: float) -> bool:
        """Apply a user-supplied pose hint (RViz '2D Pose Estimate' equivalent)."""
        if not self.has_saved_map() and self.cgrid is None:
            return False
        target_grid = self.cgrid or self._saved_cgrid
        if target_grid is None:
            return False
        gx, gy = target_grid.world_to_cell(x, y)
        fgx, fgy = _nearest_free(target_grid, gx, gy, max_search=30)
        if fgx is not None:
            wx, wy = target_grid.cell_to_world(fgx, fgy)
            self.robot_x = wx
            self.robot_y = wy
        else:
            self.robot_x = x
            self.robot_y = y
        self.robot_theta = theta
        # User just provided a strong hint — uncertainty drops fast
        self._loc_uncertainty = max(0.0, self._loc_uncertainty - 0.4)
        self.broadcast({"type": "odom", "data": self._odom_payload()})
        self.broadcast({"type": "localization_status", "data": {
            "state": "localizing" if self._loc_uncertainty > 0.05 else "localized",
            "uncertainty": round(self._loc_uncertainty, 3),
            "pose": {"x": round(self.robot_x, 3),
                     "y": round(self.robot_y, 3),
                     "theta": round(self.robot_theta, 3)},
        }})
        return True

    def auto_relocalize(self):
        """Simulate the "spin in place" auto-relocalization recipe by
        rapidly collapsing the uncertainty over several scans."""
        self._loc_uncertainty = max(0.0, self._loc_uncertainty - 0.5)

    async def _run_localization_loop(self):
        """Lightweight loop for localization-only mode (no exploration).

        Broadcasts scan + odom + slowly-decreasing uncertainty until the
        user explicitly stops the simulator. Drives nothing — the robot
        stays put until the user manually moves it or triggers exploration.
        """
        dt = 1.0 / self.tick_rate
        tick = 0
        while self.active and self.localizing:
            # Scan from current pose
            scan = generate_scan(self.robot_x, self.robot_y, self.robot_theta,
                                 self.room.walls, num_rays=360, max_range=3.5)
            self.broadcast({"type": "scan", "data": scan})

            # Each scan slightly reduces uncertainty (simulated scan matching)
            self._loc_uncertainty = max(0.0, self._loc_uncertainty - 0.005)

            if tick % 5 == 0:
                self.broadcast({"type": "odom", "data": self._odom_payload()})
            if tick % 10 == 0:
                state = "localized" if self._loc_uncertainty < 0.05 else "localizing"
                self.broadcast({"type": "localization_status", "data": {
                    "state": state,
                    "uncertainty": round(self._loc_uncertainty, 3),
                    "pose": {"x": round(self.robot_x, 3),
                             "y": round(self.robot_y, 3),
                             "theta": round(self.robot_theta, 3)},
                }})
            tick += 1
            await asyncio.sleep(dt)

    def _odom_payload(self):
        yaw = self.robot_theta
        return {"pose": {"pose": {
            "position": {"x": self.robot_x, "y": self.robot_y, "z": 0},
            "orientation": {"x": 0, "y": 0,
                            "z": math.sin(yaw / 2),
                            "w": math.cos(yaw / 2)},
        }}}

    def _make_crop_thumbnail(self, label):
        """Generate a small coloured thumbnail for the annotation card."""
        try:
            from PIL import Image, ImageDraw
            img = Image.new('RGB', (80, 80), self._label_color(label))
            draw = ImageDraw.Draw(img)
            draw.rectangle([5, 5, 75, 75], outline=(255, 255, 255), width=2)
            try:
                draw.text((10, 30), label[:8], fill=(255, 255, 255))
            except Exception:
                pass
            buf = io.BytesIO()
            img.save(buf, format='JPEG', quality=60)
            return base64.b64encode(buf.getvalue()).decode()
        except ImportError:
            return ""

    def _label_color(self, label):
        colors = {
            "person": (200, 80, 80),
            "chair": (120, 90, 60),
            "table": (90, 70, 50),
            "box": (80, 100, 120),
            "backpack": (60, 120, 80),
        }
        return colors.get(label, (100, 100, 100))


# ── Singleton ──────────────────────────────────────────────────────

simulator = Simulator(broadcast_fn=lambda msg: None)
