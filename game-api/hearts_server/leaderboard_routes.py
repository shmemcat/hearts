from datetime import datetime
from flask import Blueprint, request, jsonify
from sqlalchemy import func
from hearts_server.extensions import db, limiter
from hearts_server.models import DifficultyStats, GameResult, UserStats
from hearts_server.account_access import accounts
from hearts_server.game_accounts import deleted_user_ids
from hearts_server.time_utils import utcnow

leaderboard_bp = Blueprint("leaderboard", __name__, url_prefix="/leaderboard")
_VALID_CATEGORIES = {"easy", "medium", "hard", "harder", "hardest", "multiplayer"}
_HARD_WIN_COL = {
    "hard": UserStats.hard_wins,
    "harder": UserStats.harder_wins,
    "hardest": UserStats.hardest_wins,
}
_CATEGORY_FOR_DS = {"easy": "easy", "medium": "medium", "multiplayer": "multiplayer"}


def _first_of_month() -> datetime:
    now = utcnow()
    return now.replace(day=1, hour=0, minute=0, second=0, microsecond=0)


def _all_time_query(category: str) -> list[dict]:
    if category in _CATEGORY_FOR_DS:
        rows = (
            db.session.query(DifficultyStats.user_id, DifficultyStats.games_won)
            .filter(
                DifficultyStats.category == _CATEGORY_FOR_DS[category],
                DifficultyStats.games_won > 0,
            )
            .order_by(DifficultyStats.games_won.desc())
            .all()
        )
    elif category in _HARD_WIN_COL:
        column = _HARD_WIN_COL[category]
        rows = (
            db.session.query(UserStats.user_id, column)
            .filter(column > 0)
            .order_by(column.desc())
            .all()
        )
    else:
        rows = []
    return _with_profiles(rows)


def _monthly_query(category: str) -> list[dict]:
    rows = (
        db.session.query(GameResult.user_id, func.count(GameResult.id))
        .filter(
            GameResult.difficulty == category,
            GameResult.won.is_(True),
            GameResult.completed_at >= _first_of_month(),
        )
        .group_by(GameResult.user_id)
        .order_by(func.count(GameResult.id).desc())
        .all()
    )
    return _with_profiles(rows)


def _with_profiles(rows):
    profiles = accounts().public_profiles([row[0] for row in rows])
    visible = [
        (profiles[uid], count)
        for uid, count in rows
        if uid in profiles and profiles[uid].email_verified
    ]
    visible.sort(key=lambda item: (-item[1], item[0].username.lower(), item[0].id))
    return [
        dict(
            rank=index + 1,
            username=user.username,
            profile_icon=user.profile_icon,
            games_won=count,
        )
        for index, (user, count) in enumerate(visible[:10])
    ]


@leaderboard_bp.route("", methods=["GET"])
@limiter.limit("120 per minute")
def get_leaderboard():
    category = request.args.get("category", "easy")
    if category == "achievements":
        return jsonify(monthly=[], all_time=_achievement_rankings()), 200
    if category not in _VALID_CATEGORIES:
        return (jsonify({"error": f"Invalid category: {category}"}), 400)
    return (
        jsonify(
            {"monthly": _monthly_query(category), "all_time": _all_time_query(category)}
        ),
        200,
    )


def _achievement_rankings():
    from .achievement_counts import achievement_count

    rows = [(stats.user_id, achievement_count(stats)) for stats in UserStats.query.all()]
    rows = [(uid, count) for uid, count in rows if count > 0]
    deleted = deleted_user_ids([uid for uid, _ in rows])
    rows = [(uid, count) for uid, count in rows if uid not in deleted]
    profiles = accounts().public_profiles([uid for uid, _ in rows])
    visible = [
        (profiles[uid], count)
        for uid, count in rows
        if uid in profiles and profiles[uid].email_verified
    ]
    visible.sort(key=lambda item: (-item[1], item[0].username.lower(), item[0].id))
    return [dict(rank=i + 1, username=user.username, profile_icon=user.profile_icon, achievement_count=count)
            for i, (user, count) in enumerate(visible[:10])]


@leaderboard_bp.route("/reset-month", methods=["POST"])
@limiter.limit("10 per minute")
def reset_month():
    """Award monthly_star to users in any monthly top-10, then optionally
    archive old GameResult rows. Call via cron at month rollover."""
    admin_key = request.headers.get("X-Admin-Key", "")
    import os
    import secrets

    expected = os.environ.get("ADMIN_KEY", "")
    if (
        not expected
        or not admin_key
        or (
            not secrets.compare_digest(
                admin_key.encode("utf-8"), expected.encode("utf-8")
            )
        )
    ):
        return (jsonify({"error": "unauthorized"}), 403)
    month_start = _first_of_month()
    awarded_users: set[int] = set()
    for cat in _VALID_CATEGORIES:
        rows = (
            db.session.query(GameResult.user_id)
            .filter(
                GameResult.difficulty == cat,
                GameResult.won.is_(True),
                GameResult.completed_at >= month_start,
            )
            .group_by(GameResult.user_id)
            .order_by(func.count(GameResult.id).desc())
            .limit(10)
            .all()
        )
        for (uid,) in rows:
            awarded_users.add(uid)
    deleted = deleted_user_ids(awarded_users)
    eligible = [uid for uid in awarded_users if uid not in deleted]
    newly_awarded = 0
    if eligible:
        for stats in UserStats.query.filter(UserStats.user_id.in_(eligible)).all():
            if not stats.monthly_star:
                stats.monthly_star = True
                newly_awarded += 1
    db.session.commit()
    return (
        jsonify({"awarded": newly_awarded, "total_checked": len(awarded_users)}),
        200,
    )
