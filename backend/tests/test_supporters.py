"""Atlas supporters: Afdian's request and webhook signatures, orders counted once and only when read back
from Afdian, claims handing their key out once, redeeming by order number, and the image generator's
gated render."""

import base64
import hashlib
import os
import time

import pytest
from fastapi import HTTPException

os.environ.setdefault("IP_HASH_SECRET", "atlas-test-secret")
os.environ.setdefault("ADMIN_API_KEY", "atlas-test-admin")

from services import afdian, supporters  # noqa: E402

PLAN = "a45353328af911eb973052540025c377"
BUYER = "adf397fe8374811eaacee52540025c377"


@pytest.fixture
def store(monkeypatch, tmp_path):
    monkeypatch.setattr(supporters, "_DB_PATH", str(tmp_path / "supporters.sqlite3"))
    monkeypatch.setattr(supporters, "_schema_ready", False)
    monkeypatch.setattr(supporters, "PLAN_IDS", (PLAN,))
    monkeypatch.setattr(afdian, "AFDIAN_USER_ID", "creator")
    monkeypatch.setattr(afdian, "AFDIAN_TOKEN", "token")
    # Afdian as a dict of its orders, by order number
    orders: dict[str, dict] = {}
    monkeypatch.setattr(afdian, "query_orders", lambda nos: [orders[n] for n in nos if n in orders])
    monkeypatch.setattr(afdian, "recent_orders", lambda page, per_page: (list(orders.values())[::-1], 1))
    return orders


def _order(no, months=1, plan=PLAN, user=BUYER, custom="", status=2):
    return {
        "out_trade_no": no,
        "user_id": user,
        "plan_id": plan,
        "month": months,
        "total_amount": f"{5 * months}.00",
        "status": status,
        "custom_order_id": custom,
    }


# ---------- Afdian's signatures ----------


def test_request_sign_matches_afdians_documented_example():
    # the example in Afdian's "Webhook 与 API 文档"
    assert afdian.sign_request("123", "abc", '{"a":333}', 1624339905) == "a4acc28b81598b7e5d84ebdc3e91710c"


# a throwaway 1024-bit key of the tests' own (never Afdian's), so signing needs no crypto library
_TEST_N = int(
    "d2b39b324f84c19208f185efe418a88bd3397500f5d2e5aa1de93ceff4220e1c040e95c4d823fe14aa58d5829bc239a1"
    "e2f6a6554ba7beebbbdf67bf1a80276682fbfc8ac520cac168545dd5f6ef32f51278c6549456eef7030efac237268dee"
    "c47b40c124279f1a9b351eb28a272288ae73b7dfd7391af9005ec7fe6e233c9b",
    16,
)
_TEST_D = int(
    "8bfb2f1c59a0054a140f01c0c2756f6495cc1263b4ed8c0f5d17db983f4570c2441fbc78ae701b1977a2d516948c90e5"
    "707815418da5c03db4ef5369af1d7d0e73f6640ae3c7d23bb01aa6097cf1fa6383963ed7eef9b79873b2239d83532ebc"
    "07e1b738fe84f7717ebae4a6a89518bb20e591d567c2cf9bb519b0763ef823e1",
    16,
)


def _sign(order):
    """PKCS#1 v1.5 with SHA-256, written out by hand, as Afdian signs."""
    data = "".join(order[k] for k in ("out_trade_no", "user_id", "plan_id", "total_amount")).encode()
    info = afdian._SHA256_PREFIX + hashlib.sha256(data).digest()
    size = (_TEST_N.bit_length() + 7) // 8
    block = b"\x00\x01" + b"\xff" * (size - 3 - len(info)) + b"\x00" + info
    return base64.b64encode(pow(int.from_bytes(block, "big"), _TEST_D, _TEST_N).to_bytes(size, "big")).decode()


def test_webhook_signature_checks_out_and_any_change_breaks_it():
    order = _order("202612110000000000000001")
    sign = _sign(order)
    assert afdian.verify_webhook(order, sign, n=_TEST_N)
    assert not afdian.verify_webhook({**order, "total_amount": "500.00"}, sign, n=_TEST_N)
    assert not afdian.verify_webhook({**order, "plan_id": "other"}, sign, n=_TEST_N)
    assert not afdian.verify_webhook(order, "", n=_TEST_N)
    assert not afdian.verify_webhook(order, "not base64!", n=_TEST_N)
    # and against Afdian's real key, a signature of ours is no good
    assert not afdian.verify_webhook(order, sign)


def test_order_link_carries_the_claim():
    url = afdian.order_link(PLAN, "c" * 24, 3)
    assert url.startswith("https://afdian.com/order/create?")
    assert f"plan_id={PLAN}" in url and "custom_order_id=" + "c" * 24 in url and "month=3" in url


# ---------- orders and claims ----------


def test_the_price_shows_as_a_plain_amount():
    assert afdian._price("8") == "8"
    assert afdian._price("7.50") == "7.5"
    assert afdian._price("") == afdian._price("free") == afdian._price("0") == afdian._price("-3") == ""


def test_a_paid_claim_hands_its_key_out_once(store):
    claim = supporters.create_claim("203.0.113.5", None, 1)
    assert supporters.claim_status(claim["id"], claim["secret"]) == {"state": "pending"}
    store["1001000000"] = _order("1001000000", custom=claim["id"])
    supporters.reconcile()
    paid = supporters.claim_status(claim["id"], claim["secret"])
    assert paid["state"] == "paid" and paid["key"].startswith("sup_")
    again = supporters.claim_status(claim["id"], claim["secret"])
    assert again["state"] == "paid" and "key" not in again
    found = supporters.lookup_key(paid["key"])
    assert found["active"] and found["expires"] == pytest.approx(paid["expires"], abs=2)


def test_a_claim_needs_its_secret(store):
    claim = supporters.create_claim("203.0.113.5", None, 1)
    with pytest.raises(HTTPException) as e:
        supporters.claim_status(claim["id"], "wrong")
    assert e.value.status_code == 404


