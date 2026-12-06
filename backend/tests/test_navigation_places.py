import json

import httpx
import pytest

from app import places
from app.places import (
    AutocompleteRequest,
    address_from_google,
    autocomplete,
    suggestion_from_photon,
)
from app.routing.google_routes import RoutesError
from app.routing.models import NavigateRequest, Point
from app.routing.navigate import (
    google_navigate,
    osrm_instruction,
    osrm_maneuver,
    osrm_navigate,
)

NAV = NavigateRequest(origin=Point(lat=40.0, lng=-112.0), destination=Point(lat=40.1, lng=-112.0), heading=90)


@pytest.mark.anyio
async def test_google_navigate_stitches_steps_and_sends_heading():
    seen = {}

    def handler(request: httpx.Request) -> httpx.Response:
        seen.update(json.loads(request.read()))
        return httpx.Response(200, json={"routes": [{
            "distanceMeters": 300, "duration": "40s",
            "legs": [{"steps": [
                {"distanceMeters": 100, "staticDuration": "10s", "polyline": {"encodedPolyline": "_p~iF~ps|U_ulLnnqC"},
                 "navigationInstruction": {"maneuver": "DEPART", "instructions": "Head north"}},
                {"distanceMeters": 200, "staticDuration": "30s", "polyline": {"encodedPolyline": "_flwFn`faV_mqNvxq`@"},
                 "navigationInstruction": {"maneuver": "TURN_RIGHT", "instructions": "Turn right onto Main St"}},
            ]}],
        }]})

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        out = await google_navigate(client, "k", NAV)
    assert seen["origin"]["location"]["heading"] == 90
    # The second step starts where the first ended: that point is not repeated.
    assert len(out.path) == 3
    assert [s.end_index for s in out.steps] == [1, 2]
    assert out.steps[1].maneuver == "TURN_RIGHT"
    assert (out.distance_m, out.duration_s) == (300, 40)


@pytest.mark.anyio
async def test_google_navigate_reports_errors():
    async with httpx.AsyncClient(transport=httpx.MockTransport(lambda _: httpx.Response(200, json={}))) as client:
        with pytest.raises(RoutesError):
            await google_navigate(client, "k", NAV)


@pytest.mark.anyio
async def test_osrm_navigate_drops_the_empty_arrive_step():
    body = {"routes": [{"distance": 120, "duration": 20, "legs": [{"steps": [
        {"distance": 50, "duration": 8, "name": "Main St", "maneuver": {"type": "depart", "modifier": "north"},
         "geometry": {"coordinates": [[-112.0, 40.0], [-112.0, 40.001]]}},
        {"distance": 70, "duration": 12, "name": "Oak Ave", "maneuver": {"type": "turn", "modifier": "left"},
         "geometry": {"coordinates": [[-112.0, 40.001], [-112.001, 40.001]]}},
        {"distance": 0, "duration": 0, "name": "Oak Ave", "maneuver": {"type": "arrive"},
         "geometry": {"coordinates": [[-112.001, 40.001], [-112.001, 40.001]]}},
    ]}]}]}
    async with httpx.AsyncClient(transport=httpx.MockTransport(lambda _: httpx.Response(200, json=body))) as client:
        out = await osrm_navigate(client, NAV)
    assert [s.maneuver for s in out.steps] == ["DEPART", "TURN_LEFT"]
    assert out.steps[-1].end_index == len(out.path) - 1
    assert out.steps[1].instruction == "Turn left onto Oak Ave"


def test_osrm_names():
    assert osrm_maneuver("turn", "slight right") == "TURN_SLIGHT_RIGHT"
    assert osrm_maneuver("roundabout", "right") == "ROUNDABOUT_RIGHT"
    assert osrm_instruction({"maneuver": {"type": "turn", "modifier": "uturn"}, "name": ""}) == "Make a U-turn"


def test_address_from_google_reads_components():
    a = address_from_google({
        "addressComponents": [
            {"types": ["street_number"], "shortText": "8952"},
            {"types": ["route"], "shortText": "N Cedar Pass Rd"},
            {"types": ["locality", "political"], "shortText": "Eagle Mountain"},
            {"types": ["administrative_area_level_1"], "shortText": "UT"},
            {"types": ["postal_code"], "shortText": "84005"},
        ],
        "location": {"latitude": 40.3, "longitude": -112.0},
    })
    assert (a.street, a.city, a.state, a.zip, a.lat) == ("8952 N Cedar Pass Rd", "Eagle Mountain", "UT", "84005", 40.3)


