import { collection, getDocs } from "https://www.gstatic.com/firebasejs/10.8.0/firebase-firestore-lite.js";
import { db, collectionName, fetchPatiently, readCache, writeCache, toPlainSong, isPublicSong } from "../firebase-client.js";

const SORT_LABELS = { new: "최신순", old: "오래된순", shuffle: "랜덤" };
const STORAGE_KEY_SORT = "ccmPlayer.sortMode";
const STORAGE_KEY_REPEAT = "ccmPlayer.repeatMode";

function escapeHTML(value) {
  return String(value).replace(/[&<>"']/g, (char) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  }[char]));
}

function getTitleInitial(title) {
  const sourceText = (title || "").replace(/\s/g, "");
  return escapeHTML(Array.from(sourceText)[0] || "?");
}

function readStoredMode(key, allowed, fallback) {
  try {
    const v = localStorage.getItem(key);
    return allowed.includes(v) ? v : fallback;
  } catch { return fallback; }
}
function writeStoredMode(key, value) {
  try { localStorage.setItem(key, value); } catch { /* private mode 등에서 실패해도 무시 */ }
}

// ---- 이퀄라이저용 클릭음 (echo와 동일하게 Web Audio로 합성) ----
let sfxCtx = null;
function ensureSfxCtx() {
  if (!sfxCtx) {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    sfxCtx = new Ctx();
  }
  if (sfxCtx.state === "suspended") sfxCtx.resume();
  return sfxCtx;
}
function playClick() {
  const ctx = ensureSfxCtx();
  const now = ctx.currentTime;
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.type = "square";
  osc.frequency.setValueAtTime(1200, now);
  gain.gain.setValueAtTime(0.0001, now);
  gain.gain.exponentialRampToValueAtTime(0.22, now + 0.004);
  gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.035);
  osc.connect(gain);
  gain.connect(ctx.destination);
  osc.start(now);
  osc.stop(now + 0.04);
}

const EQ_BARS = 24;
const eqEl = document.getElementById("eq");
for (let i = 0; i < EQ_BARS; i++) eqEl.appendChild(document.createElement("span"));

const els = {
  screen: document.getElementById("screen"),
  standby: document.getElementById("viewStandby"),
  standbySub: document.getElementById("standbySub"),
  standbyHint: document.getElementById("standbyHint"),
  standbyRetry: document.getElementById("standbyRetry"),
  retryWaitBtn: document.getElementById("retryWaitBtn"),
  retryCancelBtn: document.getElementById("retryCancelBtn"),
  playing: document.getElementById("viewPlaying"),
  library: document.getElementById("viewLibrary"),
  libList: document.getElementById("libList"),
  art: document.getElementById("art"),
  npIndex: document.getElementById("npIndex"),
  npBadge: document.getElementById("npBadge"),
  npTitle: document.getElementById("npTitle"),
  npSub: document.getElementById("npSub"),
  loadingHint: document.getElementById("loadingHint"),
  eq: Array.from(eqEl.children),
  progressHit: document.getElementById("progressHit"),
  progressFill: document.getElementById("progressFill"),
  timeCur: document.getElementById("timeCur"),
  timeDur: document.getElementById("timeDur"),
  audio: document.getElementById("audio"),
  btnPrev: document.getElementById("btnPrev"),
  btnPlay: document.getElementById("btnPlay"),
  btnNext: document.getElementById("btnNext"),
  btnMenu: document.getElementById("btnMenu"),
  sortNewBtn: document.getElementById("sortNewBtn"),
  sortOldBtn: document.getElementById("sortOldBtn"),
  sortShuffleBtn: document.getElementById("sortShuffleBtn"),
  repeatBtn: document.getElementById("repeatBtn")
};

let allSongs = [];        // Firestore에서 읽은 곡 전체 (메타데이터만, mp3/원본이미지는 아직 안 받음)
let songsById = new Map();
let queue = [];            // 현재 정렬/셔플 모드에 따른 재생 순서 (곡 id 배열)
let queuePos = -1;
let sortMode = readStoredMode(STORAGE_KEY_SORT, ["new", "old", "shuffle"], "new");
let repeatMode = readStoredMode(STORAGE_KEY_REPEAT, ["all", "one"], "all");
let libraryOpen = false;

// ---- 실제 음향 분석(이퀄라이저) 지원 여부 감지 ----
// Firebase Storage 버킷에 CORS가 열려 있어야 Web Audio API로 mp3를 분석할 수 있다.
// CORS가 안 열려 있는 상태에서 재생용 <audio>에 crossOrigin을 걸면 로드 자체가 실패할
// 수 있으므로, 별도의 "탐지용" Audio로 먼저 조용히 확인한 뒤에만 재생 경로에 반영한다.
let corsSupported = false;
let corsProbed = false;
let audioCtx = null;
let analyser = null;
// 분석(이퀄라이저)용으로 별도의 "그림자" <audio>를 하나 더 둔다.
// 이유: Web Audio의 createMediaElementSource로 한 번 붙잡힌 <audio>는 그 뒤로
// AudioContext를 거쳐야만 소리가 나는데, 화면이 꺼지면(iOS) OS가 AudioContext를
// 정지시켜서 실제 재생 소리까지 함께 끊긴다. 반면 평범한 <audio> 자체 재생은
// 화면이 꺼져도 계속되므로, 실제 재생(els.audio)은 절대로 Web Audio 그래프에
// 묶지 않고 분석 전용 오디오를 무음으로 따로 재생해 이퀄라이저 데이터만 뽑는다.
let shadowAudio = null;

function probeCorsSupport(sampleUrl) {
  if (corsProbed || !sampleUrl) return;
  corsProbed = true;
  const probe = new Audio();
  probe.crossOrigin = "anonymous";
  probe.preload = "metadata";
  probe.addEventListener("loadedmetadata", () => { corsSupported = true; }, { once: true });
  probe.src = sampleUrl;
}

function ensureAudioGraph() {
  if (audioCtx) return;
  try {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    audioCtx = new Ctx();
    shadowAudio = new Audio();
    shadowAudio.crossOrigin = "anonymous";
    shadowAudio.muted = true;
    shadowAudio.preload = "auto";
    const source = audioCtx.createMediaElementSource(shadowAudio);
    analyser = audioCtx.createAnalyser();
    analyser.fftSize = 256;
    source.connect(analyser);
    // 그래프가 실제로 "살아서" 데이터를 흘려보내도록 destination까지는 연결하되,
    // gain 0으로 묶어서 들리지는 않게 한다 (shadowAudio 자체도 muted라 이중 안전장치).
    const silentGain = audioCtx.createGain();
    silentGain.gain.value = 0;
    analyser.connect(silentGain);
    silentGain.connect(audioCtx.destination);
    syncShadowAudio();
  } catch (e) {
    console.warn("오디오 분석 그래프 연결 실패, CSS 애니메이션으로 대체:", e);
    audioCtx = null;
    analyser = null;
    shadowAudio = null;
  }
}

function syncShadowAudio() {
  if (!shadowAudio) return;
  if (shadowAudio.src !== els.audio.src) {
    shadowAudio.src = els.audio.src;
  }
  if (!document.hidden && !els.audio.paused) {
    shadowAudio.currentTime = els.audio.currentTime;
    shadowAudio.play().catch(() => {});
  }
}

function formatTime(sec) {
  if (!Number.isFinite(sec)) return "0:00";
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60).toString().padStart(2, "0");
  return `${m}:${s}`;
}

