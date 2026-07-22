"""Frontier-based autonomous exploration for TurtleBot3.

Analyzes the SLAM occupancy grid to find unmapped frontiers,
then drives the robot to each one using Nav2 until the room
is fully mapped.  Runs entirely on the PC (no extra load on Pi).
"""

import asyncio
import math
import time
from collections import deque
from enum import Enum
from typing import Callable, Optional

from config import (
    EXPLORE_ARRIVAL_THRESHOLD,
    EXPLORE_STUCK_TIME,
    EXPLORE_STUCK_DISTANCE,
    EXPLORE_NAV_TIMEOUT,
    EXPLORE_MIN_FRONTIER_SIZE,
    EXPLORE_FRONTIER_BLACKLIST_RADIUS,
)


class ExploreState(str, Enum):
    IDLE = "idle"
    DETECTING = "detecting"
    NAVIGATING = "navigating"
    RECOVERY = "recovery"
    COMPLETE = "complete"


class Frontier:
    __slots__ = ("x", "y", "size")

    def __init__(self, x: float, y: float, size: int):
        self.x = x
        self.y = y
        self.size = size


# ── Frontier Detection ──────────────────────────────────────────

def detect_frontiers(
    data: list,
    width: int,
    height: int,
    resolution: float,
    origin_x: float,
    origin_y: float,
    min_size: int = EXPLORE_MIN_FRONTIER_SIZE,
) -> list[Frontier]:
    """Find frontier clusters in an OccupancyGrid.

    A frontier cell is free (0) with at least one unknown (-1) neighbour.
    Returns clusters as Frontier(world_x, world_y, cell_count).
    """
    total = width * height
    if len(data) < total:
        return []

    is_frontier = [False] * total
    for idx in range(total):
        if data[idx] != 0:
            continue
        row, col = divmod(idx, width)
        for dr in (-1, 0, 1):
            for dc in (-1, 0, 1):
                if dr == 0 and dc == 0:
                    continue
                nr, nc = row + dr, col + dc
                if 0 <= nr < height and 0 <= nc < width:
                    if data[nr * width + nc] == -1:
                        is_frontier[idx] = True
                        break
            if is_frontier[idx]:
                break

    visited = [False] * total
    frontiers: list[Frontier] = []

    for idx in range(total):
        if not is_frontier[idx] or visited[idx]:
            continue
        queue = deque([idx])
        visited[idx] = True
        cells = []
        while queue:
            ci = queue.popleft()
            cells.append(ci)
            r, c = divmod(ci, width)
            for dr in (-1, 0, 1):
                for dc in (-1, 0, 1):
                    if dr == 0 and dc == 0:
                        continue
                    nr, nc = r + dr, c + dc
                    ni = nr * width + nc
                    if 0 <= nr < height and 0 <= nc < width and not visited[ni] and is_frontier[ni]:
                        visited[ni] = True
                        queue.append(ni)

        if len(cells) < min_size:
            continue

        sum_x = 0.0
        sum_y = 0.0
        for ci in cells:
            r, c = divmod(ci, width)
            sum_x += c
            sum_y += r
        n = len(cells)
        cx = (sum_x / n) * resolution + origin_x
        cy = (sum_y / n) * resolution + origin_y
        frontiers.append(Frontier(cx, cy, n))

    return frontiers


def pick_frontier(
    frontiers: list[Frontier],
    robot_x: float,
    robot_y: float,
    blacklist: list[tuple[float, float]],
    blacklist_radius: float = EXPLORE_FRONTIER_BLACKLIST_RADIUS,
    strategy: str = "nearest",
) -> Optional[Frontier]:
    """Select the best frontier to explore next."""
    candidates = []
    for f in frontiers:
        blacklisted = False
        for bx, by in blacklist:
            if math.hypot(f.x - bx, f.y - by) < blacklist_radius:
                blacklisted = True
                break
        if not blacklisted:
            candidates.append(f)

    if not candidates:
        return None

    if strategy == "largest":
        return max(candidates, key=lambda f: f.size)
    elif strategy == "weighted":
        def score(f):
            d = max(0.1, math.hypot(f.x - robot_x, f.y - robot_y))
            return f.size / d
        return max(candidates, key=score)
    else:  # nearest
        return min(candidates, key=lambda f: math.hypot(f.x - robot_x, f.y - robot_y))


# ── Exploration State Machine ───────────────────────────────────