def test_orders_count_once_and_months_stack(store):
    import time

    store["1001000001"] = _order("1001000001", months=1)
    supporters.reconcile()
    supporters.reconcile()  # read back again: nothing new
    store["1001000002"] = _order("1001000002", months=3)
    supporters.reconcile()
    (row,) = supporters.listing()
    assert row["orders"] == 2 and row["afdian_users"] == [BUYER]
    assert row["expires"] == pytest.approx(time.time() + 4 * supporters.MONTH_SECONDS, abs=5)


def test_donations_and_other_plans_dont_count(store):
    store["1001000003"] = _order("1001000003", plan="")  # custom amount
    store["1001000004"] = _order("1001000004", plan="other-plan")
    store["1001000005"] = _order("1001000005", status=1)
    supporters.reconcile()
    assert supporters.listing() == []
    with pytest.raises(HTTPException) as e:
        supporters.redeem("203.0.113.5", "1001000003")
    assert e.value.status_code == 404


def test_an_order_kept_before_its_plan_was_set_up_still_counts(store, monkeypatch):
    # paid while AFDIAN_PLAN_IDS missed the plan: kept, not counted
    monkeypatch.setattr(supporters, "PLAN_IDS", ("other-plan",))
    store["1001000006"] = _order("1001000006")
    store["1001000007"] = _order("1001000007")
    supporters.reconcile()
    assert supporters.listing() == []
    monkeypatch.setattr(supporters, "PLAN_IDS", (PLAN,))
    # redeeming reads it back again and counts it
    got = supporters.redeem("203.0.113.5", "1001000006")
    assert supporters.require_active(got["key"])
    # and the read-back counts the other, once
    supporters.reconcile()
    supporters.reconcile()
    [row] = supporters.listing()
    assert row["expires"] - time.time() > 2 * supporters.MONTH_SECONDS - 60
    assert row["expires"] - time.time() < 2 * supporters.MONTH_SECONDS + 60


def test_an_odd_afdian_answer_is_an_afdian_error(monkeypatch):
    import io
    import json as _json

    monkeypatch.setattr(afdian, "AFDIAN_USER_ID", "creator")
    monkeypatch.setattr(afdian, "AFDIAN_TOKEN", "token")
    for answer in (None, [], "x", {"ec": 200, "data": [1]}, {"ec": 200, "data": {"list": 5}}):
        monkeypatch.setattr(
            afdian.urllib.request, "urlopen", lambda req, timeout, a=answer: io.BytesIO(_json.dumps(a).encode())
        )
        with pytest.raises(afdian.AfdianError):
            afdian.query_orders(["1001000008"])
    monkeypatch.setattr(
        afdian.urllib.request,
        "urlopen",
        lambda req, timeout: io.BytesIO(_json.dumps({"ec": 200, "data": {"list": [], "total_page": "x"}}).encode()),
    )
    with pytest.raises(afdian.AfdianError):
        afdian.recent_orders()


def test_redeeming_an_order_number_gives_a_new_key_and_revokes_the_old(store):
    claim = supporters.create_claim("203.0.113.5", None, 1)
    store["1001000006"] = _order("1001000006", custom=claim["id"])
    supporters.reconcile()
    first = supporters.claim_status(claim["id"], claim["secret"])["key"]
    # paid without our link: redeemed straight from Afdian (read back on the spot)
    store["1001000007"] = _order("1001000007")
    second = supporters.redeem("203.0.113.6", "1001000007")["key"]
    assert supporters.lookup_key(first) is None
    assert supporters.lookup_key(second)["active"]
    # the same Afdian account's orders all went to one supporter
    assert len(supporters.listing()) == 1


def test_a_renewal_claim_extends_the_keys_supporter_and_hands_out_no_key(store):
    granted = supporters.grant(1, "test")
    claim = supporters.create_claim("203.0.113.5", granted["key"], 1)
    assert claim["renewal"]
    store["1001000008"] = _order("1001000008", user="someone-else", custom=claim["id"])
    supporters.reconcile()
    status = supporters.claim_status(claim["id"], claim["secret"])
    assert status["state"] == "paid" and "key" not in status
    assert status["expires"] == pytest.approx(granted["expires"] + supporters.MONTH_SECONDS, abs=5)
    assert supporters.lookup_key(granted["key"])["active"]


def test_claims_and_redeems_are_rate_limited(store, monkeypatch):
    monkeypatch.setattr(supporters, "CLAIM_WINDOWS", ((3600, 2),))
    supporters.create_claim("203.0.113.9", None, 1)
    supporters.create_claim("203.0.113.9", None, 1)
    with pytest.raises(HTTPException) as e:
        supporters.create_claim("203.0.113.9", None, 1)
    assert e.value.status_code == 429
    supporters.create_claim("203.0.113.10", None, 1)  # another visitor still can


def test_claims_need_payments_set_up(store, monkeypatch):
    monkeypatch.setattr(supporters, "PLAN_IDS", ())
    with pytest.raises(HTTPException) as e:
        supporters.create_claim("203.0.113.5", None, 1)
    assert e.value.status_code == 503
    monkeypatch.setattr(supporters, "PLAN_IDS", (PLAN,))
    with pytest.raises(HTTPException) as e:
        supporters.create_claim("203.0.113.5", None, 2)
    assert e.value.status_code == 422


def test_expired_and_bad_keys(store):
    granted = supporters.grant(1, "test")
    assert supporters.require_active(granted["key"])["id"] == granted["id"]
    supporters.extend(granted["id"], -2)
    with pytest.raises(HTTPException) as e:
        supporters.require_active(granted["key"])
    assert e.value.status_code == 403
    for bad in (None, "", "sup_short", "atl_" + "x" * 32, "sup_" + "x" * 32):
        with pytest.raises(HTTPException) as e:
            supporters.require_active(bad)
        assert e.value.status_code == 401