function setScreenState(state) {
  els.screen.dataset.state = state;
  els.standby.hidden = state !== "standby";
  els.playing.hidden = state !== "playing";
  els.library.hidden = state !== "library";
}

// ---- 정렬/셔플 큐 구성 ----
function sortedIdsByDate(direction) {
  return [...allSongs]
    .sort((a, b) => {
      const da = a.creationDate || "";
      const db = b.creationDate || "";
      if (da === db) return 0;
      const cmp = da < db ? -1 : 1;
      return direction === "asc" ? cmp : -cmp;
    })
    .map((s) => s.id);
}
function shuffledIds() {
  const ids = allSongs.map((s) => s.id);
  for (let i = ids.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [ids[i], ids[j]] = [ids[j], ids[i]];
  }
  return ids;
}
function rebuildQueue(mode) {
  const currentId = queuePos >= 0 ? queue[queuePos] : null;
  if (mode === "new") queue = sortedIdsByDate("desc");
  else if (mode === "old") queue = sortedIdsByDate("asc");
  else queue = shuffledIds();
  sortMode = mode;
  queuePos = currentId ? queue.indexOf(currentId) : -1;
}

function updateSortChips() {
  [els.sortNewBtn, els.sortOldBtn, els.sortShuffleBtn].forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.sort === sortMode);
  });
}
function updateRepeatButton() {
  const isOne = repeatMode === "one";
  els.repeatBtn.textContent = isOne ? "🔂 1곡반복" : "🔁 전체반복";
  els.repeatBtn.classList.toggle("active", isOne);
}

