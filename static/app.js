"use strict";

const $ = id => document.getElementById(id);
const AVATARS = [
  ["fox", "🦊", "Лиса", "#ffead7"], ["frog", "🐸", "Лягушка", "#e0f4d9"],
  ["cat", "🐱", "Кот", "#ffe2ea"], ["panda", "🐼", "Панда", "#eae5fb"],
  ["octopus", "🐙", "Осьминог", "#eedcf9"], ["rabbit", "🐰", "Кролик", "#ffe7ef"],
  ["koala", "🐨", "Коала", "#e4eefb"], ["tiger", "🐯", "Тигр", "#fff0c7"],
  ["owl", "🦉", "Сова", "#f6e5d8"], ["alien", "👽", "Инопланетянин", "#e3f0d8"],
];
const COLORS = [
  ["#25223f", "Графитовый"], ["#7c4ddb", "Сиреневый"], ["#ef526b", "Красный"],
  ["#f2a826", "Жёлтый"], ["#3098e8", "Голубой"], ["#18a67c", "Зелёный"], ["#945841", "Коричневый"],
];
const SESSION_KEY = "risuy-ugadai-session";
const canvas = $("canvas");
const context = canvas.getContext("2d");
const levels = [...document.querySelectorAll('[name="level"]')];

let avatar = AVATARS[0][0];
let session = null;
let state = null;
let revision = -1;
let clockOffset = 0;
let board = -1;
let lines = [];
let rendered = [];
let queue = [];
let buffered = [];
let sequence = 0;
let confirmed = 0;
let pointer = null;
let color = COLORS[0][0];
let erasing = false;
let drawingFrame = 0;
let drawingRequest = false;
let drawRetryAt = 0;
let polling = false;
let busy = false;
let headerCopyTimer;

class RequestError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

async function request(action, payload = {}, identity = session) {
  const abort = new AbortController();
  const timeout = setTimeout(() => abort.abort(), 4500);
  try {
    const response = await fetch("/api/game", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...identity, ...payload, action }),
      signal: abort.signal,
    });
    const result = await response.json();
    if (!response.ok) throw new RequestError(result.error, response.status);
    return result;
  } catch (error) {
    if (error instanceof RequestError) throw error;
    throw new RequestError("Не удалось связаться с сервером. Попробуйте ещё раз.", 0);
  } finally {
    clearTimeout(timeout);
  }
}

function message(id, text = "") {
  $(id).textContent = text;
  $(id).hidden = !text;
}

function button(text, className, handler) {
  const element = document.createElement("button");
  element.type = "button";
  element.className = className;
  element.textContent = text;
  element.addEventListener("click", handler);
  return element;
}

function setupAvatarPicker() {
  for (const [id, emoji, name, shade] of AVATARS) {
    const choice = button(emoji, "avatar avatar-choice", () => {
      avatar = id;
      for (const tile of $("avatars").children) {
        tile.setAttribute("aria-pressed", String(tile.dataset.avatar === id));
      }
    });
    choice.dataset.avatar = id;
    choice.title = name;
    choice.setAttribute("aria-label", name);
    choice.setAttribute("aria-pressed", String(id === avatar));
    choice.style.setProperty("--avatar", shade);
    $("avatars").append(choice);
  }
}

function renderPlayers(listId, players, score = false) {
  const rows = players.map(player => {
    const row = document.createElement("li");
    const icon = document.createElement("span");
    const [, emoji, , shade] = AVATARS.find(item => item[0] === player.avatar) || AVATARS[0];
    icon.className = "avatar";
    icon.textContent = emoji;
    icon.setAttribute("aria-hidden", "true");
    icon.style.setProperty("--avatar", shade);

    const description = document.createElement("div");
    const name = document.createElement("strong");
    name.textContent = player.name;
    if (player.id === state.you) {
      row.classList.add("is-you");
      const marker = document.createElement("span");
      marker.className = "you-mark";
      marker.textContent = "Вы";
      name.append(" ", marker);
    }
    description.append(name);
    const role = document.createElement("small");
    role.textContent = !player.active ? "Вышел из игры" : player.id === state.drawer ? "✏️ Рисует"
      : player.id === state.host ? "Ведущий комнаты" : state.phase === "lobby" ? "В комнате" : "Участник";
    description.append(role);

    row.append(icon, description);
    if (score) {
      const points = document.createElement("output");
      points.className = "points";
      points.setAttribute("aria-label", "Очки");
      points.textContent = player.score;
      row.append(points);
    } else if (listId === "lobby-players" && player.id === state.host) {
      const marker = document.createElement("span");
      marker.className = "host-mark";
      marker.textContent = "Хост ★";
      row.append(marker);
    }
    return row;
  });
  if (listId === "lobby-players") {
    for (let seat = rows.length + 1; seat <= 5; seat += 1) {
      const row = document.createElement("li");
      row.className = "open-seat";
      const icon = document.createElement("span");
      icon.className = "avatar";
      icon.textContent = "+";
      icon.setAttribute("aria-hidden", "true");
      const name = document.createElement("strong");
      name.textContent = `Свободное место №${seat}`;
      row.append(icon, name);
      rows.push(row);
    }
  }
  $(listId).replaceChildren(...rows);
}