# ---------- the webhook ----------


def test_a_signed_webhook_reads_its_order_back(store, monkeypatch):
    monkeypatch.setattr(afdian, "verify_webhook", lambda order, sign: sign == "good")
    asked = []
    real = afdian.query_orders
    monkeypatch.setattr(afdian, "query_orders", lambda nos: asked.append(nos) or real(nos))
    store["1001000010"] = _order("1001000010", months=2)
    # what the webhook says about the months doesn't matter: Afdian's own answer does
    supporters.handle_webhook({"data": {"order": {**_order("1001000010", months=99)}, "sign": "good"}})
    assert asked == [["1001000010"]]
    (row,) = supporters.listing()
    assert row["orders"] == 1
    import time

    assert row["expires"] < time.time() + 3 * supporters.MONTH_SECONDS


def test_an_unsigned_webhook_only_brings_the_read_back_forward(store, monkeypatch):
    monkeypatch.setattr(afdian, "query_orders", lambda nos: pytest.fail("asked Afdian for an unsigned webhook"))
    supporters.handle_webhook({"data": {"order": _order("1001000011"), "sign": "forged"}})
    supporters.handle_webhook({"ec": 200, "em": "ok"})
    assert supporters.listing() == []
    assert supporters._due("reconcile", supporters.RECONCILE_SECONDS)


def test_the_webhook_route_always_answers_ec_200(store):
    import asyncio
    import json

    from routers import atlas_image_gen

    class _Request:
        def __init__(self, raw):
            self.raw = raw

        async def body(self):
            return self.raw

    for raw in (b"not json", b"{}", b'{"data": {"order": {}}}', b"x" * (atlas_image_gen.WEBHOOK_MAX_BYTES + 1)):
        r = asyncio.run(atlas_image_gen.supporter_afdian_webhook(_Request(raw)))
        assert r.status_code == 200 and json.loads(r.body)["ec"] == 200


# ---------- the gated render ----------


@pytest.fixture
def gen(store, monkeypatch, tmp_path):
    from routers import atlas_image_gen, atlas_lookup

    monkeypatch.setattr(atlas_lookup, "ART_DIR", str(tmp_path / "art"))
    jobs = []
    monkeypatch.setattr(
        atlas_lookup,
        "render_job",
        lambda spec, hand, pose: {"outfit": {"pieces": ["p"]}, "loadout": {"hand": None}, "pose": None},
    )

    def draw(job, take):
        jobs.append(job)
        take()
        return hashlib.sha256(repr(sorted(job.items())).encode()).hexdigest()[:32]

    monkeypatch.setattr(atlas_lookup, "draw_job", draw)
    return atlas_image_gen, jobs


def _body(gen_module, key, **kw):
    from fastapi import Response

    args = {"spec": "a" * 32, "hand": "none", "pose": "default", "view": "full", "yaw": 0, "face": False, **kw}
    return gen_module.image_gen_body(Response(), x_supporter_key=key, **args)


def test_the_render_needs_an_active_key(gen):
    module, jobs = gen
    with pytest.raises(HTTPException) as e:
        _body(module, None)
    assert e.value.status_code == 401 and not jobs


def test_the_render_passes_yaw_only_when_turned_and_draws_the_avatar_in_2d(gen, monkeypatch):
    module, jobs = gen
    from routers import atlas_lookup

    shots = []
    monkeypatch.setattr(
        atlas_lookup,
        "draw_headshot",
        lambda spec, take, face=False, helmet=None: shots.append((spec, face)) or "b" * 32,
    )
    key = supporters.grant(1)["key"]
    _body(module, key)
    _body(module, key, yaw=90)
    out = _body(module, key, yaw=90, view="avatar")
    _body(module, key, view="avatar", face=True)
    assert "yaw" not in jobs[0] and jobs[1]["yaw"] == 90
    assert len(jobs) == 2 and shots == [("a" * 32, False), ("a" * 32, True)] and out["url"].endswith("b" * 32)


def test_the_bare_face_leaves_off_everything_on_the_head():
    from routers import atlas_lookup

    worn = [
        {"_id": "h", "slotId": "Headwear", "parentId": "root"},
        {"_id": "v", "slotId": "mod_equipment", "parentId": "h"},
        {"_id": "n", "slotId": "mod_nvg", "parentId": "v"},
        {"_id": "g", "slotId": "Eyewear", "parentId": "root"},
        {"_id": "a", "slotId": "ArmorVest", "parentId": "root"},
        {"_id": "p", "slotId": "Front_plate", "parentId": "a"},
    ]
    assert [it["_id"] for it in atlas_lookup.bare_face(worn)] == ["a", "p"]


def test_the_render_refuses_odd_turns_and_views(gen):
    module, _ = gen
    key = supporters.grant(1)["key"]
    for kw in ({"yaw": 7}, {"yaw": 360}, {"yaw": -5}, {"view": "side"}):
        with pytest.raises(HTTPException) as e:
            _body(module, key, **kw)
        assert e.value.status_code == 422


def test_a_key_draws_one_picture_at_a_time(gen, monkeypatch):
    module, jobs = gen
    from routers import atlas_lookup

    key = supporters.grant(1)
    seen = []

    def draw(job, take):
        take()
        # another request from the same key while this one draws: busy, and costs nothing
        with pytest.raises(HTTPException) as e:
            _body(module, key["key"], yaw=10)
        seen.append(e.value.detail)
        return "c" * 32

    monkeypatch.setattr(atlas_lookup, "draw_job", draw)
    _body(module, key["key"], yaw=5)
    assert seen == [{"error": "busy", "retryAfter": 2}]
    # the slot is back once the picture is done, and after a refused allowance too
    monkeypatch.setattr(atlas_lookup, "draw_job", lambda job, take: take() or "d" * 32)
    _body(module, key["key"], yaw=15)
    monkeypatch.setattr(supporters, "RENDER_WINDOWS", ((60, 0),))
    with pytest.raises(HTTPException) as e:
        _body(module, key["key"], yaw=20)
    assert e.value.detail["error"] == "rate"
    supporters.start_drawing(key["id"])
    supporters.end_drawing(key["id"])