def test_photon_street_match_keeps_the_typed_house_number():
    feature = {
        "geometry": {"coordinates": [-112.0, 40.3]},
        "properties": {"countrycode": "US", "type": "street", "name": "Cedar Pass Road", "city": "Eagle Mountain",
                       "state": "Utah", "postcode": "84005"},
    }
    s = suggestion_from_photon(feature, "8952")
    assert s and s.main == "8952 Cedar Pass Road" and s.secondary == "Eagle Mountain, UT 84005"
    assert s.address and s.address.lat is None  # the street's point is not this house
    assert suggestion_from_photon({**feature, "properties": {**feature["properties"], "countrycode": "MX"}}) is None


@pytest.mark.anyio
async def test_autocomplete_falls_back_to_photon_when_google_refuses(monkeypatch):
    monkeypatch.setattr(places, "_google_off_until", 0.0)
    hosts = []

    def handler(request: httpx.Request) -> httpx.Response:
        hosts.append(request.url.host)
        if request.url.host == "places.googleapis.com":
            return httpx.Response(403, text="denied")
        return httpx.Response(200, json={"features": [{
            "geometry": {"coordinates": [-112.0, 40.3]},
            "properties": {"countrycode": "US", "housenumber": "12", "street": "Main St", "city": "Lehi", "state": "Utah"},
        }, {
            "geometry": {"coordinates": [-79.0, 36.0]},
            "properties": {"countrycode": "US", "housenumber": "12", "street": "Main St", "city": "Far", "state": "NC"},
        }]})

    req = AutocompleteRequest(q="12 Main", lat=40.3, lng=-112.0)
    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        out = await autocomplete(client, "k", req)
        again = await autocomplete(client, "k", req)
    assert out.provider == again.provider == "photon"
    assert [s.secondary for s in out.suggestions] == ["Lehi, UT"]  # the far one is dropped
    assert hosts.count("places.googleapis.com") == 1  # not asked again right away


def test_pick_business_matches_house_suite_and_customer():
    from app.places import pick_business

    found = [
        {"types": ["street_address"], "displayName": {"text": "1201 F St NW"}, "formattedAddress": "1201 F St NW, Washington"},
        {"types": ["restaurant"], "displayName": {"text": "Next Door Grill"}, "formattedAddress": "1199 F St NW, Washington"},
        {"types": ["parking"], "displayName": {"text": "One Parking"}, "formattedAddress": "1201 F St NW, Washington"},
        {"types": ["store"], "displayName": {"text": "Just Salad"}, "formattedAddress": "1201 F St NW, Washington"},
        {"types": ["consultant"], "displayName": {"text": "CIBC Private Wealth"}, "formattedAddress": "1201 F St NW #900, Washington"},
        {"types": ["corporate_office"], "displayName": {"text": "1201 F Street"}, "formattedAddress": "1201 F St NW, Washington"},
    ]
    assert pick_business(found, "1201 F ST NW") == "Just Salad"
    assert pick_business(found, "1201 F ST NW", unit="STE 900") == "CIBC Private Wealth"
    assert pick_business(found, "1201 F ST NW", customer="CIBC PRIVATE WEALTH MGMT") == "CIBC Private Wealth"
    assert pick_business(found[:2], "1201 F ST NW") is None


@pytest.mark.anyio
async def test_business_names_unavailable_when_places_is_off(monkeypatch):
    from app.places import BusinessNameItem, BusinessNamesRequest, business_names

    monkeypatch.setattr(places, "_google_off_until", 0.0)
    body = BusinessNamesRequest(items=[BusinessNameItem(id="1", address="123 Main St", lat=40, lng=-112)])
    async with httpx.AsyncClient(transport=httpx.MockTransport(lambda _: httpx.Response(403))) as client:
        out = await business_names(client, "k", body)
    assert out.available is False


@pytest.mark.anyio
async def test_business_names_finds_and_caches(monkeypatch):
    from app.places import BusinessNameItem, BusinessNamesRequest, business_names

    monkeypatch.setattr(places, "_google_off_until", 0.0)

    class FakeRedis:
        def __init__(self):
            self.data = {}

        async def get(self, k):
            return self.data.get(k)

        async def set(self, k, v, ex=None):
            self.data[k] = v.encode()

    calls = []

    def handler(request):
        calls.append(1)
        return httpx.Response(200, json={"places": [{"types": ["store"], "displayName": {"text": "Walgreens"},
                                                      "formattedAddress": "123 Main St, Lehi, UT"}]})

    redis = FakeRedis()
    body = BusinessNamesRequest(items=[BusinessNameItem(id="7", address="123 Main St", lat=40, lng=-112)])
    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        first = await business_names(client, "k", body, redis)
        second = await business_names(client, "k", body, redis)
    assert first.names[0].name == second.names[0].name == "Walgreens"
    assert len(calls) == 1