function panel(id) {
  for (const name of ["welcome", "lobby", "play", "finished"]) $(name).hidden = name !== id;
  if (document.body.dataset.screen !== id) message("header-status");
  document.body.dataset.screen = id;
  $("leave").hidden = id === "welcome";
  $("top-note").hidden = id !== "welcome";
  $("header-room").hidden = id === "welcome";
  $("code").textContent = state?.code ?? "";
}

function invitationUrl() {
  const loopback = ["localhost", "127.0.0.1", "0.0.0.0"].includes(location.hostname);
  const url = new URL(loopback && session.shareUrl ? session.shareUrl : location.origin + "/");
  url.searchParams.set("room", session.room);
  return url.href;
}

function renderLobby() {
  const host = state.you === state.host;
  const count = state.players.length;
  $("player-count").textContent = `${count} / 5`;
  $("lobby-capacity").textContent = `${count} / 5 мест`;
  $("lobby-role").textContent = host ? "Ведущий" : "Игрок";
  $("lobby-caption").textContent = count < 2 ? "Пригласите хотя бы одного друга." : "Можно начинать игру или подождать остальных.";
  $("invite-link").value = invitationUrl();
  renderPlayers("lobby-players", state.players);
  for (const input of levels) {
    input.checked = input.value === state.level;
    input.disabled = !host || busy;
  }
  $("rounds").value = String(state.rounds);
  $("rounds").disabled = !host || busy;
  $("start").hidden = !host;
  $("start").disabled = busy || count < 2;
  $("lobby-minimum").hidden = !host || count >= 2;
  $("lobby-wait").hidden = host;
}

function canDraw() {
  return state?.phase === "drawing" && state.drawer === state.you;
}

function playerName(id) {
  return state.players.find(player => player.id === id)?.name ?? "Участник";
}

function markToolState() {
  for (const control of $("tools").querySelectorAll("button, input")) control.disabled = !canDraw();
  canvas.classList.toggle("draw-enabled", canDraw());
  canvas.classList.toggle("erasing", erasing);
  $("pen").classList.toggle("active", !erasing);
  $("eraser").classList.toggle("active", erasing);
  $("pen").setAttribute("aria-pressed", String(!erasing));
  $("eraser").setAttribute("aria-pressed", String(erasing));
  for (const swatch of $("palette").children) {
    swatch.setAttribute("aria-pressed", String(!erasing && color === swatch.dataset.color));
  }
}

function renderPlay() {
  const drawer = state.you === state.drawer;
  const host = state.you === state.host;
  const choosing = state.phase === "choosing";
  const painting = state.phase === "drawing";
  const result = state.phase === "result";
  $("turn-number").textContent = `Раунд ${state.round} из ${state.rounds} · Ход ${state.turnInRound} из ${state.turnsPerRound}`;
  $("play-title").textContent = result
    ? (state.result.winner ? "Слово угадано!" : "Ход завершён")
    : choosing ? (drawer ? "Выберите слово" : "Художник выбирает слово")
    : drawer ? "Ваша очередь рисовать" : "Кто угадает первым?";
  $("play-caption").textContent = result ? "Скоро начнётся следующий ход."
    : drawer ? "Остальные игроки будут угадывать ваш рисунок." : `Художник — ${playerName(state.drawer)}.`;

  $("choices").hidden = !(choosing && drawer);
  $("choices").replaceChildren(...state.choices.map((word, index) =>
    button(word, "choice", () => runAction("choose", { index }))));
  $("current-word").hidden = !((painting && drawer) || (result && state.result.word));
  $("current-word").textContent = result ? state.result.word || "" : state.word || "";

  $("guess").hidden = !(painting && !drawer);
  message("guess-caption", choosing ? "Поле ответа откроется после выбора слова."
    : painting && drawer ? "Ответы проверяются автоматически."
    : result ? "Приём ответов завершён." : "");
  $("skip").hidden = !(choosing || painting) || !(drawer || host);
  $("next").hidden = !result || !host;
  $("action-title").textContent = result ? (state.result.word ? "Загаданное слово" : "Результат хода")
    : drawer ? (choosing ? "Три слова на выбор" : "Ваше слово")
    : painting ? "Художник рисует" : "Подождите немного";
  const explanations = {
    timeout: "Время вышло.",
    skipped: "Ход пропущен.",
    left: "Художник вышел из игры.",
  };
  message("action-caption", result
    ? (state.result.winner ? `${playerName(state.result.winner)} получает 1 очко.` : explanations[state.result.reason])
    : "");
  markToolState();
  $("score-count").textContent = `Игроков: ${state.players.filter(player => player.active).length}`;
  renderPlayers("score-players", state.players, true);
  updateTimer();
  repaint();
}