def test_a_new_picture_replaces_the_same_sessions_outdated_one(gen, monkeypatch):
    module, _ = gen
    import build_images
    from routers import atlas_lookup

    key = supporters.grant(1)
    told = []
    reachable = [True]

    def cancel(render, outfit):
        told.append((render, outfit))
        return reachable[0]

    monkeypatch.setattr(build_images, "cancel_character3d", cancel)
    page, renders, codes = "page-one-1", [], []

    def refused(**kw):
        with pytest.raises(HTTPException) as e:
            _body(module, key["key"], **kw)
        codes.append(e.value.detail["error"])

    def newest(job, take):
        renders.append(take())
        # the outdated one gives its slot back late: the newest keeps it
        supporters.end_drawing(key["id"], renders[0])
        refused(yaw=30)
        return "e" * 32

    def outdated(job, take):
        renders.append(take())
        # another page's, or a site's without a session, waits as ever and drops nothing
        refused(yaw=10, session="page-two-2")
        refused(yaw=10)
        assert told == []
        # nor does the slot change hands while the render service can't be told
        reachable[0] = False
        refused(yaw=10, session=page)
        reachable[0] = True
        told.clear()
        monkeypatch.setattr(atlas_lookup, "draw_job", newest)
        assert _body(module, key["key"], yaw=20, session=page)["url"].endswith("e" * 32)
        raise HTTPException(status_code=409, detail={"error": "replaced"})

    monkeypatch.setattr(atlas_lookup, "draw_job", outdated)
    refused(yaw=5, session=page)
    assert codes == ["busy"] * 4 + ["replaced"]
    assert told == [(renders[0], {"pieces": ["p"]})] and renders[0] != renders[1]
    assert supporters.session_drawing(key["id"], page) is None


def test_going_on_to_a_picture_already_drawn_drops_the_outdated_one(gen, monkeypatch):
    module, _ = gen
    import build_images
    from fastapi import Response
    from routers import atlas_lookup

    key = supporters.grant(1)
    told = []
    monkeypatch.setattr(build_images, "cancel_character3d", lambda *a: told.append(a) or True)
    monkeypatch.setattr(atlas_lookup, "draw_job", lambda job, take: "f" * 32)
    supporters.start_drawing(key["id"], "r1", "page-one-1")
    _body(module, key["key"])
    _body(module, key["key"], session="page-two-2")
    assert told == []
    _body(module, key["key"], session="page-one-1")
    module.image_gen_cancel(Response(), session="page-one-1", x_supporter_key=key["key"])
    assert told == [("r1", None)] * 2
    with pytest.raises(HTTPException) as e:
        _body(module, key["key"], session="no")
    assert e.value.status_code == 422


def test_a_cancelled_render_answers_replaced(monkeypatch, tmp_path):
    import io
    import json
    import urllib.error
    import urllib.request

    import build_images
    from routers import atlas_lookup

    sent = []

    def urlopen(req, timeout):
        sent.append((req.full_url, json.loads(req.data)))
        raise urllib.error.HTTPError(req.full_url, 409, "Conflict", {}, io.BytesIO(b"cancelled"))

    monkeypatch.setattr(urllib.request, "urlopen", urlopen)
    monkeypatch.setattr(build_images, "KITBASH_RENDER_URL", "http://render")
    monkeypatch.setattr(build_images, "character3d_key", lambda job: "k")
    monkeypatch.setattr(atlas_lookup, "ART_DIR", str(tmp_path))
    with pytest.raises(HTTPException) as e:
        atlas_lookup.draw_job({"pose": None}, lambda: "r1")
    assert (e.value.status_code, e.value.detail) == (409, {"error": "replaced"})
    assert sent == [("http://render/render", {"pose": None, "id": "r1"})]
    # a service that refuses the cancel (one from before it) leaves the slot where it is
    assert build_images.cancel_character3d("r1", None) is False


def test_a_drawing_slot_left_behind_frees_itself(store, monkeypatch):
    monkeypatch.setattr(supporters, "DRAWING_SECONDS", -1)
    supporters.start_drawing(7)
    supporters.start_drawing(7)  # expired at once, so taken again


def test_new_renders_count_against_the_key(gen, monkeypatch):
    module, _ = gen
    monkeypatch.setattr(supporters, "RENDER_WINDOWS", ((60, 1),))
    key = supporters.grant(1)["key"]
    _body(module, key, yaw=5)
    with pytest.raises(HTTPException) as e:
        _body(module, key, yaw=10)
    assert e.value.status_code == 429


def test_avatars_have_their_own_allowance(gen, monkeypatch):
    module, _ = gen
    from routers import atlas_lookup

    # a new avatar each time: the stand-in counts it as draw_headshot does
    monkeypatch.setattr(atlas_lookup, "draw_headshot", lambda spec, take, face=False, helmet=None: take() or "b" * 32)
    monkeypatch.setattr(supporters, "RENDER_WINDOWS", ((60, 1),))
    monkeypatch.setattr(supporters, "AVATAR_WINDOWS", ((60, 2),))
    key = supporters.grant(1)["key"]
    _body(module, key, yaw=5)
    _body(module, key, view="avatar")
    _body(module, key, view="avatar")
    with pytest.raises(HTTPException) as e:
        _body(module, key, view="avatar")
    assert e.value.status_code == 429


# ---------- the hands ----------

HANDS = "5cc2e4d014c02e000d0115f8"


