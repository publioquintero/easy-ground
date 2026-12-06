"""Turn-by-turn directions from the driver's position to one stop, for the in-app navigation.

Google Routes gives each step's instruction and geometry. Without a Google key the public
OSRM server is used instead (free, OpenStreetMap roads), so navigation still works in dev.
The steps' geometries are stitched into one path, and each step records where it ends in
that path, so the app can tell which step the driver is on from where they are on the line.
"""

import httpx

from app.routing.google_routes import RoutesError, _seconds, decode_polyline
from app.routing.models import NavigateRequest, NavigateResponse, NavStep

GOOGLE_URL = "https://routes.googleapis.com/directions/v2:computeRoutes"
GOOGLE_FIELDS = (
    "routes.distanceMeters,routes.duration,routes.legs.steps.distanceMeters,routes.legs.steps.staticDuration,"
    "routes.legs.steps.polyline.encodedPolyline,routes.legs.steps.navigationInstruction"
)
OSRM_URL = "https://router.project-osrm.org/route/v1/driving"


def _stitch(raw_steps: list[tuple[list[tuple[float, float]], dict]]) -> tuple[list[tuple[float, float]], list[NavStep]]:
    """Join step geometries (each starts where the last ended) into one path + steps."""
    path: list[tuple[float, float]] = []
    steps: list[NavStep] = []
    for geometry, info in raw_steps:
        segment = geometry[1:] if path and geometry and geometry[0] == path[-1] else geometry
        path.extend(segment)
        if not path:
            continue
        steps.append(NavStep(**info, end_index=len(path) - 1))
    return path, steps


def _waypoint(lat: float, lng: float, heading: float | None = None) -> dict:
    location: dict = {"latLng": {"latitude": lat, "longitude": lng}}
    if heading is not None:
        location["heading"] = round(heading) % 360
    return {"location": location}


async def google_navigate(client: httpx.AsyncClient, api_key: str, body: NavigateRequest) -> NavigateResponse:
    request = {
        # Heading makes the route start in the direction the truck is already going.
        "origin": _waypoint(body.origin.lat, body.origin.lng, body.heading),
        "destination": _waypoint(body.destination.lat, body.destination.lng),
        "travelMode": "DRIVE",
        "routingPreference": "TRAFFIC_UNAWARE",
        "languageCode": "en-US",
        "units": "IMPERIAL",
    }
    response = await client.post(
        GOOGLE_URL, json=request, headers={"X-Goog-Api-Key": api_key, "X-Goog-FieldMask": GOOGLE_FIELDS}
    )
    if response.status_code != 200:
        raise RoutesError(f"Routes API {response.status_code}: {response.text[:200]}")
    routes = response.json().get("routes") or []
    if not routes:
        raise RoutesError("no route to this stop")
    route = routes[0]
    raw = []
    for leg in route.get("legs", []):
        for step in leg.get("steps", []):
            nav = step.get("navigationInstruction") or {}
            raw.append(
                (
                    decode_polyline(step.get("polyline", {}).get("encodedPolyline", "")),
                    {
                        "instruction": nav.get("instructions") or "Continue",
                        "maneuver": (nav.get("maneuver") or "STRAIGHT").upper(),
                        "distance_m": step.get("distanceMeters", 0),
                        "duration_s": _seconds(step.get("staticDuration", "0s")),
                    },
                )
            )
    path, steps = _stitch(raw)
    return NavigateResponse(
        provider="google",
        path=path,
        distance_m=route.get("distanceMeters", sum(s.distance_m for s in steps)),
        duration_s=_seconds(route.get("duration", "0s")) or sum(s.duration_s for s in steps),
        steps=steps,
    )


def osrm_maneuver(kind: str, modifier: str | None) -> str:
    """OSRM's type + modifier → the Google-style maneuver names the app draws."""
    if kind == "depart":
        return "DEPART"
    if kind == "arrive":
        return "ARRIVE"
    if kind in ("roundabout", "rotary", "roundabout turn"):
        return "ROUNDABOUT_RIGHT"
    mod = (modifier or "straight").replace(" ", "_")
    names = {
        "uturn": "UTURN_LEFT",
        "sharp_right": "TURN_SHARP_RIGHT",
        "right": "TURN_RIGHT",
        "slight_right": "TURN_SLIGHT_RIGHT",
        "straight": "STRAIGHT",
        "slight_left": "TURN_SLIGHT_LEFT",
        "left": "TURN_LEFT",
        "sharp_left": "TURN_SHARP_LEFT",
    }
    if kind in ("merge", "on ramp", "off ramp", "fork"):
        return "MERGE" if kind == "merge" else ("RAMP_LEFT" if "left" in mod else "RAMP_RIGHT")
    return names.get(mod, "STRAIGHT")


def osrm_instruction(step: dict) -> str:
    m = step.get("maneuver", {})
    kind, modifier = m.get("type", ""), m.get("modifier")
    road = step.get("name") or ""
    onto = f" onto {road}" if road else ""
    if kind == "depart":
        return f"Head {modifier or 'out'}{' on ' + road if road else ''}"
    if kind == "arrive":
        return "You have arrived" if not modifier or modifier == "straight" else f"Destination on the {modifier}"
    if kind in ("roundabout", "rotary"):
        exit_no = m.get("exit")
        return f"At the roundabout, take exit {exit_no}{onto}" if exit_no else f"Enter the roundabout{onto}"
    if modifier == "uturn":
        return f"Make a U-turn{onto}"
    if modifier in (None, "straight"):
        return f"Continue{onto}"
    return f"Turn {modifier}{onto}"


async def osrm_navigate(client: httpx.AsyncClient, body: NavigateRequest) -> NavigateResponse:
    coords = f"{body.origin.lng},{body.origin.lat};{body.destination.lng},{body.destination.lat}"
    params = {"overview": "false", "steps": "true", "geometries": "geojson"}
    response = await client.get(f"{OSRM_URL}/{coords}", params=params, headers={"User-Agent": "easy-ground/0"})
    if response.status_code != 200:
        raise RoutesError(f"OSRM {response.status_code}")
    routes = response.json().get("routes") or []
    if not routes:
        raise RoutesError("no route to this stop")
    route = routes[0]
    raw = []
    for leg in route.get("legs", []):
        for step in leg.get("steps", []):
            geometry = [(lat, lng) for lng, lat in step.get("geometry", {}).get("coordinates", [])]
            m = step.get("maneuver", {})
            raw.append(
                (
                    geometry,
                    {
                        "instruction": osrm_instruction(step),
                        "maneuver": osrm_maneuver(m.get("type", ""), m.get("modifier")),
                        "distance_m": round(step.get("distance", 0)),
                        "duration_s": round(step.get("duration", 0)),
                    },
                )
            )
    path, steps = _stitch(raw)
    # OSRM ends with a zero-length "arrive" step; the app announces arrival on its own.
    if len(steps) > 1 and steps[-1].maneuver == "ARRIVE" and steps[-1].distance_m == 0:
        steps.pop()
        steps[-1] = steps[-1].model_copy(update={"end_index": len(path) - 1})
    return NavigateResponse(
        provider="osrm",
        path=path,
        distance_m=round(route.get("distance", 0)),
        duration_s=round(route.get("duration", 0)),
        steps=steps,
    )
