"""Address suggestions while the driver types (leftover packages, typed routes).

Google Places Autocomplete (New) when the key has it enabled; picking a Google suggestion
needs one Place Details call for the ZIP (same session token: billed as one session).
Otherwise — no key, or Places not enabled on it — Photon (OpenStreetMap, free, no key),
whose results already carry the whole address.
"""

import asyncio
import hashlib
import re
import time
from typing import Literal

import httpx
from pydantic import BaseModel, Field

from app.geocoding.cache import log

GOOGLE_AUTOCOMPLETE = "https://places.googleapis.com/v1/places:autocomplete"
GOOGLE_DETAILS = "https://places.googleapis.com/v1/places/{id}"
PHOTON = "https://photon.komoot.io/api/"
# After Google refuses (Places API not enabled), don't ask it again for a while.
GOOGLE_RETRY_S = 600
_google_off_until = 0.0
# ~80 km: suggestions farther than this from the route are not the driver's.
NEAR_DEG = 0.75

STATES = {
    "alabama": "AL", "alaska": "AK", "arizona": "AZ", "arkansas": "AR", "california": "CA",
    "colorado": "CO", "connecticut": "CT", "delaware": "DE", "district of columbia": "DC",
    "florida": "FL", "georgia": "GA", "hawaii": "HI", "idaho": "ID", "illinois": "IL",
    "indiana": "IN", "iowa": "IA", "kansas": "KS", "kentucky": "KY", "louisiana": "LA",
    "maine": "ME", "maryland": "MD", "massachusetts": "MA", "michigan": "MI", "minnesota": "MN",
    "mississippi": "MS", "missouri": "MO", "montana": "MT", "nebraska": "NE", "nevada": "NV",
    "new hampshire": "NH", "new jersey": "NJ", "new mexico": "NM", "new york": "NY",
    "north carolina": "NC", "north dakota": "ND", "ohio": "OH", "oklahoma": "OK", "oregon": "OR",
    "pennsylvania": "PA", "rhode island": "RI", "south carolina": "SC", "south dakota": "SD",
    "tennessee": "TN", "texas": "TX", "utah": "UT", "vermont": "VT", "virginia": "VA",
    "washington": "WA", "west virginia": "WV", "wisconsin": "WI", "wyoming": "WY",
}


class PlaceAddress(BaseModel):
    street: str
    unit: str | None = None
    city: str | None = None
    state: str | None = None
    zip: str | None = None
    lat: float | None = None
    lng: float | None = None


class Suggestion(BaseModel):
    id: str
    # "8952 N Cedar Pass Rd" and "Eagle Mountain, UT 84005"
    main: str
    secondary: str
    provider: Literal["google", "photon"]
    # Known right away for Photon; Google needs /places/details first.
    address: PlaceAddress | None = None


class AutocompleteRequest(BaseModel):
    q: str = Field(min_length=2, max_length=200)
    lat: float | None = Field(default=None, ge=-90, le=90)
    lng: float | None = Field(default=None, ge=-180, le=180)
    session: str | None = Field(default=None, max_length=64)


class AutocompleteResponse(BaseModel):
    provider: str
    suggestions: list[Suggestion]


class PlacesUnavailable(Exception):
    pass


async def autocomplete(client: httpx.AsyncClient, api_key: str, body: AutocompleteRequest) -> AutocompleteResponse:
    global _google_off_until
    if api_key and time.monotonic() >= _google_off_until:
        try:
            return AutocompleteResponse(provider="google", suggestions=await google_autocomplete(client, api_key, body))
        except PlacesUnavailable:
            _google_off_until = time.monotonic() + GOOGLE_RETRY_S
            log.warning("Google Places unavailable for this key; using Photon for suggestions")
    return AutocompleteResponse(provider="photon", suggestions=await photon_autocomplete(client, body))


