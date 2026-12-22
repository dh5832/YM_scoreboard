// team-score-sync.js
import { initializeApp } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js";
import {
  getAuth,
  signInWithEmailAndPassword,
  signInAnonymously,
  signOut,
  onAuthStateChanged
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js";
import {
  getDatabase,
  ref,
  get,
  set,
  update,
  push,
  remove,
  onValue,
  runTransaction
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-database.js";

// 1. Firebase 콘솔에서 발급받은 설정값으로 교체하세요.
export const FIREBASE_CONFIG = {
  apiKey: "AIzaSyDTSlsQwI1mt-kHWre5rdkkR7jZoKk7q5Y",
  authDomain: "ymscoreboard-788d4.firebaseapp.com",
  databaseURL: "https://ymscoreboard-788d4-default-rtdb.asia-southeast1.firebasedatabase.app",
  projectId: "ymscoreboard-788d4",
  storageBucket: "ymscoreboard-788d4.firebasestorage.app",
  messagingSenderId: "537700704278",
  appId: "1:537700704278:web:49e2c9140783a871619537",
  measurementId: "G-YHJ80NZVW5"
};

export const TEAM_ORDER = ["redJ", "blueJ", "greenJ", "redT", "blueT", "greenT"];

export const TEAM_META = {
  redJ:   { id: "redJ",   group: "J", label: "레드 J", color: "#dc3545" },
  blueJ:  { id: "blueJ",  group: "J", label: "블루 J", color: "#0d6efd" },
  greenJ: { id: "greenJ", group: "J", label: "그린 J", color: "#198754" },
  redT:   { id: "redT",   group: "T", label: "레드 T", color: "#dc3545" },
  blueT:  { id: "blueT",  group: "T", label: "블루 T", color: "#0d6efd" },
  greenT: { id: "greenT", group: "T", label: "그린 T", color: "#198754" }
};

export const DEFAULT_CATEGORIES = [
  { id: "cat_0", order: 0, name: "출석",     step: 100, isDefault: true },
  { id: "cat_1", order: 1, name: "단복착용", step: 100, isDefault: true },
  { id: "cat_2", order: 2, name: "핸드북",   step: 200, isDefault: true },
  { id: "cat_3", order: 3, name: "암송",     step: 200, isDefault: true },
  { id: "cat_4", order: 4, name: "성경읽기", step: 300, isDefault: true },
  { id: "cat_5", order: 5, name: "인터렉션", step: 200, isDefault: true },
  { id: "cat_6", order: 6, name: "추가점수", step: 100, isDefault: true }
];

function generateSecretToken() {
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * 개별 팀(예: 레드 J) 점수 기록·조회·취소 클래스
 */
export class TeamScore {
  constructor(meta, manager) {
    this.id = meta.id;
    this.group = meta.group;
    this.label = meta.label;
    this.color = meta.color;
    this.manager = manager;
    this.scores = {}; // { cat_0: 400, ... }
    this.logs = [];
  }

  getCategoryScore(catId) {
    return Number(this.scores?.[catId] || 0);
  }

  get totalScore() {
    return this.manager.categoriesMeta.reduce(
      (sum, cat) => sum + this.getCategoryScore(cat.id),
      0
    );
  }

  // 본인 팀 셀만 트랜잭션으로 안전하게 증감 (다른 팀 경로 접근 불가)
  async addPoints(catId, delta, recorder = "담당자") {
    const numDelta = Number(delta);
    if (Number.isNaN(numDelta) || numDelta === 0) {
      throw new Error("0이 아닌 점수를 입력하세요.");
    }
    const cat = this.manager.categoriesMeta.find((c) => c.id === catId);
    if (!cat) throw new Error("존재하지 않는 항목입니다.");

    const scoreRef = ref(this.manager.db, `${this.manager.base}/live/teamScores/${this.id}/${catId}`);
    let applied = 0;

    await runTransaction(scoreRef, (currentVal) => {
      const before = Number(currentVal || 0);
      const after = Math.max(0, before + numDelta);
      applied = after - before;
      return after;
    });

    if (applied !== 0) {
      await push(ref(this.manager.db, `${this.manager.base}/live/logs/${this.id}`), {
        catId,
        categoryName: cat.name,
        delta: applied,
        recorder: String(recorder || "담당자").trim().slice(0, 20),
        createdAt: Date.now()
      });
    }
    return applied;
  }

  async undoLog(logId) {
    const target = this.logs.find((l) => l.id === logId);
    if (!target) throw new Error("취소할 기록을 찾을 수 없습니다.");

    const scoreRef = ref(this.manager.db, `${this.manager.base}/live/teamScores/${this.id}/${target.catId}`);
    await runTransaction(scoreRef, (currentVal) =>
      Math.max(0, Number(currentVal || 0) - Number(target.delta))
    );
    await remove(ref(this.manager.db, `${this.manager.base}/live/logs/${this.id}/${logId}`));
  }
}

/**
 * 전체 점수표 인증·비공개 토큰·실시간 동기화 관리 클래스
 */
export class TeamScoreSyncManager {
  constructor(base = "ym_scoreboard") {
    const app = initializeApp(FIREBASE_CONFIG);
    this.auth = getAuth(app);
    this.db = getDatabase(app);
    this.base = base;

    this.categoriesMeta = [];
    this.interaction = { red: 0, blue: 0, green: 0 };
    this.teams = new Map();
    TEAM_ORDER.forEach((id) => {
      this.teams.set(id, new TeamScore(TEAM_META[id], this));
    });
  }

  getTeam(teamId) {
    return this.teams.get(teamId) || null;
  }

  getAllTeams() {
    return TEAM_ORDER.map((id) => this.teams.get(id));
  }

  // ==================== 관리자(PC 전체 점수판) 전용 ====================
  onAdminAuthChange(callback) {
    return onAuthStateChanged(this.auth, async (user) => {
      if (!user || user.isAnonymous) return callback(false, null);
      const adminSnap = await get(ref(this.db, `${this.base}/admins/${user.uid}`));
      callback(adminSnap.val() === true, user);
    });
  }

  async signInAdmin(email, password) {
    const cred = await signInWithEmailAndPassword(this.auth, email.trim(), password);
    const adminSnap = await get(ref(this.db, `${this.base}/admins/${cred.user.uid}`));
    if (adminSnap.val() !== true) {
      await signOut(this.auth);
      throw new Error("관리자 권한이 없는 계정입니다.");
    }
    return cred.user;
  }

  async signOutAdmin() {
    await signOut(this.auth);
  }

  // 최초 실행 시 기본 항목 및 팀별 비공개 토큰 자동 생성
  async ensureAdminInitialized() {
    const metaSnap = await get(ref(this.db, `${this.base}/live/categoriesMeta`));
    if (!metaSnap.exists()) {
      const updates = {};
      DEFAULT_CATEGORIES.forEach((c) => {
        updates[`${this.base}/live/categoriesMeta/${c.id}`] = {
          order: c.order,
          name: c.name,
          step: c.step,
          isDefault: true
        };
        TEAM_ORDER.forEach((teamId) => {
          updates[`${this.base}/live/teamScores/${teamId}/${c.id}`] = 0;
        });
      });
      updates[`${this.base}/live/interaction`] = { red: 0, blue: 0, green: 0 };
      await update(ref(this.db), updates);
    }

    const tokenSnap = await get(ref(this.db, `${this.base}/teamTokenByTeam`));
    const existing = tokenSnap.val() || {};
    const tokenUpdates = {};
    let needUpdate = false;

    TEAM_ORDER.forEach((teamId) => {
      if (!existing[teamId]) {
        const tok = generateSecretToken();
        tokenUpdates[`${this.base}/teamTokenByTeam/${teamId}`] = tok;
        tokenUpdates[`${this.base}/teamTokens/${tok}`] = teamId;
        needUpdate = true;
      }
    });
    if (needUpdate) await update(ref(this.db), tokenUpdates);
  }

  // 숨김 모달용 팀별 비밀 링크 목록 반환 (#k=토큰)
  async getSecretTeamLinks() {
    const snap = await get(ref(this.db, `${this.base}/teamTokenByTeam`));
    const map = snap.val() || {};
    const baseDir = window.location.href.replace(/[^/]*(\?.*|#.*)?$/, "");
    return TEAM_ORDER.map((id) => ({
      id,
      label: TEAM_META[id].label,
      color: TEAM_META[id].color,
      url: `${baseDir}mobile.html#k=${map[id] || ""}`
    }));
  }

  // 특정 팀 또는 전체 팀 링크 즉시 폐기 및 재발급
  async rotateTeamToken(targetTeamId = null) {
    const snap = await get(ref(this.db, `${this.base}/teamTokenByTeam`));
    const current = snap.val() || {};
    const targets = targetTeamId ? [targetTeamId] : TEAM_ORDER;
    const updates = {};

    targets.forEach((teamId) => {
      const oldToken = current[teamId];
      if (oldToken) updates[`${this.base}/teamTokens/${oldToken}`] = null; // 기존 토큰 즉시 삭제
      const newToken = generateSecretToken();
      updates[`${this.base}/teamTokenByTeam/${teamId}`] = newToken;
      updates[`${this.base}/teamTokens/${newToken}`] = teamId;
    });

    await update(ref(this.db), updates);
  }

  // 기존 dongju-scoreboard v2 JSON 구조로 변환
  toV2CurrentArray() {
    return this.categoriesMeta.map((cat) => {
      const scores = {};
      TEAM_ORDER.forEach((teamId) => {
        scores[teamId] = this.teams.get(teamId).getCategoryScore(cat.id);
      });
      return {
        name: cat.name,
        isDefault: Boolean(cat.isDefault),
        scores
      };
    });
  }

  // PC 전체 점수판에서 직접 수정·초기화·복원한 데이터를 Firebase에 원자적 반영
  async pushV2CurrentArray(v2Array, interactionObj = null) {
    const metaPayload = {};
    const teamScoresPayload = {};
    TEAM_ORDER.forEach((t) => (teamScoresPayload[t] = {}));

    v2Array.forEach((row, idx) => {
      const existing = this.categoriesMeta.find((c) => c.name === row.name);
      const def = DEFAULT_CATEGORIES.find((d) => d.name === row.name);
      const catId = existing?.id || def?.id || `cat_custom_${idx}`;

      metaPayload[catId] = {
        order: idx,
        name: row.name,
        step: existing?.step || def?.step || 100,
        isDefault: Boolean(row.isDefault)
      };

      TEAM_ORDER.forEach((teamId) => {
        teamScoresPayload[teamId][catId] = Math.max(0, Number(row.scores?.[teamId] || 0));
      });
    });

    const updates = {
      [`${this.base}/live/categoriesMeta`]: metaPayload,
      [`${this.base}/live/teamScores`]: teamScoresPayload
    };
    if (interactionObj) {
      updates[`${this.base}/live/interaction`] = {
        red: Number(interactionObj.red || 0),
        blue: Number(interactionObj.blue || 0),
        green: Number(interactionObj.green || 0)
      };
    }
    await update(ref(this.db), updates);
  }

  subscribeAdmin(onUpdate) {
    return onValue(ref(this.db, `${this.base}/live`), (snapshot) => {
      const live = snapshot.val() || {};
      const rawMeta = live.categoriesMeta || {};
      this.categoriesMeta = Object.entries(rawMeta)
        .map(([id, v]) => ({ id, ...v }))
        .sort((a, b) => Number(a.order ?? 999) - Number(b.order ?? 999));

      const rawScores = live.teamScores || {};
      const rawLogs = live.logs || {};
      TEAM_ORDER.forEach((teamId) => {
        const team = this.teams.get(teamId);
        team.scores = rawScores[teamId] || {};
        team.logs = Object.entries(rawLogs[teamId] || {})
          .map(([id, v]) => ({ id, ...v }))
          .sort((a, b) => b.createdAt - a.createdAt);
      });

      this.interaction = {
        red: Number(live.interaction?.red || 0),
        blue: Number(live.interaction?.blue || 0),
        green: Number(live.interaction?.green || 0)
      };

      onUpdate({
        v2Current: this.toV2CurrentArray(),
        interaction: this.interaction,
        teams: this.getAllTeams()
      });
    });
  }

  // ==================== 모바일 담당자 전용 ====================
  async authenticateMobileToken(token) {
    if (!token || !/^[a-f0-9]{16,64}$/i.test(token)) {
      throw new Error("유효한 팀 링크가 필요합니다.");
    }

    // 관리자 세션이 남아있지 않다면 익명 인증으로 고유 UID 발급
    if (!this.auth.currentUser) {
      await signInAnonymously(this.auth);
    }
    const uid = this.auth.currentUser.uid;

    // 알고 있는 정확히 그 토큰 1건만 검증 (전체 목록 조회는 DB 규칙으로 차단됨)
    const tokenSnap = await get(ref(this.db, `${this.base}/teamTokens/${token}`));
    const teamId = tokenSnap.val();
    if (!teamId || !TEAM_META[teamId]) {
      throw new Error("만료되었거나 유효하지 않은 링크입니다.");
    }

    // 서버 보안 규칙이 검증하는 세션 등록 (본인 팀 외 타 경로 읽기/쓰기 전면 차단)
    await set(ref(this.db, `${this.base}/sessions/${uid}`), {
      teamId,
      token,
      connectedAt: Date.now()
    });

    return this.teams.get(teamId);
  }

  // 본인 팀 경로만 구독 + 관리자가 토큰 폐기 시 즉시 세션 강제 종료
  subscribeTeam(teamId, token, onUpdate, onRevoked) {
    const team = this.teams.get(teamId);
    const unsubs = [];

    unsubs.push(
      onValue(ref(this.db, `${this.base}/teamTokens/${token}`), (snap) => {
        if (snap.val() !== teamId) {
          unsubs.forEach((fn) => fn());
          onRevoked();
        }
      })
    );

    unsubs.push(
      onValue(ref(this.db, `${this.base}/live/categoriesMeta`), (snap) => {
        const raw = snap.val() || {};
        this.categoriesMeta = Object.entries(raw)
          .map(([id, v]) => ({ id, ...v }))
          .sort((a, b) => Number(a.order ?? 999) - Number(b.order ?? 999));
        onUpdate(team, this.categoriesMeta);
      })
    );

    unsubs.push(
      onValue(ref(this.db, `${this.base}/live/teamScores/${teamId}`), (snap) => {
        team.scores = snap.val() || {};
        onUpdate(team, this.categoriesMeta);
      })
    );

    unsubs.push(
      onValue(ref(this.db, `${this.base}/live/logs/${teamId}`), (snap) => {
        const raw = snap.val() || {};
        team.logs = Object.entries(raw)
          .map(([id, v]) => ({ id, ...v }))
          .sort((a, b) => b.createdAt - a.createdAt);
        onUpdate(team, this.categoriesMeta);
      })
    );

    return () => unsubs.forEach((fn) => fn());
  }
}