function renderLibrary() {
  els.libList.innerHTML = "";
  if (queue.length === 0) {
    els.libList.innerHTML = '<p class="lib-empty">불러온 곡이 없습니다.</p>';
    return;
  }
  queue.forEach((id, pos) => {
    const song = songsById.get(id);
    if (!song) return;
    const row = document.createElement("button");
    row.type = "button";
    row.className = "lib-row" + (pos === queuePos ? " active" : "");

    const thumbHtml = song.thumbnailUrl
      ? `<img class="lib-thumb" src="${escapeHTML(song.thumbnailUrl)}" loading="lazy" alt="">`
      : `<div class="lib-thumb-fallback">${getTitleInitial(song.title)}</div>`;

    const dateStr = song.creationDate ? song.creationDate.split("-").join(". ") + "." : "";
    row.innerHTML = `
      ${thumbHtml}
      <div class="lib-meta">
        <div class="lib-title">${escapeHTML(song.title || "(제목 없음)")}</div>
        <div class="lib-sub">${escapeHTML(song.creator || "")}${song.creator && dateStr ? " · " : ""}${dateStr}</div>
      </div>
      ${pos === queuePos ? '<span class="lib-playing-mark">▶</span>' : ""}
    `;
    row.addEventListener("click", () => {
      playClick();
      playAtQueuePos(pos, true);
      closeLibrary();
    });
    els.libList.appendChild(row);
  });
}

function playAtQueuePos(pos, autoplay = true) {
  if (queue.length === 0) return;
  queuePos = ((pos % queue.length) + queue.length) % queue.length;
  const song = songsById.get(queue[queuePos]);
  if (!song) return;

  els.art.classList.toggle("no-image", !song.imageUrl);
  els.art.style.opacity = "0";
  els.art.innerHTML = "";
  requestAnimationFrame(() => {
    if (song.imageUrl) {
      els.art.style.backgroundImage = `url("${song.imageUrl}")`;
    } else {
      els.art.style.backgroundImage = "none";
      els.art.innerHTML = `<span class="art-initial">${getTitleInitial(song.title)}</span>`;
    }
    requestAnimationFrame(() => { els.art.style.opacity = "1"; });
  });

  els.npIndex.textContent = `${String(queuePos + 1).padStart(2, "0")} / ${queue.length} · ${SORT_LABELS[sortMode]}`;
  els.npBadge.textContent = song.type || "";
  els.npTitle.textContent = song.title || "(제목 없음)";
  const dateStr = song.creationDate ? song.creationDate.split("-").join(". ") + "." : "";
  els.npSub.textContent = [song.creator, dateStr].filter(Boolean).join(" · ");

  els.audio.src = song.mp3Url || "";
  syncShadowAudio();
  updateMediaSessionMetadata(song);
  setScreenState("playing");
  if (autoplay) play();
  if (libraryOpen) renderLibrary();
}

