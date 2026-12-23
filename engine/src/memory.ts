// Workflow memory: SQLite (node:sqlite, no native deps) in ~/.openvelocity/openvelocity.db
import { config } from "./config.ts";
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export class Memory {
  db: DatabaseSync;
  constructor(file = path.join(os.homedir(), ".openvelocity", "openvelocity.db")) {
    if (file !== ":memory:") fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(file);
    if (file !== ":memory:") try { fs.chmodSync(file, 0o600); } catch { /* ignore */ }
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS runs (id TEXT PRIMARY KEY, request TEXT, graph TEXT, outcome TEXT,
        total_ms REAL, model_calls INTEGER, tokens INTEGER, planner TEXT, created_at INTEGER);
      CREATE TABLE IF NOT EXISTS lessons (id INTEGER PRIMARY KEY AUTOINCREMENT, app TEXT NOT NULL, text TEXT NOT NULL,
        score REAL NOT NULL DEFAULT 1, uses INTEGER NOT NULL DEFAULT 0, created_at INTEGER, last_used_at INTEGER, UNIQUE(app, text));
    `);
    this.db.exec("CREATE TABLE IF NOT EXISTS models (id TEXT PRIMARY KEY, data TEXT NOT NULL)");
    // 'model': what helps one model, only ever given to that one (app holds its id). 'user': a fact about the user, for every task. 'lesson': how something is done, for tasks it fits.
    if (!this.db.prepare("PRAGMA table_info(lessons)").all().some((c: any) => c.name === "kind")) this.db.exec("ALTER TABLE lessons ADD COLUMN kind TEXT NOT NULL DEFAULT 'lesson'");
  }
  get(key: string): string | undefined {
    return (this.db.prepare("SELECT value FROM settings WHERE key=?").get(key) as any)?.value;
  }
  set(key: string, value: string): void {
    this.db.prepare("INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(key, value);
  }
  saveRun(r: { id: string; request: string; graph: unknown; outcome: string; total_ms: number; model_calls: number; tokens: number; planner: string }): void {
    this.db.prepare("INSERT INTO runs VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET graph=excluded.graph, outcome=excluded.outcome, total_ms=excluded.total_ms, model_calls=excluded.model_calls, tokens=excluded.tokens, planner=excluded.planner")
      .run(r.id, r.request, JSON.stringify(r.graph), r.outcome, r.total_ms, r.model_calls, r.tokens, r.planner, Date.now());
  }
  // ---- Lessons: what the agent figured out (by research or after a failure), reused next time.
  /** Returns whether it is new. */
  addLesson(app: string, text: string, kind: "lesson" | "user" | "model" = "lesson"): boolean {
    const t = text.trim().replace(/\s+/g, " ").slice(0, 400);
    if (t.length < (kind === "user" ? 3 : 12)) return false;
    const known = this.db.prepare("SELECT id FROM lessons WHERE app=? AND text=?").get(app || "", t);
    this.db.prepare("INSERT INTO lessons(app,text,created_at,kind) VALUES(?,?,?,?) ON CONFLICT(app,text) DO UPDATE SET score=score+0.5").run(app || "", t, Date.now(), kind);
    return !known;
  }
  /** What helps this model, the most proven first. Few and short, or they would slow it down. */
  modelRules(model: string, limit = config.rulesPerModel): { id: number; text: string }[] {
    return this.db.prepare("SELECT id, text FROM lessons WHERE kind='model' AND app=? AND score > 0 ORDER BY score DESC, id DESC LIMIT ?").all(model, limit) as any[];
  }
  model(id: string): string | undefined { return (this.db.prepare("SELECT data FROM models WHERE id=?").get(id) as any)?.data; }
  setModel(id: string, data: string): void { this.db.prepare("INSERT INTO models(id,data) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data").run(id, data); }
  /** What is known about the user, newest first. */
  aboutUser(limit = config.factsAboutUser): string[] {
    return this.db.prepare("SELECT text FROM lessons WHERE kind='user' ORDER BY id DESC LIMIT ?").all(limit).map((r: any) => r.text);
  }
  /** Newest lesson id: marks what was already known when a task starts (clock ties can't confuse it). */
  lastLessonId(): number {
    return (this.db.prepare("SELECT MAX(id) AS id FROM lessons").get() as any)?.id ?? 0;
  }
  /** Browser windows often name the web app in a separate part of the title.
   * Match the full name, never just a shared word like "Google". */
  relevantLessons(app: string, request: string, limit = 8, maxId = Infinity, title = ""): { id: number; app: string; text: string }[] {
    const words = new Set(tokens(request));
    const sites = new Set(title.toLowerCase().split(/\s+[-–—|·]\s+/).map(s => s.trim()).filter(Boolean));
    const rows = (this.db.prepare("SELECT id, app, text, score FROM lessons WHERE score > 0 AND kind='lesson'").all() as any[]).filter((r) => r.id <= maxId);
    return rows.map((r) => {
      const overlap = new Set(tokens(`${r.app} ${r.text}`).filter((w) => words.has(w))).size;
      const sameApp = app && r.app && r.app.toLowerCase() === app.toLowerCase() ? 3 : 0;
      const site = sites.has(r.app.trim().toLowerCase()) && !sameApp;
      return { r, rank: overlap || site ? (site ? 3 : sameApp) + overlap + Math.min(r.score, 5) * 0.3 : 0 };
    }).filter((x) => x.rank >= 1.5).sort((a, b) => b.rank - a.rank).slice(0, limit).map(({ r }) => ({ id: r.id, app: r.app, text: r.text }));
  }
  /** Lessons used in a task that worked gain trust; in a task that failed they lose it (and drop out at 0). */
  markLessons(ids: number[], ok: boolean): void {
    const st = this.db.prepare(`UPDATE lessons SET uses=uses+1, last_used_at=?, score=score${ok ? "+1" : "-1"} WHERE id=?`);
    for (const id of ids) st.run(Date.now(), id);
    this.db.prepare("DELETE FROM lessons WHERE score <= ?").run(config.lessonDropScore);
  }
  lessons(): any[] { return this.db.prepare("SELECT id, app, text, kind, score, uses, created_at, last_used_at FROM lessons ORDER BY app COLLATE NOCASE, score DESC, created_at DESC").all(); }
  editLesson(id: number, text: string): void {
    const t = text.trim().replace(/\s+/g, " ").slice(0, 400);
    if (t) this.db.prepare("UPDATE lessons SET text=? WHERE id=?").run(t, id);
  }
  deleteLesson(id: number): void { this.db.prepare("DELETE FROM lessons WHERE id=?").run(id); }

  getRun(id: string): any {
    return this.db.prepare("SELECT * FROM runs WHERE id=?").get(id);
  }
  /** The latest tasks with their conversations, newest first. */
  recentRuns(since: number, limit: number): any[] {
    return this.db.prepare("SELECT id,request,outcome,graph,created_at FROM runs WHERE created_at > ? ORDER BY created_at DESC LIMIT ?").all(since, limit);
  }
  runs(limit = 50): any[] {
    return this.db.prepare("SELECT id,request,outcome,total_ms,model_calls,tokens,planner,created_at FROM runs ORDER BY created_at DESC LIMIT ?").all(limit);
  }
}

/** Lower-case word tokens (3+ letters) for loose matching; no language-specific lists. */
function tokens(t: string): string[] {
  return (t.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? []);
}
