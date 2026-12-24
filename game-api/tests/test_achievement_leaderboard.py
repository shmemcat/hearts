import pytest

from hearts_server.achievement_counts import achievement_count
from hearts_server.extensions import db
from hearts_server.models import DifficultyStats, GameResult, UserStats
from tests.conftest import add_profile


@pytest.mark.parametrize("wins, expected", [(0, 0), (1, 1), (2, 2), (3, 4)])
def test_challenger_tiers_include_lower_tiers(app, wins, expected):
    add_profile(app, 1, "Player")
    stats = UserStats(user_id=1, hard_wins=int(wins == 1), harder_wins=int(wins == 2), hardest_wins=int(wins == 3))
    db.session.add(stats)
    db.session.commit()
    # Hardest also earns Hi Mom.
    assert achievement_count(stats) == expected


def test_all_tiers_and_secrets_count_once(app):
    add_profile(app, 1, "Player")
    stats = UserStats(user_id=1, games_played=200, games_won=150, moon_shots=25,
                      best_score=0, hardest_wins=1, max_win_streak=5, geezer=True)
    db.session.add(stats)
    db.session.commit()
    assert achievement_count(stats) == 18 + 3  # Six gold badges, Hi Mom, streak, music.


def test_public_top_ten_filters_missing_profiles_and_uses_stable_ties(app):
    for uid in range(1, 15):
        add_profile(app, uid, f"Player{uid:02}")
        db.session.add(UserStats(user_id=uid, geezer=True))
    add_profile(app, 15, "Missing")
    app.extensions["accounts"].profiles.pop(15)
    db.session.add(UserStats(user_id=15, geezer=True, hardest_wins=1))
    add_profile(app, 16, "UnverifiedTop", verified=False)
    db.session.add(
        UserStats(user_id=16, geezer=True, hardest_wins=1, games_played=200, games_won=150)
    )
    db.session.commit()
    stats = UserStats.query.filter_by(user_id=14).one()
    stats.hardest_wins = 1
    db.session.commit()
    response = app.test_client().get("/leaderboard?category=achievements")
    assert response.status_code == 200
    assert response.json["monthly"] == []
    rows = response.json["all_time"]
    assert len(rows) == 10
    assert rows[0] == dict(rank=1, username="Player14", profile_icon="user", achievement_count=5)
    assert [row["username"] for row in rows[1:]] == [f"Player{uid:02}" for uid in range(1, 10)]
    assert all(row["username"] != "UnverifiedTop" for row in rows)
    assert [row["rank"] for row in rows] == list(range(1, 11))
    app.extensions["accounts"].unavailable = True
    assert app.test_client().get("/leaderboard?category=achievements").status_code == 503


@pytest.mark.parametrize("category", ["easy", "hard", "multiplayer"])
def test_win_leaderboards_exclude_unverified_and_tiebreak_deterministically(app, category):
    # Insert in reverse/mixed order with >10 tied winners plus an unverified leader.
    add_profile(app, 99, "UnverifiedChamp", verified=False)
    if category == "hard":
        db.session.add(UserStats(user_id=99, hard_wins=50))
    else:
        db.session.add(DifficultyStats(user_id=99, category=category, games_won=50))
    for _ in range(10):
        db.session.add(GameResult(user_id=99, difficulty=category, won=True))

    # 12 verified players tied at 2 wins (both monthly and all-time) with mixed-case
    # and duplicate-case names to test (-games_won, username.lower(), user_id) ordering.
    tied_users = [
        (30, "zoe"),
        (25, "Charlie"),
        (12, "alpha"),
        (10, "Alpha"),
        (11, "bravo"),
        (13, "delta"),
        (14, "echo"),
        (15, "foxtrot"),
        (16, "golf"),
        (17, "hotel"),
        (18, "india"),
        (19, "juliet"),
    ]
    for uid, name in tied_users:
        add_profile(app, uid, name)
        if category == "hard":
            db.session.add(UserStats(user_id=uid, hard_wins=2))
        else:
            db.session.add(DifficultyStats(user_id=uid, category=category, games_won=2))
        db.session.add(GameResult(user_id=uid, difficulty=category, won=True))
        db.session.add(GameResult(user_id=uid, difficulty=category, won=True))

    # One verified leader with 5 wins.
    add_profile(app, 5, "VerifiedLeader")
    if category == "hard":
        db.session.add(UserStats(user_id=5, hard_wins=5))
    else:
        db.session.add(DifficultyStats(user_id=5, category=category, games_won=5))
    for _ in range(5):
        db.session.add(GameResult(user_id=5, difficulty=category, won=True))
    db.session.commit()

    resp = app.test_client().get(f"/leaderboard?category={category}")
    assert resp.status_code == 200
    expected_names = [
        "VerifiedLeader",
        "Alpha",
        "alpha",
        "bravo",
        "Charlie",
        "delta",
        "echo",
        "foxtrot",
        "golf",
        "hotel",
    ]
    for period in ("monthly", "all_time"):
        board = resp.json[period]
        assert len(board) == 10
        assert [entry["username"] for entry in board] == expected_names
        assert [entry["rank"] for entry in board] == list(range(1, 11))
        assert all(entry["username"] != "UnverifiedChamp" for entry in board)
        assert board[0]["games_won"] == 5
        assert all(entry["games_won"] == 2 for entry in board[1:])