class Explorer:
    """Async exploration loop that drives the robot to unmapped frontiers."""

    def __init__(
        self,
        send_nav_goal: Callable,
        cancel_nav: Callable,
        broadcast: Callable,
        get_map,
        get_pose,
        strategy: str = "nearest",
    ):
        self.send_nav_goal = send_nav_goal
        self.cancel_nav = cancel_nav
        self.broadcast = broadcast
        self.get_map = get_map
        self.get_pose = get_pose
        self.strategy = strategy

        self.state = ExploreState.IDLE
        self.active = False
        self.current_target: Optional[Frontier] = None
        self.frontiers: list[Frontier] = []
        self.blacklist: list[tuple[float, float]] = []
        self.explored_count = 0
        self.failed_count = 0
        self.start_time = 0.0

    def _elapsed(self) -> float:
        return time.monotonic() - self.start_time if self.start_time else 0

    def _status_msg(self) -> dict:
        return {
            "type": "explore_status",
            "data": {
                "state": self.state.value,
                "current_target": (
                    {"x": round(self.current_target.x, 2), "y": round(self.current_target.y, 2)}
                    if self.current_target else None
                ),
                "frontiers_found": len(self.frontiers),
                "frontiers_explored": self.explored_count,
                "frontiers_failed": self.failed_count,
                "elapsed_seconds": round(self._elapsed()),
            },
        }

    def _frontiers_msg(self) -> dict:
        items = []
        for f in self.frontiers:
            items.append({
                "x": round(f.x, 3),
                "y": round(f.y, 3),
                "size": f.size,
                "is_target": (
                    self.current_target is not None
                    and abs(f.x - self.current_target.x) < 0.01
                    and abs(f.y - self.current_target.y) < 0.01
                ),
            })
        return {"type": "explore_frontiers", "data": {"frontiers": items}}

    async def run(self):
        """Main exploration coroutine."""
        self.active = True
        self.state = ExploreState.DETECTING
        self.start_time = time.monotonic()
        self.blacklist.clear()
        self.explored_count = 0
        self.failed_count = 0
        self.broadcast(self._status_msg())

        no_frontier_count = 0

        try:
            while self.active:
                # ── Detect frontiers ─────────────────────────
                self.state = ExploreState.DETECTING
                map_msg = self.get_map()
                pose = self.get_pose()

                if not map_msg or not pose:
                    self.broadcast(self._status_msg())
                    await asyncio.sleep(2)
                    continue

                info = map_msg.get("info", {})
                data = map_msg.get("data", [])
                w = info.get("width", 0)
                h = info.get("height", 0)
                res = info.get("resolution", 0.05)
                origin = info.get("origin", {}).get("position", {})
                ox = origin.get("x", 0)
                oy = origin.get("y", 0)

                self.frontiers = detect_frontiers(data, w, h, res, ox, oy)
                self.broadcast(self._frontiers_msg())

                target = pick_frontier(
                    self.frontiers, pose["x"], pose["y"],
                    self.blacklist, strategy=self.strategy,
                )

                if target is None:
                    no_frontier_count += 1
                    if no_frontier_count >= 3:
                        self.state = ExploreState.COMPLETE
                        self.broadcast(self._status_msg())
                        break
                    await asyncio.sleep(2)
                    continue

                no_frontier_count = 0
                self.current_target = target
                self.state = ExploreState.NAVIGATING
                self.broadcast(self._status_msg())

                # ── Navigate to frontier ─────────────────────
                self.send_nav_goal(target.x, target.y, 0.0)

                # Give Nav2 time to receive the goal and compute
                # an initial plan before we start checking progress.
                await asyncio.sleep(2)
                if not self.active:
                    break

                nav_start = time.monotonic()
                last_progress_time = nav_start
                # Re-read pose after the planning delay
                pose = self.get_pose() or pose
                last_progress_x = pose["x"]
                last_progress_y = pose["y"]
                arrived = False

                while self.active:
                    await asyncio.sleep(1)
                    pose = self.get_pose()
                    if not pose:
                        continue

                    dist_to_goal = math.hypot(pose["x"] - target.x, pose["y"] - target.y)
                    if dist_to_goal < EXPLORE_ARRIVAL_THRESHOLD:
                        arrived = True
                        break

                    if time.monotonic() - nav_start > EXPLORE_NAV_TIMEOUT:
                        break

                    moved = math.hypot(pose["x"] - last_progress_x, pose["y"] - last_progress_y)
                    if moved > EXPLORE_STUCK_DISTANCE:
                        last_progress_x = pose["x"]
                        last_progress_y = pose["y"]
                        last_progress_time = time.monotonic()
                    elif time.monotonic() - last_progress_time > EXPLORE_STUCK_TIME:
                        break

                    self.broadcast(self._status_msg())

                if not self.active:
                    break

                if arrived:
                    self.explored_count += 1
                else:
                    self.failed_count += 1
                    self.blacklist.append((target.x, target.y))
                    self.state = ExploreState.RECOVERY
                    self.cancel_nav()
                    self.broadcast(self._status_msg())
                    await asyncio.sleep(2)

        except asyncio.CancelledError:
            pass
        finally:
            self.active = False
            if self.state != ExploreState.COMPLETE:
                self.state = ExploreState.IDLE
            self.cancel_nav()
            self.broadcast(self._status_msg())

    def stop(self):
        self.active = False
