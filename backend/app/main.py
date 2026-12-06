import asyncio
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from typing import Annotated

import httpx
from fastapi import APIRouter, Depends, FastAPI, HTTPException, Request
from redis.asyncio import Redis

from app.config import Settings, get_settings
from app.geocoding.cache import GeocodeCache, RedisGeocodeCache
from app.geocoding.models import GeocodeRequest, GeocodeResponse
from app.geocoding.providers import CensusGeocoder, Geocoder, GoogleGeocoder
from app.geocoding.service import geocode_batch
from app.health import check_all
from app.places import (
    AutocompleteRequest,
    AutocompleteResponse,
    BusinessNamesRequest,
    BusinessNamesResponse,
    PlaceAddress,
    PlacesUnavailable,
    autocomplete,
    business_names,
    google_details,
)
from app.routing.google_matrix import MatrixError, road_matrix
from app.routing.google_routes import RoutesError, road_path
from app.routing.models import (
    NavigateRequest,
    NavigateResponse,
    RoadMatrixRequest,
    RoadMatrixResponse,
    RoadPathRequest,
    RoadPathResponse,
)
from app.routing.navigate import google_navigate, osrm_navigate
from app.storage import ensure_bucket


@asynccontextmanager
async def lifespan(app: FastAPI) -> AsyncIterator[None]:
    settings = get_settings()
    app.state.http = httpx.AsyncClient(timeout=10)
    app.state.redis = Redis.from_url(settings.redis_url, socket_connect_timeout=1, socket_timeout=1)
    await asyncio.to_thread(ensure_bucket, settings)
    try:
        yield
    finally:
        await app.state.http.aclose()
        await app.state.redis.aclose()


app = FastAPI(title="Easy Ground API", version="0.0.0", lifespan=lifespan)
api = APIRouter(prefix="/api")

SettingsDep = Annotated[Settings, Depends(get_settings)]


def get_geocoder(settings: SettingsDep) -> Geocoder:
    use_google = settings.geocoder == "google" or (settings.geocoder == "auto" and settings.google_maps_api_key)
    return GoogleGeocoder(settings.google_maps_api_key) if use_google else CensusGeocoder()


def get_geocode_cache(request: Request) -> GeocodeCache:
    return RedisGeocodeCache(request.app.state.redis)


def get_http(request: Request) -> httpx.AsyncClient:
    return request.app.state.http


@api.get("/health")
async def health(settings: SettingsDep) -> dict:
    return {"status": "ok", "services": await check_all(settings)}


@api.post("/geocode")
async def geocode(
    body: GeocodeRequest,
    geocoder: Annotated[Geocoder, Depends(get_geocoder)],
    cache: Annotated[GeocodeCache, Depends(get_geocode_cache)],
    http: Annotated[httpx.AsyncClient, Depends(get_http)],
) -> GeocodeResponse:
    return await geocode_batch(body, geocoder, cache, http)


@api.post("/routes/road-path")
async def route_road_path(
    body: RoadPathRequest,
    request: Request,
    settings: SettingsDep,
    http: Annotated[httpx.AsyncClient, Depends(get_http)],
) -> RoadPathResponse:
    """Road geometry + driving distance/time for points in order. Needs a Google key;
    without one the app keeps drawing straight lines."""
    if not settings.google_maps_api_key:
        raise HTTPException(status_code=501, detail="Road routing needs GOOGLE_MAPS_API_KEY")
    try:
        return await road_path(http, settings.google_maps_api_key, body.points, getattr(request.app.state, "redis", None))
    except RoutesError as error:
        raise HTTPException(status_code=502, detail=str(error)) from error
    except httpx.HTTPError as error:
        raise HTTPException(status_code=502, detail="Could not reach the routing service") from error


@api.post("/routes/matrix")
async def route_matrix(
    body: RoadMatrixRequest,
    request: Request,
    settings: SettingsDep,
    http: Annotated[httpx.AsyncClient, Depends(get_http)],
) -> RoadMatrixResponse:
    """Road distances between nearby points, for the optimizer. Needs a Google key; without
    one the app optimizes by straight-line distance."""
    if not settings.google_maps_api_key:
        raise HTTPException(status_code=501, detail="Road distances need GOOGLE_MAPS_API_KEY")
    try:
        return await road_matrix(
            http, settings.google_maps_api_key, body.points, body.neighbors, getattr(request.app.state, "redis", None)
        )
    except MatrixError as error:
        raise HTTPException(status_code=502, detail=str(error)) from error
    except httpx.HTTPError as error:
        raise HTTPException(status_code=502, detail="Could not reach the routing service") from error


@api.post("/routes/navigate")
async def route_navigate(
    body: NavigateRequest,
    settings: SettingsDep,
    http: Annotated[httpx.AsyncClient, Depends(get_http)],
) -> NavigateResponse:
    """Turn-by-turn steps from the driver to one stop (Google, or OSRM without a key)."""
    try:
        if settings.google_maps_api_key:
            return await google_navigate(http, settings.google_maps_api_key, body)
        return await osrm_navigate(http, body)
    except RoutesError as error:
        raise HTTPException(status_code=502, detail=str(error)) from error
    except httpx.HTTPError as error:
        raise HTTPException(status_code=502, detail="Could not reach the routing service") from error


@api.post("/places/autocomplete")
async def places_autocomplete(
    body: AutocompleteRequest,
    settings: SettingsDep,
    http: Annotated[httpx.AsyncClient, Depends(get_http)],
) -> AutocompleteResponse:
    """Address suggestions while typing."""
    try:
        return await autocomplete(http, settings.google_maps_api_key, body)
    except httpx.HTTPError as error:
        raise HTTPException(status_code=502, detail="Could not reach the suggestions service") from error


@api.post("/places/business-names")
async def places_business_names(
    body: BusinessNamesRequest,
    request: Request,
    settings: SettingsDep,
    http: Annotated[httpx.AsyncClient, Depends(get_http)],
) -> BusinessNamesResponse:
    """Names of the businesses at these addresses (needs Places enabled on the Google key)."""
    try:
        return await business_names(http, settings.google_maps_api_key, body, getattr(request.app.state, "redis", None))
    except httpx.HTTPError as error:
        raise HTTPException(status_code=502, detail="Could not reach the places service") from error


@api.get("/places/details")
async def places_details(
    id: str,
    settings: SettingsDep,
    http: Annotated[httpx.AsyncClient, Depends(get_http)],
    session: str | None = None,
) -> PlaceAddress:
    """The full address (with ZIP) of a Google suggestion."""
    if not settings.google_maps_api_key or not id.replace("-", "").replace("_", "").isalnum():
        raise HTTPException(status_code=400, detail="Unknown place")
    try:
        return await google_details(http, settings.google_maps_api_key, id, session)
    except (PlacesUnavailable, httpx.HTTPError) as error:
        raise HTTPException(status_code=502, detail="Could not get this address") from error


app.include_router(api)