@pytest.fixture
def hands(gen, monkeypatch, tmp_path):
    import build_images

    module, _ = gen
    baked = tmp_path / "baked.webp"
    baked.write_bytes(b"RIFF....WEBPhands")
    monkeypatch.setattr(
        build_images,
        "hands_picture",
        lambda hands_id, pose: str(baked) if hands_id == HANDS and pose in ("back", "palms") else None,
    )
    return module, baked


def _hands(module, key, **kw):
    from fastapi import Response

    return module.image_gen_hands(Response(), x_supporter_key=key, **{"hands": HANDS, "pose": "back", **kw})


def test_the_hands_need_an_active_key(hands):
    module, _ = hands
    with pytest.raises(HTTPException) as e:
        _hands(module, None)
    assert e.value.status_code == 401


def test_the_hands_are_copied_into_the_drawings(hands):
    from routers import atlas_lookup

    module, baked = hands
    key = supporters.grant(1)["key"]
    url = _hands(module, key)["url"]
    name = url.rsplit("/", 1)[1]
    assert url.startswith(atlas_lookup.ART_URL + "/") and len(name) == 32
    with open(os.path.join(atlas_lookup.ART_DIR, name + ".webp"), "rb") as f:
        assert f.read() == baked.read_bytes()
    # each pose is its own address, and the same one again is the same picture
    assert _hands(module, key)["url"] == url
    assert _hands(module, key, pose="palms")["url"] != url


def test_a_hands_picture_comes_from_the_bake_manifest(monkeypatch, tmp_path):
    import json

    import build_images

    (tmp_path / "data").mkdir()
    (tmp_path / "sprites" / "fp-hands").mkdir(parents=True)
    manifest = {"size": [8, 4], "poses": ["back", "palms"], "hands": {HANDS: {"name": "x"}, "f" * 24: {}}}
    (tmp_path / "data" / "hands.manifest.json").write_text(json.dumps(manifest))
    (tmp_path / "sprites" / "fp-hands" / f"{HANDS}_back.webp").write_bytes(b"w")
    monkeypatch.setattr(build_images, "KITBASH_DIR", str(tmp_path))
    monkeypatch.setattr(build_images, "_hands_manifest", [])
    assert build_images.hands_picture(HANDS, "back") == os.path.join(
        str(tmp_path), "sprites", "fp-hands", f"{HANDS}_back.webp"
    )
    # in the manifest but its file missing, a pose it never baked, a model it doesn't list
    assert build_images.hands_picture(HANDS, "palms") is None
    assert build_images.hands_picture(HANDS, "fist") is None
    assert build_images.hands_picture("f" * 24, "back") is None
    assert build_images.hands_picture("0" * 24, "back") is None


def test_the_hands_refuse_odd_poses_and_unbaked_models(hands):
    module, _ = hands
    key = supporters.grant(1)["key"]
    with pytest.raises(HTTPException) as e:
        _hands(module, key, pose="fist")
    assert e.value.status_code == 422
    for bad in ("0" * 24, "../../etc/passwd", HANDS.upper()):
        with pytest.raises(HTTPException) as e:
            _hands(module, key, hands=bad)
        assert e.value.status_code == 404


# ---------- the character builder ----------

HEAD, BODY, FEET = "a1" * 12, "b2" * 12, "c3" * 12
HELMET, VEST, GUN, KNIFE_TPL = "d4" * 12, "e5" * 12, "f6" * 12, "0a" * 12
HAMMER, STRAY = "1b" * 12, "2c" * 12  # a bot's own melee weapon tarkov.db lacks, and one nobody carries
EMPTY_HEAD, FACED_BODY = "1b" * 12, "2c" * 12
PISTOL = "3d" * 12


class _FakeItem:
    def __init__(self, tpl, weapon=False, knife=False, category=None):
        self.id = tpl
        self.is_weapon = weapon
        self.category_ids = "5447e1d04bdc2dff2f8b4567" if knife else ""
        self.name = self.short_name = self.name_zh = self.short_name_zh = tpl
        self.weapon_category = category


class _FakeDb:
    def __init__(self, rows):
        self.rows = rows

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False

    def query(self, _model):
        return self

    def filter(self, *_args):
        return self

    def all(self):
        return self.rows


@pytest.fixture
def builder(store, monkeypatch):
    from routers import atlas_image_gen, atlas_lookup

    library = {
        "heads": {HEAD, EMPTY_HEAD},
        "bodies": {BODY, FACED_BODY},
        "feet": {FEET},
        "items": {HELMET: "Headwear", VEST: "TacticalVest"},
        "fixed_heads": {FACED_BODY: EMPTY_HEAD},
        "empty_heads": {EMPTY_HEAD},
        "melee": {HAMMER: {"en": "Sledgehammer", "zh": "大锤"}},
        "pools": None,
        "presets": [{"id": "bot", "variants": [{"id": "default"}, {"id": "christmas"}]}],
    }
    monkeypatch.setattr(atlas_image_gen.build_images, "character3d_available", lambda: True)
    monkeypatch.setattr(atlas_image_gen.build_images, "character3d_library", lambda: library)
    rows = [
        _FakeItem(GUN, weapon=True),
        _FakeItem(PISTOL, weapon=True, category="Handgun"),
        _FakeItem(KNIFE_TPL, knife=True),
    ]
    monkeypatch.setattr(atlas_image_gen, "SessionLocal", lambda: _FakeDb(rows))
    kept = []

    def keep(parts, worn, weapons, items):
        kept.append((parts, worn, weapons))
        return {
            "spec": "s" * 32,
            "hand": None,
            "weapons": [{"slot": s, "tpl": w[0]["_tpl"]} for s, w in weapons.items()],
        }

    monkeypatch.setattr(atlas_lookup, "keep_character3d", keep)
    return atlas_image_gen, kept


def _character(module, key, **kw):
    from fastapi import Response

    args = {"head": HEAD, "body": BODY, "feet": FEET, "gear": [], "weapons": {}, **kw}
    return module.image_gen_character(Response(), x_supporter_key=key, **args)


