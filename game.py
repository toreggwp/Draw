"""Правила и состояние комнат. Все действия выполняются под одной блокировкой."""

from dataclasses import dataclass, field
import random
import secrets
import threading
import time
import unicodedata

from words import word_packs

MAX_PLAYERS = 5
MAX_SEGMENTS = 14000
AVATARS = ("fox", "frog", "cat", "panda", "octopus", "rabbit", "koala", "tiger", "owl", "alien")
COLORS = {"#25223f", "#7c4ddb", "#ef526b", "#f2a826", "#3098e8", "#18a67c", "#945841"}
CHOOSE_TIME = 25
DRAW_TIME = 90
RESULT_TIME = 6


class GameError(Exception):
    def __init__(self, message, status=409):
        super().__init__(message)
        self.status = status


def normalize(text):
    text = unicodedata.normalize("NFKC", text).casefold().replace("ё", "е")
    return "".join(character for character in text if character.isalnum())


@dataclass
class Player:
    id: int
    name: str
    avatar: str
    token: str
    score: int = 0
    active: bool = True

    def view(self):
        return {key: getattr(self, key) for key in ("id", "name", "avatar", "score", "active")}


@dataclass
class Room:
    code: str
    players: list = field(default_factory=list)
    host: int = 1
    level: str = "easy"
    rounds: int = 2
    phase: str = "lobby"
    turn: int = -1
    order: list = field(default_factory=list)
    choices: list = field(default_factory=list)
    used: set = field(default_factory=set)
    word: tuple = ()
    result: dict = field(default_factory=dict)
    deadline: float = 0
    revision: int = 0
    board: int = 0
    lines: list = field(default_factory=list)
    draw_sequence: int = 0
    touched: float = field(default_factory=time.time)

    @property
    def drawer(self):
        return self.order[self.turn % len(self.order)] if self.order and self.turn >= 0 else None

    def change(self):
        self.revision += 1
        self.touched = time.time()

    def player(self, player_id):
        return next(player for player in self.players if player.id == player_id)

    def advance(self, now):
        self.turn += 1
        if sum(player.active for player in self.players) >= 2:
            while self.turn < self.rounds * len(self.order) and not self.player(self.drawer).active:
                self.turn += 1
        if self.turn >= self.rounds * len(self.order) or sum(player.active for player in self.players) < 2:
            self.phase = "finished"
            self.deadline = 0
            self.change()
            return

        pool = [word for word in word_packs(self.level) if word[0] not in self.used]
        self.choices = random.sample(pool, 3)
        self.used.update(word[0] for word in self.choices)
        self.phase = "choosing"
        self.deadline = now + CHOOSE_TIME
        self.word = ()
        self.result = {}
        self.lines.clear()
        self.board += 1
        self.draw_sequence = 0
        self.change()

    def choose(self, index, now):
        self.word = self.choices[index]
        self.phase = "drawing"
        self.deadline = now + DRAW_TIME
        self.change()

    def finish_turn(self, reason, now, winner=None):
        if winner is not None:
            winner.score += 1
        self.result = {
            "reason": reason, "winner": winner.id if winner else None,
            "word": self.word[0] if self.word else None,
        }
        self.phase = "result"
        self.deadline = now + RESULT_TIME
        self.change()

    def tick(self, now):
        if not self.deadline or now < self.deadline:
            return
        if self.phase == "choosing":
            self.choose(random.randrange(3), now)
        elif self.phase == "drawing":
            self.finish_turn("timeout", now)
        elif self.phase == "result":
            self.advance(now)

    def snapshot(self, player, revision=-1, board=-1, after=0):
        response = {"now": round(time.time() * 1000), "revision": self.revision}
        if revision != self.revision:
            active_turn = min(self.turn, self.rounds * len(self.order) - 1)
            response["state"] = {
                "phase": self.phase, "code": self.code, "you": player.id, "host": self.host,
                "players": [member.view() for member in self.players], "level": self.level,
                "rounds": self.rounds, "drawer": self.drawer if self.phase != "finished" else None,
                "turn": self.turn, "turnInRound": active_turn % len(self.order) + 1 if self.order else 0,
                "round": active_turn // len(self.order) + 1 if self.order else 0,
                "turnsPerRound": len(self.order), "deadline": round(self.deadline * 1000),
                "choices": [word[0] for word in self.choices]
                if self.phase == "choosing" and player.id == self.drawer else [],
                "word": self.word[0]
                if self.phase == "drawing" and player.id == self.drawer else None,
                "result": self.result,
            }
        if board != self.board or after != len(self.lines):
            start = after if board == self.board and type(after) is int and 0 <= after <= len(self.lines) else 0
            response["drawing"] = {
                "board": self.board, "from": start, "lines": self.lines[start:],
                "sequence": self.draw_sequence,
            }
        return response