function play() {
  if (queuePos === -1) {
    if (queue.length) playAtQueuePos(0, true);
    return;
  }
  if (!els.audio.src) return;
  // CORS 미지원 상태에서는 <audio>가 Web Audio 그래프 없이 직접 재생한다 (항상 안전).
  // CORS 지원이 확인된 뒤에만 그래프를 연결해 실제 음향 분석 이퀄라이저를 켠다.
  if (corsSupported) ensureAudioGraph();
  if (audioCtx && audioCtx.state === "suspended") audioCtx.resume();
  els.audio.play().catch((err) => {
    console.error("재생 실패:", err);
    showPlaybackError();
  });
}
function pause() {
  els.audio.pause();
}
function togglePlay() {
  if (queuePos === -1) { play(); return; }
  if (els.audio.paused) play(); else pause();
}
function prev() {
  if (queue.length === 0) return;
  if (queuePos === -1) { playAtQueuePos(0, true); return; }
  let pos = queuePos - 1;
  if (pos < 0) pos = queue.length - 1;
  playAtQueuePos(pos, true);
}
function next() {
  if (queue.length === 0) return;
  if (queuePos === -1) { playAtQueuePos(0, true); return; }
  let pos = queuePos + 1;
  if (pos >= queue.length) {
    // 한 바퀴를 다 돌면(전체 반복), 랜덤 모드는 매번 새 순서로 다시 섞는다.
    if (sortMode === "shuffle") rebuildQueue("shuffle");
    pos = 0;
  }
  playAtQueuePos(pos, true);
}

function openLibrary() {
  libraryOpen = true;
  renderLibrary();
  setScreenState("library");
}
function closeLibrary() {
  libraryOpen = false;
  setScreenState(queuePos === -1 ? "standby" : "playing");
}
function toggleMenu() {
  if (libraryOpen) closeLibrary(); else openLibrary();
}

function updatePlayIcon() {
  els.btnPlay.classList.toggle("is-playing", !els.audio.paused);
}

// analyser가 연결돼 있으면(CORS 지원 확인됨) 실제 음향 데이터로 막대를 움직이고,
// 아니면 CSS 애니메이션으로 대체한다.
function updateEqualizer() {
  const live = !els.audio.paused;
  if (analyser) {
    eqEl.classList.remove("is-live");
  } else {
    eqEl.classList.toggle("is-live", live);
  }
}

function tickRealEqualizer() {
  requestAnimationFrame(tickRealEqualizer);
  if (!analyser) return;
  if (els.audio.paused) {
    els.eq.forEach((bar) => { bar.style.transform = "scaleY(0.06)"; });
    return;
  }
  const data = new Uint8Array(analyser.frequencyBinCount);
  analyser.getByteFrequencyData(data);
  const usableBins = Math.floor(data.length * 0.6);
  const step = usableBins / els.eq.length;
  els.eq.forEach((bar, i) => {
    const v = data[Math.floor(i * step)] / 255;
    bar.style.transform = `scaleY(${Math.max(0.06, v)})`;
  });
}

