import asyncio
import hashlib
import math
from collections import Counter

import httpx

from app.geocoding.cache import GeocodeCache
from app.geocoding.models import (
    AddressIn,
    GeocodeRequest,
    GeocodeResponse,
    GeocodeResult,
    RouteArea,
)
from app.geocoding.providers import Geocoder, house_number, normalize_address

# Be polite to free/public endpoints and stay under provider QPS limits.
MAX_CONCURRENCY = 5


def cache_key(provider: str, address: str, area_key: str) -> str:
    # Hash so customer addresses aren't readable as plain Redis keys.
    digest = hashlib.sha256(f"{normalize_address(address)}|{area_key}".encode()).hexdigest()[:32]
    # v4: building-center matches are trusted and neighbouring towns are searched (v3 kept
    # those as "review"/"not_found" for 30 days).
    return f"geocode:v4:{provider}:{digest}"


async def geocode_batch(
    request: GeocodeRequest, geocoder: Geocoder, cache: GeocodeCache, client: httpx.AsyncClient
) -> GeocodeResponse:
    semaphore = asyncio.Semaphore(MAX_CONCURRENCY)

    async def one(item_id: str, address: str, area: RouteArea) -> GeocodeResult:
        key = cache_key(geocoder.name, address, area.cache_key())
        if (hit := await cache.get(key)) is not None:
            return hit.model_copy(update={"id": item_id, "cached": True})
        async with semaphore:
            try:
                result = await geocoder.geocode(client, item_id, address, area)
            except httpx.HTTPError:
                return GeocodeResult(id=item_id, status="error", provider=geocoder.name)
        if result.status in ("ok", "review", "not_found"):
            await cache.set(key, result)
        return result

    def area_for(a: AddressIn) -> RouteArea:
        return RouteArea(zip=a.zip) if a.zip else request.area

    results = list(await asyncio.gather(*(one(a.id, a.address, area_for(a)) for a in request.addresses)))

    # A route crosses ZIP boundaries, but a ZIP filter only matches inside that ZIP. Retry the
    # misses in the city/state where the other stops were found.
    if request.area.zip:
        fallback = _dominant_city(results)
        has_own_zip = {a.id for a in request.addresses if a.zip}
        missing = [i for i, r in enumerate(results) if r.status == "not_found" and r.id not in has_own_zip]
        if fallback and missing:
            by_id = {a.id: a.address for a in request.addresses}
            retried = await asyncio.gather(*(one(results[i].id, by_id[results[i].id], fallback) for i in missing))
            for i, result in zip(missing, retried, strict=True):
                if result.status in ("ok", "review"):
                    results[i] = result

    # Routes cross into neighbouring towns ("1770 Eagle Glen Cir" is in West Bountiful, not the
    # route's Centerville). Still missing, or only matched to a street without this house:
    # try the towns around the route, nearest first, and keep an exact match close to it.
    # The route's center: its stops found here, else the one the app sent (a re-check of a few).
    area_centre = (request.area.lat, request.area.lng) if request.area.lat is not None and request.area.lng is not None else None
    centre = _centre(results) or area_centre
    state = _dominant_state(results) or request.area.state
    towns_of = getattr(geocoder, "nearby_towns", None)
    by_id = {a.id: a.address for a in request.addresses}
    lost = [i for i, r in enumerate(results) if not _found_this_house(r, by_id[r.id])]
    if centre and state and towns_of and lost:
        tried = {(r.city or "").upper() for r in results if r.status == "ok"} | {(request.area.city or "").upper()}
        towns = [t for t in await towns_of(client, centre[0], centre[1], NEIGHBOUR_KM * 1000) if t.upper() not in tried]

        async def next_door(i: int) -> None:
            address = by_id[results[i].id]
            for town in towns[:MAX_TOWNS]:
                found = await one(results[i].id, address, RouteArea(city=town, state=state))
                if (
                    found.status == "ok"
                    and _found_this_house(found, address, strict=True)
                    and found.lat is not None
                    and found.lng is not None
                    and _km(centre, (found.lat, found.lng)) <= NEIGHBOUR_KM
                ):
                    results[i] = found
                    return

        await asyncio.gather(*(next_door(i) for i in lost))
    return GeocodeResponse(provider=geocoder.name, results=results)


# How far from the route's other stops a stop found in a neighbouring town may be.
NEIGHBOUR_KM = 15
# Towns tried per lost stop (each one is a geocoding call; misses are cached).
MAX_TOWNS = 8


def _found_this_house(result: GeocodeResult, address: str, strict: bool = False) -> bool:
    """Whether the result is this house (not just its street). `strict` checks "ok" ones too."""
    if result.status == "ok" and not strict:
        return True
    if result.status not in ("ok", "review") or not result.formatted:
        return False
    number = house_number(address)
    return number is None or result.formatted.upper().startswith(f"{number} ")


def _centre(results: list[GeocodeResult]) -> tuple[float, float] | None:
    points = [(r.lat, r.lng) for r in results if r.status == "ok" and r.lat is not None and r.lng is not None]
    if not points:
        return None
    return sum(p[0] for p in points) / len(points), sum(p[1] for p in points) / len(points)


def _dominant_state(results: list[GeocodeResult]) -> str | None:
    states = Counter(r.state for r in results if r.status == "ok" and r.state)
    return states.most_common(1)[0][0] if states else None


def _km(a: tuple[float, float], b: tuple[float, float]) -> float:
    x = math.radians(b[1] - a[1]) * math.cos(math.radians((a[0] + b[0]) / 2))
    return math.hypot(x, math.radians(b[0] - a[0])) * 6371


def _dominant_city(results: list[GeocodeResult]) -> RouteArea | None:
    cities = Counter((r.city, r.state) for r in results if r.status in ("ok", "review") and r.city and r.state)
    if not cities:
        return None
    (city, state), _ = cities.most_common(1)[0]
    return RouteArea(city=city, state=state)