function renderFinal() {
  const players = [...state.players].sort((first, second) => second.score - first.score);
  const highScore = players[0].score;
  const winners = players.filter(player => player.score === highScore).map(player => player.name);
  $("winners").textContent = !highScore ? "Никто не набрал очков."
    : winners.length === 1 ? `Победитель — ${winners[0]}.` : `Ничья — ${winners.join(", ")}.`;
  renderPlayers("final-players", players, true);
  $("back-lobby").hidden = state.you !== state.host;
  $("end-wait").hidden = state.you === state.host;
}

function receive(payload) {
  if (Number.isFinite(payload.now)) clockOffset = payload.now - Date.now();
  const old = state;
  if (payload.state) {
    revision = payload.revision;
    state = payload.state;
    if (state.turn !== old?.turn || state.phase !== old?.phase) {
      $("answer").value = "";
      message("play-error");
      pointer = null;
      if (!canDraw()) {
        queue = [];
        buffered = [];
      }
      if (state.turn !== old?.turn) {
        sequence = 0;
        confirmed = 0;
      }
    }
    if (state.phase === "lobby") {
      panel("lobby");
      renderLobby();
    } else if (state.phase === "finished") {
      panel("finished");
      renderFinal();
    } else {
      panel("play");
      renderPlay();
    }
  }
  if (payload.drawing) {
    const next = payload.drawing;
    if (next.board !== board || next.from === 0) lines = [];
    board = next.board;
    lines = lines.concat(next.lines);
    confirmed = next.sequence;
    sequence = Math.max(sequence, confirmed);
    queue = queue.filter(operation => operation.sequence > confirmed);
    repaint();
  }
}

function updateTimer() {
  if (!state?.deadline) return;
  const amount = Math.max(0, Math.ceil((state.deadline - Date.now() - clockOffset) / 1000));
  $("timer-value").textContent = `${Math.floor(amount / 60)}:${String(amount % 60).padStart(2, "0")}`;
  $("timer").classList.toggle("urgent", amount <= 10 && state.phase !== "result");
}

async function poll() {
  if (polling || !session) return;
  polling = true;
  const currentSession = session;
  try {
    const payload = await request("state", { revision, board, after: lines.length }, currentSession);
    if (currentSession !== session) return;
    $("connection").hidden = true;
    receive(payload);
  } catch (error) {
    if (currentSession !== session) return;
    if (error.status === 401 || error.status === 404) {
      resetSession();
      message("entry-error", error.message);
    } else {
      $("connection").hidden = false;
    }
  } finally {
    polling = false;
  }
}

function lockEntry(locked) {
  for (const control of $("entry").querySelectorAll("button, input")) control.disabled = locked;
}

async function enter(action) {
  if (busy) return;
  const room = $("room-code").value.trim().toUpperCase();
  if (action === "join" && !/^[A-Z2-9]{8}$/.test(room)) {
    message("entry-error", "Введите восьмизначный код комнаты.");
    return;
  }
  busy = true;
  lockEntry(true);
  message("entry-error");
  try {
    const payload = await request(action, { name: $("nickname").value, avatar, room }, null);
    session = { room: payload.room, token: payload.token, shareUrl: payload.shareUrl };
    try { sessionStorage.setItem(SESSION_KEY, JSON.stringify(session)); } catch {}
    const url = new URL(location.href);
    url.searchParams.set("room", session.room);
    history.replaceState(null, "", url);
    busy = false;
    receive(payload);
  } catch (error) {
    message("entry-error", error.message);
  } finally {
    busy = false;
    lockEntry(false);
  }
}