els.audio.addEventListener("timeupdate", () => {
  if (isSeeking) return; // 드래그 중엔 실제 재생 위치 대신 미리보기 값을 유지한다
  const { currentTime, duration } = els.audio;
  els.progressFill.style.width = duration ? `${(currentTime / duration) * 100}%` : "0%";
  els.timeCur.textContent = formatTime(currentTime);
  els.timeDur.textContent = formatTime(duration);
  // 분석용 그림자 audio가 실제 재생 위치와 조금씩 어긋날 수 있어 주기적으로 맞춰준다.
  if (shadowAudio && !shadowAudio.paused && Math.abs(shadowAudio.currentTime - currentTime) > 0.35) {
    shadowAudio.currentTime = currentTime;
  }
  if ("mediaSession" in navigator && Number.isFinite(duration) && duration > 0) {
    try {
      navigator.mediaSession.setPositionState({ duration, position: Math.min(currentTime, duration), playbackRate: els.audio.playbackRate });
    } catch { /* 일부 브라우저는 setPositionState 미지원 - 무시 */ }
  }
});

// ---- 진행바 탐색(seek): 클릭은 즉시 이동, 드래그는 놓을 때 한 번만 실제로 이동 ----
// (스트리밍 오디오라 움직일 때마다 매번 seek하면 매 프레임 네트워크 요청이 발생해 끊길 수 있다)
let isSeeking = false;
function fractionFromPointer(e) {
  const rect = els.progressHit.getBoundingClientRect();
  const x = e.clientX - rect.left;
  return Math.min(1, Math.max(0, rect.width ? x / rect.width : 0));
}
function previewSeek(fraction) {
  const duration = els.audio.duration;
  els.progressFill.style.width = `${fraction * 100}%`;
  if (Number.isFinite(duration)) els.timeCur.textContent = formatTime(fraction * duration);
}
els.progressHit.addEventListener("pointerdown", (e) => {
  if (queuePos === -1 || !Number.isFinite(els.audio.duration)) return;
  isSeeking = true;
  els.progressHit.classList.add("is-seeking");
  els.progressHit.setPointerCapture(e.pointerId);
  previewSeek(fractionFromPointer(e));
});
els.progressHit.addEventListener("pointermove", (e) => {
  if (!isSeeking) return;
  previewSeek(fractionFromPointer(e));
});
function commitSeek(e) {
  if (!isSeeking) return;
  isSeeking = false;
  els.progressHit.classList.remove("is-seeking");
  const duration = els.audio.duration;
  if (Number.isFinite(duration)) {
    const t = fractionFromPointer(e) * duration;
    els.audio.currentTime = t;
    if (shadowAudio) shadowAudio.currentTime = t;
  }
}
els.progressHit.addEventListener("pointerup", commitSeek);
els.progressHit.addEventListener("pointercancel", () => {
  isSeeking = false;
  els.progressHit.classList.remove("is-seeking");
});

const LOADING_HINT_TEXT = "음원을 불러오고 있습니다…";
let loadingHintTimer = null;
function showLoadingHint() {
  els.loadingHint.textContent = LOADING_HINT_TEXT;
  clearTimeout(loadingHintTimer);
  loadingHintTimer = setTimeout(() => els.loadingHint.classList.add("visible"), 150);
}
function hideLoadingHint() {
  clearTimeout(loadingHintTimer);
  els.loadingHint.classList.remove("visible");
}
function showPlaybackError() {
  clearTimeout(loadingHintTimer);
  els.loadingHint.textContent = "이 곡을 재생할 수 없습니다. 다음 곡으로 넘어가려면 ▶▶를 눌러주세요.";
  els.loadingHint.classList.add("visible");
}
els.audio.addEventListener("loadstart", showLoadingHint);
els.audio.addEventListener("canplay", hideLoadingHint);
els.audio.addEventListener("playing", hideLoadingHint);
els.audio.addEventListener("error", () => {
  hideLoadingHint();
  showPlaybackError();
});

els.audio.addEventListener("ended", () => {
  if (repeatMode === "one") {
    els.audio.currentTime = 0;
    els.audio.play().catch(() => {});
  } else {
    next();
  }
});
els.audio.addEventListener("play", () => {
  updatePlayIcon();
  updateEqualizer();
  syncShadowAudio();
  if ("mediaSession" in navigator) navigator.mediaSession.playbackState = "playing";
});
els.audio.addEventListener("pause", () => {
  updatePlayIcon();
  updateEqualizer();
  if (shadowAudio) shadowAudio.pause();
  if ("mediaSession" in navigator) navigator.mediaSession.playbackState = "paused";
});