async def google_autocomplete(client: httpx.AsyncClient, api_key: str, body: AutocompleteRequest) -> list[Suggestion]:
    request: dict = {"input": body.q, "includedRegionCodes": ["us"], "languageCode": "en"}
    if body.lat is not None and body.lng is not None:
        request["locationBias"] = {"circle": {"center": {"latitude": body.lat, "longitude": body.lng}, "radius": 30000.0}}
        request["origin"] = {"latitude": body.lat, "longitude": body.lng}
    if body.session:
        request["sessionToken"] = body.session
    response = await client.post(GOOGLE_AUTOCOMPLETE, json=request, headers={"X-Goog-Api-Key": api_key})
    if response.status_code in (401, 403):
        raise PlacesUnavailable(response.text[:200])
    response.raise_for_status()
    out = []
    for item in response.json().get("suggestions", []):
        p = item.get("placePrediction")
        if not p:
            continue
        fmt = p.get("structuredFormat") or {}
        main = (fmt.get("mainText") or {}).get("text") or (p.get("text") or {}).get("text", "")
        secondary = ((fmt.get("secondaryText") or {}).get("text") or "").removesuffix(", USA")
        out.append(Suggestion(id=p["placeId"], main=main, secondary=secondary, provider="google"))
    return out


async def google_details(client: httpx.AsyncClient, api_key: str, place_id: str, session: str | None) -> PlaceAddress:
    params = {"sessionToken": session} if session else {}
    response = await client.get(
        GOOGLE_DETAILS.format(id=place_id),
        params=params,
        headers={"X-Goog-Api-Key": api_key, "X-Goog-FieldMask": "addressComponents,location"},
    )
    if response.status_code in (401, 403):
        raise PlacesUnavailable(response.text[:200])
    response.raise_for_status()
    return address_from_google(response.json())


def address_from_google(place: dict) -> PlaceAddress:
    parts = {t: c for c in place.get("addressComponents", []) for t in c.get("types", [])}

    def short(kind: str) -> str | None:
        c = parts.get(kind)
        return c.get("shortText") or c.get("longText") if c else None

    street = " ".join(x for x in (short("street_number"), short("route")) if x)
    location = place.get("location") or {}
    return PlaceAddress(
        street=street,
        unit=short("subpremise"),
        city=short("locality") or short("sublocality") or short("postal_town"),
        state=short("administrative_area_level_1"),
        zip=short("postal_code"),
        lat=location.get("latitude"),
        lng=location.get("longitude"),
    )


async def photon_autocomplete(client: httpx.AsyncClient, body: AutocompleteRequest) -> list[Suggestion]:
    params: list[tuple[str, str]] = [("q", body.q), ("limit", "8"), ("lang", "en"), ("layer", "house"), ("layer", "street")]
    if body.lat is not None and body.lng is not None:
        params += [("lat", f"{body.lat:.4f}"), ("lon", f"{body.lng:.4f}")]
    response = await client.get(PHOTON, params=params, headers={"User-Agent": "easy-ground/0"})
    response.raise_for_status()
    out: list[Suggestion] = []
    seen: set[str] = set()
    # OSM often has the street but not the house: keep the number the driver typed.
    typed = re.match(r"\s*(\d+[A-Za-z]?)\s+\S", body.q)
    for feature in response.json().get("features", []):
        s = suggestion_from_photon(feature, typed.group(1) if typed else None)
        if not s:
            continue
        # Location bias is soft in Photon: drop matches far from the route.
        if _far(s.address, body):
            continue
        if s.main + s.secondary not in seen:
            seen.add(s.main + s.secondary)
            out.append(s)
    return out[:6]


def _far(a: PlaceAddress | None, body: AutocompleteRequest) -> bool:
    if body.lat is None or body.lng is None or not a or a.lat is None or a.lng is None:
        return False
    return abs(a.lat - body.lat) > NEAR_DEG or abs(a.lng - body.lng) > NEAR_DEG * 1.3


