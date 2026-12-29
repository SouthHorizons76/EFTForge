"""Validate the bounded Explore request before occupying a solver slot."""

from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field

from optimizer.solver import OptimizeParams

PartId = Annotated[str, Field(min_length=1, max_length=100)]


class SolvedStep(BaseModel):
    """One finished solve of an earlier run of the same request (see explore.py's remember())."""

    model_config = ConfigDict(extra="forbid", allow_inf_nan=False)

    key: str = Field(min_length=32, max_length=32)
    status: Literal["optimal", "infeasible"]
    items: list[PartId] = Field(max_length=100)
    slot_pairs: list[tuple[PartId, PartId]] = Field(max_length=100)
    metrics: dict[Literal["local_price_before_display_ergo", "local_price_before_display_recoil_v"], float] = {}


class ExploreRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False)

    weapon_id: str = Field(min_length=1, max_length=100)
    tradeoff: Literal["price", "recoil", "ergo"] = "price"
    steps: int = Field(default=20, ge=10, le=81)
    max_price: float | None = Field(default=None, ge=0)
    min_ergonomics: float | None = Field(default=None, ge=0)
    max_ergonomics: float | None = Field(default=None, ge=0)
    max_recoil_v: float | None = Field(default=None, ge=0)
    max_weight: float | None = Field(default=None, ge=0)
    min_mag_capacity: int | None = Field(default=None, ge=0)
    min_sighting_range: int | None = Field(default=None, ge=0)
    max_moa: float | None = Field(default=None, ge=0)
    prevent_overswing: bool = False
    require_suppressor: bool = False
    ban_iron_sights: bool = False
    # See explore.py's solve() - only changes how the "max ergo" boundary point
    # used by the price/recoil tradeoffs is picked, not every sampled build.
    use_true_ergo: bool = False
    include_items: list[str] | None = Field(default=None, max_length=300)
    exclude_items: list[str] | None = Field(default=None, max_length=300)
    flea_available: bool = True
    allow_unpriced: bool = False
    trader_levels: dict[str, int] | None = None
    game_mode: Literal["pvp", "pve", "pvpSeason"] = "pvp"
    player_level: int | None = Field(default=None, ge=0, le=79)
    strength_level: int = Field(default=10, ge=0, le=51)
    equip_ergo_modifier: float = Field(default=0, ge=-1, le=1)
    assume_full_mag: bool = True
    selected_ammo_id: str | None = None
    selected_ubgl_ammo_id: str | None = None
    # A curve takes at most about 200 solves: the samples, the boundary probes and the price pass.
    resume: list[SolvedStep] | None = Field(default=None, max_length=300)

    def optimize_params(self):
        return OptimizeParams(**self.model_dump(exclude={"weapon_id", "tradeoff", "steps", "resume"}))

    def resume_steps(self):
        return [step.model_dump() for step in self.resume or ()]