class Game:
    def __init__(self):
        self.rooms = {}
        self.lock = threading.RLock()

    def handle(self, data):
        action = data.get("action")
        with self.lock:
            if action in ("create", "join"):
                return self.admit(data, action)
            room = self.rooms.get(data.get("room", "") if isinstance(data.get("room"), str) else "")
            if room is None:
                raise GameError("Комната не найдена. Проверьте ссылку или код.", 404)
            token = data.get("token")
            player = next((member for member in room.players if member.active and member.token == token), None)
            if player is None:
                raise GameError("Сеанс завершён. Войдите в комнату снова.", 401)

            now = time.time()
            room.touched = now
            room.tick(now)
            if action == "state":
                return room.snapshot(player, data.get("revision"), data.get("board"), data.get("after", 0))
            return self.act(room, player, data, now)

    def admit(self, data, action):
        name = data.get("name", "")
        avatar = data.get("avatar", AVATARS[0])
        if not isinstance(name, str) or len(name) > 24 or avatar not in AVATARS:
            raise GameError("Выберите аватар и введите ник до 24 символов.", 400)
        if action == "create":
            now = time.time()
            self.rooms = {code: room for code, room in self.rooms.items() if now - room.touched < 7200}
            alphabet = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ"
            code = "".join(secrets.choice(alphabet) for _ in range(8))
            while code in self.rooms:
                code = "".join(secrets.choice(alphabet) for _ in range(8))
            room = Room(code)
            self.rooms[code] = room
        else:
            code = data.get("room", "")
            room = self.rooms.get(code) if isinstance(code, str) else None
            if room is None:
                raise GameError("Комната не найдена. Проверьте код.", 404)
            if room.phase != "lobby":
                raise GameError("Партия уже началась. Подождите возвращения в лобби.")
            if len(room.players) == MAX_PLAYERS:
                raise GameError("Комната заполнена. В ней уже 5 участников.")

        player_id = max((member.id for member in room.players), default=0) + 1
        player = Player(player_id, name.strip() or f"Участник {player_id}", avatar, secrets.token_urlsafe(24))
        room.players.append(player)
        room.change()
        return {"token": player.token, "room": room.code, **room.snapshot(player)}

    def act(self, room, player, data, now):
        action = data["action"]
        is_host = player.id == room.host
        is_drawer = player.id == room.drawer
        if action == "leave":
            self.leave(room, player, now)
            return {}
        if action in ("settings", "start", "next", "lobby") and not is_host:
            raise GameError("Это действие доступно ведущему комнаты.", 403)
        if action in ("settings", "start"):
            if room.phase != "lobby":
                raise GameError("Настройки доступны в лобби.")
            if action == "settings":
                level, rounds = data.get("level"), data.get("rounds")
                if level not in ("easy", "medium") or type(rounds) is not int or not 1 <= rounds <= 5:
                    raise GameError("Выберите сложность и от 1 до 5 раундов.", 400)
                room.level, room.rounds = level, rounds
                room.change()
                return {}
            if len(room.players) < 2:
                raise GameError("Для старта нужно минимум два участника.")
            room.order = [member.id for member in room.players]
            room.advance(now)
            return {}
        if action == "lobby" and room.phase == "finished":
            room.players = [member for member in room.players if member.active]
            for member in room.players:
                member.score = 0
            room.phase = "lobby"
            room.turn = -1
            room.order.clear()
            room.used.clear()
            room.choices.clear()
            room.word = ()
            room.result = {}
            room.lines.clear()
            room.board += 1
            room.draw_sequence = 0
            room.change()
            return {}
        if data.get("turn") != room.turn:
            raise GameError("Ход уже сменился.")
        if action == "choose" and room.phase == "choosing" and is_drawer:
            index = data.get("index")
            if type(index) is not int or not 0 <= index < len(room.choices):
                raise GameError("Выберите одно из трёх слов.", 400)
            room.choose(index, now)
        elif action == "guess" and room.phase == "drawing" and not is_drawer:
            answer = data.get("answer", "")
            if not isinstance(answer, str) or len(answer) > 80 or not normalize(answer):
                raise GameError("Введите догадку.", 400)
            if not any(normalize(answer) == normalize(word) for word in room.word):
                return {"correct": False}
            room.finish_turn("correct", now, player)
            return {"correct": True}
        elif action in ("draw", "clear") and room.phase == "drawing" and is_drawer:
            self.drawing_action(room, data)
        elif action == "skip" and room.phase in ("choosing", "drawing") and (is_drawer or is_host):
            room.finish_turn("skipped", now)
        elif action == "next" and room.phase == "result":
            room.advance(now)
        else:
            raise GameError("Действие сейчас недоступно.")
        return {}

    def leave(self, room, player, now):
        if room.phase == "lobby":
            room.players.remove(player)
        else:
            player.active = False
        remaining = [member for member in room.players if member.active]
        if not remaining:
            del self.rooms[room.code]
            return
        if player.id == room.host:
            room.host = remaining[0].id
        if room.phase not in ("lobby", "finished"):
            if len(remaining) == 1:
                room.phase = "finished"
                room.deadline = 0
            elif player.id == room.drawer and room.phase in ("choosing", "drawing"):
                room.finish_turn("left", now)
        room.change()

    @staticmethod
    def drawing_action(room, data):
        sequence = data.get("sequence")
        if type(sequence) is not int or sequence < 1:
            raise GameError("Неверный номер штриха.", 400)
        if sequence <= room.draw_sequence:
            return
        if sequence != room.draw_sequence + 1:
            raise GameError("Штрихи пришли не по порядку.")
        if data["action"] == "clear":
            room.lines.clear()
            room.board += 1
        else:
            lines = data.get("lines")
            if not isinstance(lines, list) or not 1 <= len(lines) <= 200 or not all(valid_line(line) for line in lines):
                raise GameError("Не удалось прочитать рисунок.", 400)
            if len(room.lines) + len(lines) > MAX_SEGMENTS:
                raise GameError("Холст заполнен. Очистите его, чтобы продолжить.", 422)
            room.lines.extend(lines)
        room.draw_sequence = sequence


def valid_line(line):
    if not isinstance(line, list) or len(line) != 6:
        return False
    color, width, *points = line
    return (isinstance(color, str) and (color in COLORS or color == "eraser")
            and type(width) is int and 2 <= width <= 60
            and all(type(point) is int and 0 <= point <= 1000 for point in points))
