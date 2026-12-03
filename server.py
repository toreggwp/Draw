"""Запуск игры локально или на Render: python server.py."""

import argparse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import socket
from urllib.parse import urlsplit

from game import Game, GameError


STATIC = Path(__file__).resolve().parent / "static"
ROUTES = {
    "/": ("index.html", "text/html; charset=utf-8"),
    "/style.css": ("style.css", "text/css; charset=utf-8"),
    "/app.js": ("app.js", "text/javascript; charset=utf-8"),
    "/favicon.svg": ("favicon.svg", "image/svg+xml"),
}


class GameServer(ThreadingHTTPServer):
    def __init__(self, address, share_host):
        super().__init__(address, Handler)
        self.game = Game()
        public_url = os.environ.get("RENDER_EXTERNAL_URL", "").strip()
        self.share_url = (public_url.rstrip("/") + "/" if public_url else
                          f"http://{share_host}:{self.server_port}/" if share_host else None)


class Handler(BaseHTTPRequestHandler):
    def setup(self):
        self.request.settimeout(15)
        super().setup()

    def send_body(self, status, body, content_type):
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header(
            "Content-Security-Policy",
            "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline';"
            " img-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
        )
        self.end_headers()
        try:
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def json(self, status, body):
        self.send_body(status, json.dumps(body, ensure_ascii=False).encode("utf-8"), "application/json; charset=utf-8")

    def do_GET(self):
        route = ROUTES.get(urlsplit(self.path).path)
        if route is None:
            self.json(404, {"error": "Страница не найдена."})
            return
        filename, content_type = route
        try:
            body = (STATIC / filename).read_bytes()
        except FileNotFoundError:
            self.json(404, {"error": "Файл интерфейса не найден."})
            return
        self.send_body(200, body, content_type)

    def do_POST(self):
        if urlsplit(self.path).path != "/api/game":
            self.json(404, {"error": "Действие не найдено."})
            return
        if self.headers.get_content_type() != "application/json":
            self.json(415, {"error": "Ожидаются данные игры."})
            return
        try:
            size = int(self.headers.get("Content-Length", "0"))
            if not 0 < size <= 36000:
                raise GameError("Запрос слишком большой или пустой.", 413)
            data = json.loads(self.rfile.read(size))
            if not isinstance(data, dict) or not isinstance(data.get("action"), str):
                raise ValueError
            response = self.server.game.handle(data)
            if data["action"] in ("create", "join"):
                response["shareUrl"] = self.server.share_url
            self.json(200, response)
        except GameError as error:
            self.json(error.status, {"error": str(error)})
        except (ValueError, UnicodeError):
            self.json(400, {"error": "Не удалось прочитать запрос."})
        except (TimeoutError, ConnectionResetError):
            self.close_connection = True

    def log_message(self, format, *args):
        if len(args) >= 2 and str(args[1]).startswith(("4", "5")):
            super().log_message(format, *args)


def local_ip():
    # UDP connect only selects the outgoing interface. It sends no packet.
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as probe:
            probe.connect(("192.0.2.1", 9))
            ip = probe.getsockname()[0]
            if not ip.startswith("127."):
                return ip
    except OSError:
        pass
    try:
        addresses = socket.gethostbyname_ex(socket.gethostname())[2]
        return next((address for address in addresses if not address.startswith("127.")), None)
    except OSError:
        return None


def main():
    parser = argparse.ArgumentParser(description="Рисуй и угадывай для 2–5 игроков")
    parser.add_argument("--port", type=int, default=int(os.environ.get("PORT", "8000")), help="Порт игры (PORT или 8000)")
    parser.add_argument("--ip", help="Локальный IPv4 для ссылки-приглашения, если определён другой адаптер")
    args = parser.parse_args()
    if not 1 <= args.port <= 65535:
        parser.error("Порт должен быть от 1 до 65535.")
    if args.ip:
        try:
            socket.inet_pton(socket.AF_INET, args.ip)
        except OSError:
            parser.error("Укажите IPv4, например 192.168.1.42.")
    try:
        server = GameServer(("0.0.0.0", args.port), args.ip or local_ip())
    except OSError as error:
        print(f"Не удалось открыть порт {args.port}. Попробуйте другой порт, например --port 8001.\n{error}")
        raise SystemExit(1) from error

    with server:
        print(f"Для вас: http://127.0.0.1:{server.server_port}/", flush=True)
        if server.share_url:
            print(f"Ссылка для друзей: {server.share_url}", flush=True)
        else:
            print(f"Для друзей: http://ВАШ-ЛОКАЛЬНЫЙ-IP:{server.server_port}/ (см. README.md)", flush=True)
        print("Оставьте сервер запущенным на время игры. Для остановки нажмите Ctrl+C.", flush=True)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            print("\nСервер остановлен.")


if __name__ == "__main__":
    main()