def test_a_character_needs_an_active_key(builder):
    module, kept = builder
    with pytest.raises(HTTPException) as e:
        _character(module, None)
    assert e.value.status_code == 401 and not kept


def test_a_character_is_dressed_from_its_parts(builder):
    module, kept = builder
    key = supporters.grant(1)["key"]
    out = _character(
        module,
        key,
        gear=[{"slot": "Headwear", "tpl": HELMET, "children": [{"slot": "mod_equipment", "tpl": VEST, "on": False}]}],
        weapons={
            "FirstPrimaryWeapon": {"tree": {"slot": "FirstPrimaryWeapon", "tpl": GUN, "children": []}},
            "Scabbard": {"tree": {"slot": "Scabbard", "tpl": KNIFE_TPL}},
        },
    )
    parts, worn, weapons = kept[0]
    assert parts == {"head": HEAD, "body": BODY, "feet": FEET}
    assert [w["_tpl"] for w in worn] == [HELMET, VEST] and worn[1]["upd"] == {"Togglable": {"On": False}}
    assert set(weapons) == {"FirstPrimaryWeapon", "Scabbard"}
    assert {w["slot"]: w["en"] for w in out["weapons"]} == {"FirstPrimaryWeapon": GUN, "Scabbard": KNIFE_TPL}


def test_a_bots_own_melee_weapon_goes_in_the_scabbard_named(builder):
    module, kept = builder
    key = supporters.grant(1)["key"]
    out = _character(module, key, weapons={"Scabbard": {"tree": {"slot": "Scabbard", "tpl": HAMMER}}})
    assert out["weapons"] == [{"slot": "Scabbard", "tpl": HAMMER, "en": "Sledgehammer", "zh": "大锤"}]
    for kw in (
        {"weapons": {"Scabbard": {"tree": {"slot": "Scabbard", "tpl": STRAY}}}},
        {"weapons": {"Holster": {"tree": {"slot": "Holster", "tpl": HAMMER}}}},
        {"weapons": {"Holster": {"tree": {"slot": "Holster", "tpl": STRAY}}}},
    ):
        with pytest.raises(HTTPException) as e:
            _character(module, key, **kw)
        assert e.value.status_code == 422, kw


def test_a_build_code_weapon_goes_in_its_slot(builder, monkeypatch):
    module, kept = builder
    from routers import atlas_image_gen

    monkeypatch.setattr(
        atlas_image_gen,
        "build_spt_items",
        lambda gun, pairs: [{"_id": "r", "_tpl": gun, "slotId": "hideout", "parentId": "hideout"}],
    )
    key = supporters.grant(1)["key"]
    _character(module, key, weapons={"Holster": {"build": {"g": PISTOL, "p": []}}})
    root = kept[0][2]["Holster"][0]
    assert root["slotId"] == "Holster" and root["parentId"] == "0" * 24


def test_a_character_refuses_what_the_catalog_doesnt_offer(builder):
    module, kept = builder
    key = supporters.grant(1)["key"]
    bad = [
        {"head": BODY},
        {"body": FACED_BODY},
        {"head": EMPTY_HEAD},
        {"gear": [{"slot": "Headwear", "tpl": VEST}]},
        {"gear": [{"slot": "Headwear", "tpl": HELMET}, {"slot": "Headwear", "tpl": HELMET}]},
        {"gear": [{"slot": "Headwear", "tpl": "not-an-id"}]},
        {"weapons": {"FirstPrimaryWeapon": {"tree": {"slot": "FirstPrimaryWeapon", "tpl": KNIFE_TPL}}}},
        {"weapons": {"Scabbard": {"tree": {"slot": "Scabbard", "tpl": GUN}}}},
        {"weapons": {"Pockets": {"tree": {"slot": "Pockets", "tpl": GUN}}}},
        {"weapons": {"Holster": {"build": {"g": PISTOL, "p": [["x", "y"]]}}}},
        # a primary weapon in the holster, a pistol in a primary slot
        {"weapons": {"Holster": {"build": {"g": GUN, "p": []}}}},
        {"weapons": {"FirstPrimaryWeapon": {"build": {"g": PISTOL, "p": []}}}},
        {"weapons": {"Holster": {"tree": {"slot": "Holster", "tpl": GUN}}}},
    ]
    for kw in bad:
        with pytest.raises(HTTPException) as e:
            _character(module, key, **kw)
        assert e.value.status_code == 422, kw
    assert not kept


def test_a_characters_parts_are_capped(builder, monkeypatch):
    module, kept = builder
    from routers import atlas_image_gen

    monkeypatch.setattr(atlas_image_gen, "MAX_NODES", 3)
    key = supporters.grant(1)["key"]
    deep = {
        "slot": "Headwear",
        "tpl": HELMET,
        "children": [
            {
                "slot": "a",
                "tpl": VEST,
                "children": [{"slot": "b", "tpl": VEST, "children": [{"slot": "c", "tpl": VEST}]}],
            }
        ],
    }
    with pytest.raises(HTTPException) as e:
        _character(module, key, gear=[deep])
    assert e.value.status_code == 422 and not kept


def test_characters_count_against_the_key(builder, monkeypatch):
    module, _ = builder
    monkeypatch.setattr(supporters, "CHARACTER_WINDOWS", ((60, 1),))
    key = supporters.grant(1)["key"]
    _character(module, key)
    with pytest.raises(HTTPException) as e:
        _character(module, key)
    assert e.value.status_code == 429


def test_a_refused_character_costs_no_allowance(builder, monkeypatch):
    module, _ = builder
    monkeypatch.setattr(supporters, "CHARACTER_WINDOWS", ((60, 1),))
    key = supporters.grant(1)["key"]
    for _ in range(3):
        with pytest.raises(HTTPException) as e:
            _character(module, key, head="ff" * 12)
        assert e.value.status_code == 422
    _character(module, key)