// 화면이 꺼지거나 앱이 백그라운드로 가도 실제 재생(els.audio)은 평범한 <audio> 그대로라
// 끊기지 않는다. 분석용 그림자 audio만 배터리/네트워크 절약을 위해 숨겨졌을 때 멈췄다가,
// 다시 보이면 재생 위치를 맞춰 이어 붙인다.
document.addEventListener("visibilitychange", () => {
  if (document.hidden) {
    if (shadowAudio) shadowAudio.pause();
  } else {
    if (audioCtx && audioCtx.state === "suspended") audioCtx.resume();
    syncShadowAudio();
  }
});

// ---- Media Session API: 잠금화면/제어센터에 곡 정보와 재생 컨트롤을 노출 ----
function updateMediaSessionMetadata(song) {
  if (!("mediaSession" in navigator)) return;
  navigator.mediaSession.metadata = new MediaMetadata({
    title: song.title || "cnation CCM",
    artist: song.creator || "cnation",
    album: "cnation CCM",
    artwork: song.imageUrl ? [{ src: song.imageUrl, sizes: "512x512", type: "image/jpeg" }] : []
  });
}
if ("mediaSession" in navigator) {
  navigator.mediaSession.setActionHandler("play", () => play());
  navigator.mediaSession.setActionHandler("pause", () => pause());
  navigator.mediaSession.setActionHandler("previoustrack", () => prev());
  navigator.mediaSession.setActionHandler("nexttrack", () => next());
  navigator.mediaSession.setActionHandler("seekto", (details) => {
    if (details.seekTime == null || !Number.isFinite(els.audio.duration)) return;
    els.audio.currentTime = details.seekTime;
    if (shadowAudio) shadowAudio.currentTime = details.seekTime;
  });
}

els.btnPrev.addEventListener("click", () => { playClick(); prev(); });
els.btnNext.addEventListener("click", () => { playClick(); next(); });
els.btnPlay.addEventListener("click", () => { playClick(); togglePlay(); });
els.btnMenu.addEventListener("click", () => { playClick(); toggleMenu(); });

const pressButtons = [els.btnPrev, els.btnPlay, els.btnNext, els.btnMenu];
pressButtons.forEach((btn) => {
  btn.addEventListener("pointerdown", () => btn.classList.add("is-pressed"));
});
function releaseAllPressed() {
  pressButtons.forEach((btn) => btn.classList.remove("is-pressed"));
}
window.addEventListener("pointerup", releaseAllPressed);
window.addEventListener("pointercancel", releaseAllPressed);

[els.sortNewBtn, els.sortOldBtn, els.sortShuffleBtn].forEach((btn) => {
  btn.addEventListener("click", () => {
    playClick();
    const mode = btn.dataset.sort;
    if (mode === sortMode && mode !== "shuffle") return;
    rebuildQueue(mode);
    writeStoredMode(STORAGE_KEY_SORT, sortMode);
    updateSortChips();
    renderLibrary();
    if (queuePos >= 0) {
      const song = songsById.get(queue[queuePos]);
      els.npIndex.textContent = `${String(queuePos + 1).padStart(2, "0")} / ${queue.length} · ${SORT_LABELS[sortMode]}`;
    }
  });
});

els.repeatBtn.addEventListener("click", () => {
  playClick();
  repeatMode = repeatMode === "all" ? "one" : "all";
  writeStoredMode(STORAGE_KEY_REPEAT, repeatMode);
  updateRepeatButton();
});

