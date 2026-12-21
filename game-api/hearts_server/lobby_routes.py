"""
REST endpoints for lobby management: create, query, and multiplayer concede.
"""

from flask import Blueprint, request, jsonify, current_app

from hearts_server.account_http import json_object_body
from hearts_server.extensions import limiter
from hearts_server.lobby import create_lobby, get_lobby
from hearts_server.models import ActiveGame
from hearts_server.game_limits import check_creation, open_games, principal
from hearts_server.jwt_utils import get_current_user
from hearts_server.multiplayer_socket import (
    SeatAuthError,
    concede_multiplayer_by_token,
)

lobby_bp = Blueprint("lobbies", __name__, url_prefix="/lobbies")


@lobby_bp.route("/create", methods=["POST"])
@limiter.limit("30 per minute")
def create():
    """Create a new multiplayer lobby.

    Body: { "host_name": "Alice", "num_ai": 0 }
    Returns: { "code": "ABC123", "url": "https://…/game/lobby/ABC123", "player_token": "…" }
    """
    data = json_object_body()
    if data is None:
        return jsonify({"error": "JSON object body required"}), 400
    raw_host_name = data.get("host_name")
    if raw_host_name is not None and not isinstance(raw_host_name, str):
        return jsonify({"error": "Invalid host_name"}), 400
    host_name = (raw_host_name or "Host").strip() or "Host"
    raw_num_ai = data.get("num_ai", 0)
    if raw_num_ai is None:
        raw_num_ai = 0
    if isinstance(raw_num_ai, bool) or not isinstance(raw_num_ai, int):
        return jsonify({"error": "Invalid num_ai"}), 400
    num_ai = min(max(raw_num_ai, 0), 3)
    raw_host_icon = data.get("host_icon")
    if raw_host_icon is not None and not isinstance(raw_host_icon, str):
        return jsonify({"error": "Invalid host_icon"}), 400
    host_icon = (raw_host_icon or "user").strip() or "user"
    from hearts_server.jwt_utils import get_current_user
    user = get_current_user()
    key = principal(user.id if user else None)
    check_creation(key, open_games(key))

    try:
        lobby = create_lobby(host_name, num_ai, host_icon=host_icon)
    except RuntimeError as e:
        return jsonify({"error": str(e)}), 500
    from hearts_server.jwt_utils import get_current_user

    user = get_current_user()
    lobby.seats[0].user_id = user.id if user else None
    lobby.seats[0].guest_key = key if not user else None
    from hearts_server.lobby_socket import schedule_lobby_disconnect

    schedule_lobby_disconnect(
        lobby,
        lobby.host_token,
        current_app.extensions["socketio"],
        current_app._get_current_object(),
    )

    cards_url = current_app.config.get("CARDS_PUBLIC_URL")
    frontend_url = (
        f"{cards_url.rstrip('/')}/hearts"
        if cards_url
        else current_app.config.get("FRONTEND_URL", "http://localhost:3000").rstrip("/")
    )
    url = f"{frontend_url}/game/lobby/{lobby.code}"

    return (
        jsonify(
            {
                "code": lobby.code,
                "url": url,
                "player_token": lobby.host_token,
            }
        ),
        201,
    )


@lobby_bp.route("/<code>", methods=["GET"])
@limiter.limit("120 per minute")
def get_lobby_state(code: str):
    """Return current lobby state (seats, status, code, game_id)."""
    lobby = get_lobby(code.upper())
    if lobby is None:
        return jsonify({"error": "Lobby not found"}), 404
    return jsonify(lobby.to_dict())


@lobby_bp.route("/game/<game_id>/active", methods=["GET"])
@limiter.limit("120 per minute")
def check_game_active(game_id: str):
    """Return whether a multiplayer game is still active.

    Unfinished games remain active regardless of their last move's age.
    """
    row = ActiveGame.query.filter_by(game_id=game_id, is_multiplayer=True).first()
    import json
    saved = json.loads(row.state_json) if row else {}
    return jsonify({"active": bool(row and not saved.get("_closed") and not saved.get("state", {}).get("game_over"))})


@lobby_bp.route("/game/<game_id>/concede", methods=["POST"])
@limiter.limit("30 per minute")
def concede_multiplayer(game_id: str):
    """Concede from a multiplayer game via REST (used by the out-of-game modal).

    Body: { "player_token": "..." }
    """
    data = json_object_body()
    if data is None:
        return jsonify({"error": "JSON object body required"}), 400
    raw_token = data.get("player_token")
    if not isinstance(raw_token, str) or not raw_token.strip():
        return jsonify({"error": "player_token is required"}), 400
    player_token = raw_token.strip()

    app = current_app._get_current_object()
    socketio = app.extensions["socketio"]
    user = get_current_user()
    try:
        result = concede_multiplayer_by_token(
            game_id,
            player_token,
            socketio,
            app,
            user_id=user.id if user else None,
        )
    except SeatAuthError as err:
        return jsonify({"error": str(err)}), err.status_code
    if result is None:
        return jsonify({"error": "Game not found or seat not valid"}), 404

    return jsonify({"status": result})