def test_randomize_refuses_variants_the_catalog_doesnt_have(builder, monkeypatch):
    from fastapi import Response

    from routers import atlas_image_gen
    from services import character_roll

    lib = atlas_image_gen.build_images.character3d_library()
    lib["pools"] = POOLS
    monkeypatch.setattr(supporters, "CHARACTER_WINDOWS", ((60, 1),))
    key = supporters.grant(1)["key"]
    for preset, variant in (("bot", "madeup"), ("nobody", "default")):
        with pytest.raises(HTTPException) as e:
            atlas_image_gen.image_gen_random(
                Response(), preset=preset, variant=variant, variation=1, x_supporter_key=key
            )
        assert e.value.status_code == 404
    assert not any(k[1] == "bot" and k[2] == "madeup" for k in character_roll._variations)


def test_a_body_with_its_own_face_goes_with_the_empty_head(builder):
    module, kept = builder
    key = supporters.grant(1)["key"]
    _character(module, key, head=EMPTY_HEAD, body=FACED_BODY)
    assert kept[0][0] == {"head": EMPTY_HEAD, "body": FACED_BODY, "feet": FEET}


# ---------- randomize ----------

MASK, NVG, HAT = "3d" * 12, "4e" * 12, "5f" * 12
POOLS = {
    "bots": {
        "bot": {
            "appearance": {"head": {HEAD: 1}, "body": {BODY: 3, FACED_BODY: 0}, "feet": {FEET: 1}},
            "equipment": {
                "Headwear": {HELMET: 1},
                "FaceCover": {MASK: 1},
                "TacticalVest": {VEST: 1},
                "FirstPrimaryWeapon": {GUN: 1},
                "Scabbard": {},
            },
            "chances": {
                "equipment": {"Headwear": 100, "FaceCover": 100, "TacticalVest": 0, "FirstPrimaryWeapon": 100},
                "equipmentMods": {"mod_nvg": 100},
                "weaponMods": {"mod_magazine": 0},
            },
            "mods": {HELMET: {"mod_nvg": [NVG]}, GUN: {"mod_magazine": [VEST], "patron_in_weapon": [MASK]}},
            "seasons": {"christmas": {"Headwear": {HAT: 1}}},
        }
    },
    "items": {
        HELMET: {"slots": {"mod_nvg": {"required": False, "allowed": [NVG]}}, "blocks": ["FaceCover"]},
        HAT: {},
        GUN: {"slots": {"mod_magazine": {"required": True, "allowed": [VEST]}}},
    },
}


def test_a_roll_dresses_the_bot_by_its_odds():
    from services import character_roll

    for seed in range(20):
        build = character_roll.roll(POOLS, "bot", rng=__import__("random").Random(seed))
        assert (build["head"], build["body"], build["feet"]) == (HEAD, BODY, FEET)
        # the helmet blocks the face cover, the rig is never filled, NVGs go down
        assert [g["slot"] for g in build["gear"]] == ["Headwear"]
        assert build["gear"][0]["children"] == [{"slot": "mod_nvg", "tpl": NVG, "children": [], "on": True}]
        # a required part goes on whatever its chance; ammo never does
        assert build["weapons"]["FirstPrimaryWeapon"]["children"] == [
            {"slot": "mod_magazine", "tpl": VEST, "children": []}
        ]
        assert set(build["weapons"]) == {"FirstPrimaryWeapon"}


def test_a_seasonal_roll_always_wears_its_seasonal_piece():
    from services import character_roll

    for seed in range(10):
        build = character_roll.roll(POOLS, "bot", "christmas", __import__("random").Random(seed))
        hats = [g for g in build["gear"] if g["slot"] == "Headwear"]
        assert [h["tpl"] for h in hats] == [HAT]
        # the hat blocks nothing, so the face cover stays
        assert any(g["slot"] == "FaceCover" for g in build["gear"])
    assert character_roll.roll(POOLS, "nobody") is None


def test_randomize_makes_the_rolled_character(builder, monkeypatch):
    module, kept = builder
    from routers import atlas_image_gen

    lib = atlas_image_gen.build_images.character3d_library()
    lib["pools"] = POOLS
    lib["items"].update({HAT: "Headwear", MASK: "FaceCover", NVG: "Headwear"})
    key = supporters.grant(1)["key"]
    from fastapi import Response

    out = atlas_image_gen.image_gen_random(
        Response(), preset="bot", variant="christmas", variation=None, x_supporter_key=key
    )
    assert out["build"]["gear"][0]["tpl"] == HAT and kept[0][0]["body"] == BODY
    with pytest.raises(HTTPException) as e:
        atlas_image_gen.image_gen_random(
            Response(), preset="nobody", variant="default", variation=None, x_supporter_key=key
        )
    assert e.value.status_code == 404


def test_variations_are_fixed_and_different():
    import copy

    from services import character_roll

    # the test bot has one way to dress, so one variation; a second head makes two
    assert character_roll.variations(POOLS, "bot") == [0]
    assert character_roll.variations(POOLS, "nobody") == []
    pools = copy.deepcopy(POOLS)
    pools["bots"]["bot"]["appearance"]["head"] = {HEAD: 1, FACED_BODY: 1}
    seeds = character_roll.variations(pools, "bot")
    assert len(seeds) == 2
    heads = [character_roll.roll(pools, "bot", None, character_roll.seeded("bot", None, s))["head"] for s in seeds]
    assert sorted(heads) == sorted([HEAD, FACED_BODY])
    # and the same seed rolls the same character again
    again = character_roll.roll(pools, "bot", None, character_roll.seeded("bot", None, seeds[1]))
    assert again["head"] == heads[1]