def suggestion_from_photon(feature: dict, typed_number: str | None = None) -> Suggestion | None:
    p = feature.get("properties", {})
    if p.get("countrycode", "").upper() != "US":
        return None
    road = p.get("street") or (p.get("name") if p.get("type") == "street" else None)
    if not road:
        return None
    number = p.get("housenumber") or typed_number
    street = f"{number} {road}" if number else road
    state = STATES.get((p.get("state") or "").lower(), p.get("state"))
    city = p.get("city") or p.get("town") or p.get("village") or p.get("district")
    zip_code = (p.get("postcode") or "")[:5] or None
    lng, lat = (feature.get("geometry") or {}).get("coordinates", [None, None])
    secondary = ", ".join(x for x in (city, " ".join(y for y in (state, zip_code) if y)) if x)
    return Suggestion(
        id=f"osm:{p.get('osm_type', '')}{p.get('osm_id', '')}",
        main=street,
        secondary=secondary,
        provider="photon",
        # A street-only match has no point for this house: let the geocoder place it.
        address=PlaceAddress(
            street=street,
            city=city,
            state=state,
            zip=zip_code,
            lat=lat if p.get("housenumber") else None,
            lng=lng if p.get("housenumber") else None,
        ),
    )


# --- Business names -------------------------------------------------------------------
# Geocoding says whether an address is a business, not which one. Places Nearby Search
# around the geocoded point lists what is there; the business is the one at the same house
# number (and suite, when the stop has one), preferring the manifest's customer name.
# Cached per stop for 30 days, misses too.

GOOGLE_NEARBY = "https://places.googleapis.com/v1/places:searchNearby"
NEARBY_FIELDS = "places.displayName,places.types,places.primaryType,places.formattedAddress"
NAME_CACHE_TTL_S = 30 * 24 * 3600
# Search this far around the geocoded point (a building's businesses can sit off its rooftop point).
NEARBY_RADIUS_M = 60.0
NAME_CONCURRENCY = 5
# Results that are the address itself, not something at it.
_NOT_A_BUSINESS = {"street_address", "premise", "subpremise", "route", "postal_code", "locality", "political", "geocode",
                   "neighborhood", "administrative_area_level_1", "administrative_area_level_2", "country"}
# Parts of a place, not the business a package goes to.
_NOT_THE_BUSINESS = re.compile(r"\b(LOADING DOCK|PARKING|GARAGE|ENTRANCE|EXIT|ATM|EV CHARG\w*|BUS STOP|DROP ?BOX|MAILBOX)\b", re.IGNORECASE)
# Words that say nothing about which business it is.
_NAME_NOISE = {"THE", "INC", "LLC", "CO", "CORP", "COMPANY", "OF", "AND", "&", "LTD", "STORE"}


class BusinessNameItem(BaseModel):
    id: str = Field(max_length=40)
    # The stop's street ("1201 F ST NW"): its house number picks the place.
    address: str = Field(min_length=3, max_length=300)
    lat: float = Field(ge=-90, le=90)
    lng: float = Field(ge=-180, le=180)
    unit: str | None = Field(default=None, max_length=60)
    # The manifest's customer, often the company's name.
    customer: str | None = Field(default=None, max_length=120)


class BusinessNamesRequest(BaseModel):
    items: list[BusinessNameItem] = Field(max_length=100)


class BusinessName(BaseModel):
    id: str
    name: str | None


class BusinessNamesResponse(BaseModel):
    # False when Places isn't enabled for the key: the app says nothing then.
    available: bool
    names: list[BusinessName]


def _words(text: str | None) -> set[str]:
    return {w for w in re.sub(r"[^A-Z0-9 ]+", " ", (text or "").upper()).split() if w not in _NAME_NOISE}


def _unit_of(formatted: str) -> str | None:
    """"1201 F St NW #200, Washington…" → "200"."""
    m = re.search(r"(?:#|\b(?:STE|SUITE|UNIT|APT)\.?)\s*([A-Z0-9-]+)", formatted.split(",")[0].upper())
    return m.group(1) if m else None