function resetSession() {
  session = null;
  state = null;
  revision = -1;
  board = -1;
  sequence = 0;
  confirmed = 0;
  lines = [];
  queue = [];
  buffered = [];
  pointer = null;
  $("connection").hidden = true;
  try { sessionStorage.removeItem(SESSION_KEY); } catch {}
  panel("welcome");
  repaint();
}

async function runAction(action, payload = {}) {
  if (busy || !session || !state) return;
  busy = true;
  const area = state.phase === "lobby" ? "lobby-error" : state.phase === "finished" ? "end-error" : "play-error";
  const activeTurn = state.turn;
  message(area);
  if (state.phase === "lobby") renderLobby();
  $("leave").disabled = true;
  try {
    const output = await request(action, { ...payload, turn: activeTurn });
    if (action === "leave") {
      resetSession();
      history.replaceState(null, "", location.pathname);
      $("room-code").value = "";
      $("entry-title").textContent = "Вход в игру";
      return;
    }
    if (output.correct === false && state.turn === activeTurn && state.phase === "drawing") {
      message(area, "Пока мимо. Попробуйте ещё!");
      $("answer").select();
    }
    await poll();
  } catch (error) {
    message(area, error.message);
  } finally {
    busy = false;
    $("leave").disabled = false;
    if (state?.phase === "lobby") renderLobby();
  }
}

function drawPicture(frame) {
  const append = rendered.length <= frame.length && rendered.every((line, index) => line === frame[index]);
  if (!append) context.clearRect(0, 0, canvas.width, canvas.height);
  for (const [paint, width, x, y, toX, toY] of frame.slice(append ? rendered.length : 0)) {
    context.globalCompositeOperation = paint === "eraser" ? "destination-out" : "source-over";
    context.strokeStyle = paint === "eraser" ? "#000" : paint;
    context.fillStyle = context.strokeStyle;
    context.lineWidth = width;
    context.lineCap = "round";
    const start = [x * canvas.width / 1000, y * canvas.height / 1000];
    const end = [toX * canvas.width / 1000, toY * canvas.height / 1000];
    context.beginPath();
    if (x === toX && y === toY) {
      context.arc(...start, width / 2, 0, 2 * Math.PI);
      context.fill();
    } else {
      context.moveTo(...start);
      context.lineTo(...end);
      context.stroke();
    }
  }
  rendered = frame;
}

function repaint() {
  cancelAnimationFrame(drawingFrame);
  drawingFrame = requestAnimationFrame(() => {
    let frame = lines;
    for (const operation of queue) {
      frame = operation.action === "clear" ? [] : frame.concat(operation.lines);
    }
    frame = frame.concat(buffered);
    drawPicture(frame);
    const choosing = state?.phase === "choosing";
    const choosingHere = choosing && state.you === state.drawer;
    const title = choosingHere ? "Холст откроется после выбора слова"
      : choosing ? "Художник выбирает слово"
      : canDraw() ? "Нарисуйте первый штрих"
      : state?.phase === "drawing" ? "Здесь появится рисунок" : "";
    $("paper-note").hidden = frame.length > 0 || !title;
    $("paper-title").textContent = title;
    $("paper-description").textContent = choosingHere ? "Нажмите на одно из трёх предложенных слов." : "";
  });
}

function addPoint(event) {
  const box = canvas.getBoundingClientRect();
  const clamp = number => Math.max(0, Math.min(1000, Math.round(number)));
  const x = clamp((event.clientX - box.left) * 1000 / box.width);
  const y = clamp((event.clientY - box.top) * 1000 / box.height);
  const previous = pointer?.point || [x, y];
  const width = Number($("brush").value);
  buffered.push([erasing ? "eraser" : color, erasing ? width * 2 : width, ...previous, x, y]);
  pointer = { id: event.pointerId, point: [x, y] };
  repaint();
}

function enqueue(action, fields = {}) {
  queue.push({ action, ...fields, sequence: ++sequence, turn: state.turn, sent: false });
}

function flush() {
  if (!canDraw() || !buffered.length) return;
  while (buffered.length) enqueue("draw", { lines: buffered.splice(0, 200) });
}