// ---- Firestore에서 전체 곡(메타데이터만) 로드 ----
// 곡은 항상 등록되어 있다는 전제이므로, 빈 결과/에러는 "곡이 없다"가 아니라
// "아직 서버 응답을 못 받은 상태"로 보고 성공할 때까지 계속 시도한다(fetchPatiently 참고 — 진행 중인 요청은 버리지 않음).
// 마지막으로 받은 목록이 기기에 저장돼 있으면 서버 응답 전에 바로 감상을 시작할 수 있게 한다.
// 안내는 5초 → 10초 → 20초 ... 로 점점 간격을 늘려가며 다시 묻는다(저장된 목록이 없을 때만).
const PROMPT_START_MS = 5000;    // 첫 안내까지
const PROMPT_MAX_MS = 60000;     // 안내 간격의 상한
const SONGS_CACHE_KEY = "ccmPlayer.songsCache";

let loadToken = 0;
let slowLoadTimer = null;
let nextPromptDelay = PROMPT_START_MS;

function armSlowLoadTimer(myToken, delay) {
  clearTimeout(slowLoadTimer);
  slowLoadTimer = setTimeout(() => {
    if (myToken === loadToken) showStandbyRetryPrompt();
  }, delay);
}
function showStandbyRetryPrompt() {
  els.standbyRetry.classList.remove("hidden");
  els.standbyHint.classList.add("hidden");
}
function hideStandbyRetryPrompt() {
  els.standbyRetry.classList.add("hidden");
  els.standbyHint.classList.remove("hidden");
  clearTimeout(slowLoadTimer);
}

function applySongs(songs) {
  const sameIds = allSongs.length === songs.length && songs.every((s) => songsById.has(s.id));
  allSongs = songs;
  songsById = new Map(allSongs.map((s) => [s.id, s]));
  // 곡 구성이 그대로면 재생 순서(특히 랜덤 순서)를 흔들지 않는다.
  if (!sameIds || queue.length === 0) rebuildQueue(sortMode);
  updateSortChips();
  updateRepeatButton();
  if (libraryOpen) renderLibrary();
  els.standbySub.textContent = `${allSongs.length}곡 · 감상 준비완료`;
  probeCorsSupport(allSongs[0]?.mp3Url);
}

async function loadSongs() {
  const myToken = ++loadToken;
  hideStandbyRetryPrompt();

  const cached = readCache(SONGS_CACHE_KEY);
  if (cached) {
    applySongs(cached); // 저장된 목록으로 바로 시작, 최신 목록은 뒤에서 받아와 조용히 반영
  } else {
    els.standbySub.textContent = "곡을 불러오는 중…";
    nextPromptDelay = PROMPT_START_MS;
    armSlowLoadTimer(myToken, nextPromptDelay);
  }

  const snapshot = await fetchPatiently(async () => {
    const snap = await getDocs(collection(db, collectionName));
    return snap.empty ? null : snap;
  }, () => myToken === loadToken);

  if (!snapshot || myToken !== loadToken) return; // 취소되었거나 새 요청으로 대체됨

  hideStandbyRetryPrompt();
  // 성가대 연습앱 전용곡(type: "성가대 커버")은 감상 목록에서 제외
  const songs = snapshot.docs.map(toPlainSong).filter(isPublicSong);
  writeCache(SONGS_CACHE_KEY, songs);
  applySongs(songs);
}

els.retryWaitBtn.addEventListener("click", () => {
  els.standbyRetry.classList.add("hidden");
  els.standbyHint.classList.remove("hidden");
  nextPromptDelay = Math.min(nextPromptDelay * 2, PROMPT_MAX_MS); // 5 → 10 → 20 → 40 → 60초...
  armSlowLoadTimer(loadToken, nextPromptDelay);
});
els.retryCancelBtn.addEventListener("click", () => {
  hideStandbyRetryPrompt();
  loadToken++; // 시도 중단
  els.standbySub.textContent = "곡을 불러오지 못했습니다. 새로고침해주세요.";
});

setScreenState("standby");
tickRealEqualizer();
loadSongs();