def pick_business(places: list[dict], address: str, unit: str | None = None, customer: str | None = None) -> str | None:
    """The business at this street address: same house number, then the best by customer
    name, suite, and being the whole address rather than one suite of it."""
    house = (address.split() or [""])[0].upper()
    # "STE 900", "# 900", "900" → "900"
    want_unit = (re.sub(r"[^A-Z0-9 -]+", " ", unit.upper()).split() or [None])[-1] if unit else None
    want_name = _words(customer)
    best: tuple[int, str] | None = None
    for order, p in enumerate(places):
        name = (p.get("displayName") or {}).get("text")
        formatted = p.get("formattedAddress") or ""
        if not name or set(p.get("types", [])) <= _NOT_A_BUSINESS or _NOT_THE_BUSINESS.search(name):
            continue
        if not house.isdigit() or (formatted.split() or [""])[0].upper() != house:
            continue
        have_unit = _unit_of(formatted)
        score = -order  # Google ranks by prominence: the main business first
        if want_name and want_name & _words(name):
            score += 100
        if want_unit:
            score += 20 if have_unit == want_unit else (-20 if have_unit else 0)
        elif not have_unit:
            score += 5
        # "1201 F Street" (the building's own listing) is less useful than a tenant.
        if _words(name) <= _words(address) | {"STREET", "AVENUE", "ROAD", "BUILDING"}:
            score -= 10
        if best is None or score > best[0]:
            best = (score, name)
    return best[1] if best else None


def _name_key(item: BusinessNameItem) -> str:
    raw = f"{' '.join(item.address.upper().split())}|{item.unit or ''}|{(item.customer or '').upper()}|{item.lat:.4f},{item.lng:.4f}"
    return "bizname:v2:" + hashlib.sha256(raw.encode()).hexdigest()[:32]


async def business_names(client: httpx.AsyncClient, api_key: str, body: BusinessNamesRequest, redis=None) -> BusinessNamesResponse:
    global _google_off_until
    if not api_key or time.monotonic() < _google_off_until:
        return BusinessNamesResponse(available=False, names=[])
    semaphore = asyncio.Semaphore(NAME_CONCURRENCY)

    async def one(item: BusinessNameItem) -> BusinessName | None:
        key = _name_key(item)
        if redis is not None:
            try:
                cached = await redis.get(key)
                if cached is not None:
                    text = cached.decode() if isinstance(cached, bytes) else cached
                    return BusinessName(id=item.id, name=text or None)
            except Exception:  # noqa: BLE001 — cache is best-effort
                log.warning("business name cache read failed", exc_info=True)
        async with semaphore:
            response = await client.post(
                GOOGLE_NEARBY,
                json={
                    "maxResultCount": 20,
                    "rankPreference": "POPULARITY",
                    "locationRestriction": {
                        "circle": {"center": {"latitude": item.lat, "longitude": item.lng}, "radius": NEARBY_RADIUS_M}
                    },
                },
                headers={"X-Goog-Api-Key": api_key, "X-Goog-FieldMask": NEARBY_FIELDS},
            )
        if response.status_code in (401, 403):
            return None  # Places is off for this key
        if response.status_code != 200:
            return BusinessName(id=item.id, name=None)  # not cached: try again next time
        name = pick_business(response.json().get("places", []), item.address, item.unit, item.customer)
        if redis is not None:
            try:
                await redis.set(key, name or "", ex=NAME_CACHE_TTL_S)
            except Exception:  # noqa: BLE001 — cache is best-effort
                log.warning("business name cache write failed", exc_info=True)
        return BusinessName(id=item.id, name=name)

    results = await asyncio.gather(*(one(i) for i in body.items))
    if any(r is None for r in results):
        _google_off_until = time.monotonic() + GOOGLE_RETRY_S
        log.warning("Google Places unavailable for this key; no business names")
        return BusinessNamesResponse(available=False, names=[])
    return BusinessNamesResponse(available=True, names=[r for r in results if r is not None])