async function sendDrawing() {
  if (!session || !canDraw() || drawingRequest || Date.now() < drawRetryAt) return;
  const operation = queue.find(item => !item.sent);
  if (!operation) return;
  drawingRequest = true;
  const activeSession = session;
  const { action, sent, ...payload } = operation;
  try {
    await request(action, payload, activeSession);
    operation.sent = true;
    if (action === "clear") void poll();
  } catch (error) {
    if (activeSession !== session || state?.turn !== operation.turn || !canDraw()) return;
    if (error.status === 422 || error.status === 400) {
      queue = queue.filter(item => item.sequence < operation.sequence);
      buffered = [];
      sequence = operation.sequence - 1;
      message("play-error", error.message);
      repaint();
    } else {
      drawRetryAt = Date.now() + 900;
      if (!error.status) $("connection").hidden = false;
      else void poll();
    }
  } finally {
    drawingRequest = false;
  }
}

canvas.addEventListener("pointerdown", event => {
  if (!canDraw() || pointer || event.button !== 0) return;
  event.preventDefault();
  canvas.setPointerCapture(event.pointerId);
  addPoint(event);
});
canvas.addEventListener("pointermove", event => {
  if (canDraw() && pointer?.id === event.pointerId) addPoint(event);
});
for (const eventName of ["pointerup", "pointercancel", "lostpointercapture"]) {
  canvas.addEventListener(eventName, event => {
    if (pointer?.id !== event.pointerId) return;
    pointer = null;
    flush();
    void sendDrawing();
  });
}

for (const [shade, name] of COLORS) {
  const swatch = button("", "swatch", () => {
    color = shade;
    erasing = false;
    markToolState();
  });
  swatch.style.setProperty("--paint", shade);
  swatch.dataset.color = shade;
  swatch.title = name;
  swatch.setAttribute("aria-label", name);
  $("palette").append(swatch);
}

$("pen").addEventListener("click", () => { erasing = false; markToolState(); });
$("eraser").addEventListener("click", () => { erasing = true; markToolState(); });
$("clear").addEventListener("click", () => {
  if (!canDraw()) return;
  pointer = null;
  buffered = [];
  enqueue("clear");
  message("play-error");
  repaint();
  void sendDrawing();
});
$("canvas-size").addEventListener("input", event => {
  const size = `${event.target.value}%`;
  $("paper").style.setProperty("--paper-width", size);
  $("canvas-size-value").textContent = size;
});

$("entry").addEventListener("submit", event => { event.preventDefault(); void enter("join"); });
$("create").addEventListener("click", () => enter("create"));
$("room-code").addEventListener("input", event => {
  event.target.value = event.target.value.toUpperCase().replace(/[^A-Z2-9]/g, "");
});
async function copyInvitation(statusId) {
  const url = invitationUrl();
  if (statusId === "header-status") clearTimeout(headerCopyTimer);
  try {
    if (navigator.clipboard) await navigator.clipboard.writeText(url);
    else {
      const field = document.createElement("textarea");
      field.className = "copy-buffer";
      field.value = url;
      field.readOnly = true;
      document.body.append(field);
      try {
        field.select();
        if (!document.execCommand("copy")) throw new Error();
      } finally {
        field.remove();
      }
    }
    message(statusId, "Ссылка скопирована.");
    if (statusId === "header-status") {
      headerCopyTimer = setTimeout(() => message(statusId), 2500);
    }
  } catch {
    if (statusId === "copy-status") {
      $("invite-link").select();
      message(statusId, "Скопируйте выделенную ссылку.");
    } else {
      message(statusId, url);
    }
  }
}
$("copy").addEventListener("click", () => copyInvitation("copy-status"));
$("header-copy").addEventListener("click", () => copyInvitation("header-status"));
for (const control of [...levels, $("rounds")]) {
  control.addEventListener("change", () => {
    const level = levels.find(input => input.checked)?.value;
    const rounds = Number($("rounds").value);
    void runAction("settings", { level, rounds });
  });
}
for (const [id, action] of [["start", "start"], ["next", "next"], ["skip", "skip"], ["back-lobby", "lobby"], ["leave", "leave"]]) {
  $(id).addEventListener("click", () => runAction(action));
}
$("guess").addEventListener("submit", event => {
  event.preventDefault();
  void runAction("guess", { answer: $("answer").value });
});

setupAvatarPicker();
const invite = new URLSearchParams(location.search).get("room")?.toUpperCase();
if (invite && /^[A-Z2-9]{8}$/.test(invite)) {
  $("room-code").value = invite;
  $("entry-title").textContent = "Вход по приглашению";
}
try {
  const saved = JSON.parse(sessionStorage.getItem(SESSION_KEY));
  if (saved?.token && saved?.room && (!invite || invite === saved.room)) {
    session = saved;
    void poll();
  }
} catch {}
setInterval(poll, 400);
setInterval(updateTimer, 200);
setInterval(() => { flush(); void sendDrawing(); }, 100);
