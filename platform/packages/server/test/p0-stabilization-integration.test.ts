import { afterEach, describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { createTestApp, apiClient, provisionUser, type TestApp } from "./helpers.js";
import { migrate } from "../src/db/migrations/runner.js";
import { p1TaskDecouple } from "../src/db/migrations/steps/2026-12-03-p1-task-decouple.js";
import {recordCapabilityEvent} from "../src/services/qa-capability-events.js";
import { QaTaskRunRegistry } from "../src/services/qa-task-run-registry.js";
import type { KnowledgeDb } from "../src/services/qa-project-knowledge.js";

function legacyDb() {
  const db = new DatabaseSync(":memory:");
  db.exec(`PRAGMA foreign_keys=ON;
    CREATE TABLE projects(project_id TEXT PRIMARY KEY);
    INSERT INTO projects VALUES('p');
    CREATE TABLE qa_tasks(task_id TEXT PRIMARY KEY,project_id TEXT NOT NULL REFERENCES projects(project_id),session_id TEXT NOT NULL,env TEXT NOT NULL DEFAULT '',title TEXT NOT NULL DEFAULT '',status TEXT NOT NULL DEFAULT 'active',owner_user_id TEXT,scope_json TEXT NOT NULL DEFAULT '{}',sut_version TEXT,context_snapshot_id TEXT,origin TEXT NOT NULL DEFAULT 'created',created_at TEXT NOT NULL,created_by TEXT NOT NULL,updated_at TEXT NOT NULL);
    CREATE UNIQUE INDEX idx_qa_tasks_session ON qa_tasks(session_id);
    INSERT INTO qa_tasks(task_id,project_id,session_id,created_at,created_by,updated_at) VALUES('t','p','s','now','alice','now');
    CREATE TABLE child_runs(run_id TEXT PRIMARY KEY,task_id TEXT NOT NULL REFERENCES qa_tasks(task_id) ON DELETE CASCADE);
    INSERT INTO child_runs VALUES('run-preserve','t');
    CREATE TABLE sessions(session_id TEXT PRIMARY KEY,project_id TEXT NOT NULL);
    INSERT INTO sessions VALUES('s','p'),('s2','p');`);
  return db;
}

describe("P1 safe upgrade and session links", () => {
  it("preserves dependent runs with FK enforcement and resolves secondary sessions to the same task", () => {
    const db=legacyDb();
    try {
      migrate(db,[p1TaskDecouple]);
      expect(db.prepare("SELECT * FROM child_runs").all()).toHaveLength(1);
      expect(db.prepare("PRAGMA foreign_key_check").all()).toHaveLength(0);
      expect(db.prepare("PRAGMA foreign_keys").get()).toMatchObject({foreign_keys:1});
      const registry=new QaTaskRunRegistry(db as unknown as KnowledgeDb);
      registry.attachSession('t','s2','alice');
      expect(registry.ensureTask({projectId:'p',sessionId:'s2',userId:'alice'}).taskId).toBe('t');
      registry.updateTask('p','s2',{title:'Updated via secondary session'},'alice');
      expect(registry.taskById('t')?.title).toBe('Updated via secondary session');
      registry.detachSession('t','s','alice');
      expect(registry.task('p','s')).toBeNull();
      expect(registry.listTaskSessions('t')).toEqual(['s2']);
      expect(() => db.prepare("INSERT INTO qa_task_sessions VALUES('other','s2','now','alice')").run()).toThrow();
    } finally {db.close();}
  });
  it("rolls back a failed rebuild and restores FK enforcement", () => {
    const db=legacyDb();
    try {
      expect(() => migrate(db,[{...p1TaskDecouple,up(connection){p1TaskDecouple.up(connection);throw Error('injected');}}])).toThrow(/injected/);
      expect(db.prepare("SELECT * FROM child_runs").all()).toHaveLength(1);
      expect(db.prepare("SELECT name FROM pragma_table_info('qa_tasks') WHERE name='flow'").get()).toBeUndefined();
      expect(db.prepare("PRAGMA foreign_keys").get()).toMatchObject({foreign_keys:1});
    } finally {db.close();}
  });
});

describe("global task HTTP authorization", () => {
  let app:TestApp;
  afterEach(async()=>{await app?.cleanup();});
  it("isolates unassigned tasks and denies another account reads, attach and assignment",async()=>{
    app=await createTestApp();
    const alice=apiClient(app.app,(await provisionUser(app.app,'p0_alice')).cookie);
    const bob=apiClient(app.app,(await provisionUser(app.app,'p0_bob')).cookie);
    const created=await alice.post('/api/qa/tasks',{title:'Alice private task'});
    expect(created.status).toBe(201);
    const {task}=await created.json() as {task:{taskId:string}};
    expect((await (await bob.get('/api/qa/tasks')).json() as {tasks:unknown[]}).tasks).toEqual([]);
    for(const suffix of ['', '/sessions']) expect([403,404]).toContain((await bob.get(`/api/qa/tasks/${task.taskId}${suffix}`)).status);
    expect([403,404]).toContain((await bob.post(`/api/qa/tasks/${task.taskId}/sessions`,{sessionId:'s'})).status);
    expect([403,404]).toContain((await bob.post(`/api/qa/tasks/${task.taskId}/assign`,{projectId:'bob-project'})).status);
    expect((await (await alice.get('/api/qa/tasks')).json() as {tasks:unknown[]}).tasks).toHaveLength(1);
    expect((await apiClient(app.app).get('/api/qa/tasks')).status).toBe(401);
  });
  it("returns notification contract fields and rejects cross-project receipts",async()=>{
    app=await createTestApp();
    const alice=apiClient(app.app,(await provisionUser(app.app,'p0_alice')).cookie);
    const bob=apiClient(app.app,(await provisionUser(app.app,'p0_bob')).cookie);
    for(const [client,projectId] of [[alice,'p0_alice-private'],[bob,'p0_bob-private']] as const)
      expect((await client.post('/api/projects',{projectId})).status).toBe(201);
    const event=recordCapabilityEvent(app.deps.db,{eventType:'skill',projectId:'p0_alice-private',capabilityId:'skill',summary:'changed',changedBy:'p0_alice'});
    const a='/api/projects/p0_alice-private/agents/qa/capability-events';
    const b='/api/projects/p0_bob-private/agents/qa/capability-events';
    const response=await alice.get(a);expect(response.status).toBe(200);
    expect((await response.json() as {events:unknown[]}).events).toContainEqual(expect.objectContaining({eventId:event.event_id,summary:'changed'}));
    expect((await bob.post(`${b}/${event.event_id}/received`,{})).status).toBe(404);
    expect((await bob.get(`${b}/${event.event_id}/receipts`)).status).toBe(404);
    expect((await alice.get(`${a}/${event.event_id}/receipts`)).status).toBe(200);
  });
  it("filters inaccessible project tasks and rejects attaching another project's session",async()=>{
    app=await createTestApp();
    const alice=apiClient(app.app,(await provisionUser(app.app,'p0_alice')).cookie);
    const bob=apiClient(app.app,(await provisionUser(app.app,'p0_bob')).cookie);
    expect((await alice.post('/api/projects',{projectId:'p0_alice-private'})).status).toBe(201);
    expect((await bob.post('/api/projects',{projectId:'p0_bob-private'})).status).toBe(201);
    expect((await alice.post('/api/qa/tasks',{title:'Project task',projectId:'p0_alice-private'})).status).toBe(201);
    expect((await (await bob.get('/api/qa/tasks')).json() as {tasks:unknown[]}).tasks).toEqual([]);
    const {task}=await (await alice.post('/api/qa/tasks',{title:'Unassigned'})).json() as {task:{taskId:string}};
    app.deps.db.prepare("INSERT INTO sessions(session_id,project_id,agent_id,provider,model_id,workspace,created_at) VALUES('bob-secret-session','p0_bob-private','test_agent','test','test','',?)").run(new Date().toISOString());
    expect([403,404]).toContain((await alice.post(`/api/qa/tasks/${task.taskId}/sessions`,{sessionId:'bob-secret-session'})).status);
  });
});