def test_randomize_makes_a_numbered_variation(builder):
    from fastapi import Response

    from routers import atlas_image_gen

    lib = atlas_image_gen.build_images.character3d_library()
    lib["pools"] = POOLS
    lib["items"].update({HAT: "Headwear", MASK: "FaceCover", NVG: "Headwear"})
    key = supporters.grant(1)["key"]
    one = atlas_image_gen.image_gen_random(
        Response(), preset="bot", variant="default", variation=1, x_supporter_key=key
    )
    assert one["build"]["head"] == HEAD
    for bad in (0, 2):
        with pytest.raises(HTTPException) as e:
            atlas_image_gen.image_gen_random(
                Response(), preset="bot", variant="default", variation=bad, x_supporter_key=key
            )
        assert e.value.status_code == 404


def test_the_catalog_is_asked_again_and_answered_304_while_unchanged(monkeypatch):
    from fastapi import Request, Response

    from routers import atlas_image_gen

    monkeypatch.setattr(atlas_image_gen.build_images, "character3d_available", lambda: True)
    body = {"presets": [], "traders": [{"id": "captain"}]}
    monkeypatch.setattr(atlas_image_gen, "_build_catalog", lambda: body)
    monkeypatch.setattr(atlas_image_gen, "_catalog", {})

    def ask(tag=None):
        headers = [(b"if-none-match", tag.encode())] if tag else []
        response = Response()
        out = atlas_image_gen.image_gen_catalog(Request({"type": "http", "headers": headers}), response)
        return out, response

    out, response = ask()
    assert out == body and response.headers["cache-control"] == "public, no-cache"
    tag = response.headers["etag"]
    out, _ = ask(tag)
    assert out.status_code == 304 and out.headers["etag"] == tag
    out, _ = ask('"something-else"')
    assert out == body


# ---------- the traders ----------


@pytest.fixture
def traders(builder, monkeypatch, tmp_path):
    from routers import atlas_lookup

    module, _ = builder
    library = module.build_images.character3d_library()
    library["traders"] = {
        "prapor": {"id": "prapor", "trader": "t" * 24, "en": "Prapor", "zh": "Prapor", "piece": "trader_prapor"},
        "captain": {"id": "captain", "group": "cutscene", "en": "Captain", "zh": "舰长", "piece": "cutscene_captain"},
    }
    monkeypatch.setattr(atlas_lookup, "SPEC_DIR", str(tmp_path / "specs"))
    monkeypatch.setattr(atlas_lookup.build_images, "character3d_key", lambda spec: repr(sorted(spec.items())))
    monkeypatch.setattr(
        atlas_lookup.build_images,
        "character3d_poses",
        lambda hand, category=None, tpl=None: [{"id": None, "en": "Default"}],
    )
    return module


def _trader(module, key, trader="prapor"):
    from fastapi import Response

    return module.image_gen_trader(Response(), trader=trader, x_supporter_key=key)


def test_a_trader_needs_an_active_key_and_one_the_catalog_has(traders):
    with pytest.raises(HTTPException) as e:
        _trader(traders, None)
    assert e.value.status_code == 401
    key = supporters.grant(1)["key"]
    with pytest.raises(HTTPException) as e:
        _trader(traders, key, "peacekeeper")
    assert e.value.status_code == 422


def test_a_trader_is_kept_as_their_one_piece_holding_nothing(traders):
    from routers import atlas_lookup

    key = supporters.grant(1)["key"]
    out = _trader(traders, key)
    assert (
        out["hand"] is None and out["weapons"] == [] and out["poses"] == {"none": [{"id": "default", "en": "Default"}]}
    )
    assert atlas_lookup.is_trader(out["spec"])
    # the render service's request leaves the marker out
    job = atlas_lookup.render_job(out["spec"], "none", "default")
    assert job["outfit"]["pieces"] == ["trader_prapor"] and "trader" not in job and job["loadout"]["hand"] is None
    # the same trader again is the same spec
    assert _trader(traders, key)["spec"] == out["spec"]


def test_a_cutscene_character_is_made_like_a_trader(traders):
    from routers import atlas_lookup

    key = supporters.grant(1)["key"]
    out = _trader(traders, key, "captain")
    assert atlas_lookup.is_trader(out["spec"])
    job = atlas_lookup.render_job(out["spec"], "none", "default")
    assert job["outfit"]["pieces"] == ["cutscene_captain"] and job["loadout"]["weapons"] == {}


def test_a_traders_avatar_is_drawn_in_3d(gen, monkeypatch):
    module, jobs = gen
    from routers import atlas_lookup

    monkeypatch.setattr(atlas_lookup, "is_trader", lambda spec: True)
    monkeypatch.setattr(atlas_lookup, "draw_headshot", lambda *a, **k: pytest.fail("traders have no 2D headshot"))
    key = supporters.grant(1)["key"]
    _body(module, key, view="avatar", yaw=90)
    assert jobs[-1].get("view") == "avatar" and "yaw" not in jobs[-1]


def test_the_api_guide_is_served_in_both_languages():
    from fastapi import Response

    from routers import atlas_image_gen

    docs = atlas_image_gen.image_gen_docs(Response())
    assert docs["rev"] and set(docs["html"]) == {"en", "zh"}
    for html in docs["html"].values():
        # what the guide promises sites has to stay true of the server
        assert "/atlas/api/image-gen/body" in html and "X-Supporter-Key" in html
        assert '"busy"' in html and "—" not in html


def test_an_items_own_part_chance_beats_the_bots():
    import random

    from services import character_roll

    slots = {"mod_stock": {"required": False, "allowed": ["stock"]}}
    pools = {"items": {"rifle": {"slots": slots}, "shotgun": {"slots": slots}}}
    pool = {"mods": {"rifle": {"mod_stock": ["stock"]}, "shotgun": {"mod_stock": ["stock"]}}}
    chances = {"mod_stock": 100, "shotgun/mod_stock": 0}

    def parts(gun):
        return [p["tpl"] for p in character_roll._parts(random.Random(1), gun, pool, pools["items"], chances)]

    assert parts("rifle") == ["stock"]
    assert parts("shotgun") == []
