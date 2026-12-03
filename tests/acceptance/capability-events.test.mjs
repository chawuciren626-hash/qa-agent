import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { capabilityEvents } from '../../platform/packages/server/src/db/migrations/steps/2026-12-02-capability-events.ts';
import {
  CAPABILITY_EVENT_TYPES, recordCapabilityEvent, publishCapabilityEvent,
  listCapabilityEvents, markCapabilityEventReceived, capabilityEventReceiptSummary,
} from '../../platform/packages/server/src/services/qa-capability-events.ts';

/**
 * P0-4 通知链验收：能力变更事件（capability_changed）。
 *
 * 要守住的四条底线：
 * 1. **先落库再推送**——事件是 append-only 事实：没人在线也不会消失；
 * 2. **事件是事实不是命令**——summary 只写"什么变了"，不带"请重载"式的指令；
 * 3. **离线补齐**——游标拉取：可见性口径（本项目+全局 / 未指定项目仅全局）是
 *    服务层口径，不靠每个调用方记得加过滤；
 * 4. **回执答"到底多少人看到了"**——首次到达为准（重复不覆盖），摘要可数。
 */

const makeDb = () => {
  const root = mkdtempSync(join(tmpdir(), 'qa-capability-'));
  const db = new DatabaseSync(join(root, 'web.db'));
  capabilityEvents.up(db);       // 迁移建表（幂等：重复执行不炸）
  return { db, root };
};

test('迁移幂等 + 事件落库：append-only，id 是拉取游标键', () => {
  const { db, root } = makeDb();
  try {
    capabilityEvents.up(db);    // 二次执行：CREATE IF NOT EXISTS 不炸
    const row = recordCapabilityEvent(db, {
      eventType: 'agent_config', scope: 'project', projectId: 'proj-a', agentId: 'qa-main',
      capabilityId: 'qa-main', summary: 'Agent qa-main 配置已更新（config）', changedBy: 'human:admin',
    });
    assert.match(row.event_id, /^cevt-/);
    assert.equal(row.project_id, 'proj-a');
    assert.equal(row.version_to, null, '不知道版本就不编——null 是"没有"，不是 0');
    assert.ok(CAPABILITY_EVENT_TYPES.includes('skill') && CAPABILITY_EVENT_TYPES.includes('mcp_catalog'));
    // 未知类型必须拒绝：词汇表是闭环，不是自由文本
    assert.throws(() => recordCapabilityEvent(db, {
      eventType: 'whatever', scope: 'project', projectId: 'p', capabilityId: 'x', summary: 's', changedBy: 'human:a',
    }), /invalid capability event type/);
    // project 范围没有 projectId 必须拒绝：没有归属的事件没法做可见性
    assert.throws(() => recordCapabilityEvent(db, {
      eventType: 'skill', scope: 'project', capabilityId: 'x', summary: 's', changedBy: 'human:a',
    }), /needs projectId/);
  } finally { db.close(); rmSync(root, { recursive: true, force: true }); }
});

test('推送走 SSE 用户通道（"user:" 前缀 + server_event 帧名），推送失败不抛', () => {
  const { db, root } = makeDb();
  try {
    const row = recordCapabilityEvent(db, {
      eventType: 'plugin', scope: 'global', capabilityId: 'browser-automation',
      summary: '插件 browser-automation 已升级', changedBy: 'human:admin',
    });
    const calls = [];
    const channels = { broadcast(prefix, data, event) { calls.push({ prefix, data, event }); } };
    publishCapabilityEvent(channels, row);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].prefix, 'user:');
    // P0-4c 修正：SSE 帧名是 server_event（前端 onServerEvent 只收这个帧名）；
    // "capability_changed" 是 data.type 的类型判别，不是帧名。
    assert.equal(calls[0].event, 'server_event');
    assert.equal(calls[0].data.type, 'capability_changed');
    assert.equal(calls[0].data.eventId, row.event_id);
    assert.equal(calls[0].data.capabilityId, row.capability_id);
    assert.equal(calls[0].data.summary, row.summary, 'summary 是"什么变了"的事实，不是命令');
    // 广播炸了不许抛：落库已保证事实不丢
    const boom = { broadcast() { throw new Error('hub down'); } };
    assert.doesNotThrow(() => publishCapabilityEvent(boom, row));
  } finally { db.close(); rmSync(root, { recursive: true, force: true }); }
});

test('游标拉取：本项目+全局可见，别人项目不可见；未知游标报错不静默', () => {
  const { db, root } = makeDb();
  try {
    const mk = (capabilityId, projectId, scope) => recordCapabilityEvent(db, {
      eventType: 'agent_config', scope, projectId: projectId ?? null, capabilityId,
      summary: `changed ${capabilityId}`, changedBy: 'human:a',
    });
    // 同毫秒注入：排序键是 occurred_at + event_id 双键，同刻也能分出先后
    const mine = mk('agent-mine', 'proj-a', 'project');
    const global = mk('model-global', null, 'global');
    const other = mk('agent-other', 'proj-b', 'project');
    // 本项目视角：mine + global，看不到 other
    const view = listCapabilityEvents(db, { projectId: 'proj-a' });
    const ids = view.map(row => row.capability_id);
    assert.ok(ids.includes('agent-mine') && ids.includes('model-global'));
    assert.ok(!ids.includes('agent-other'), '别人项目的事件不可见');
    // 未指定项目：只给全局——消费接口不提供跨项目视图
    const globalOnly = listCapabilityEvents(db, {});
    assert.ok(globalOnly.every(row => row.scope === 'global'));
    // 游标：从 mine 之后（含同刻后续）拉，拿到 global 但拿不到 other
    const after = listCapabilityEvents(db, { projectId: 'proj-a', since: mine.event_id });
    assert.ok(after.length >= 1);
    assert.ok(after.every(row => row.capability_id !== 'agent-mine'));
    assert.ok(!after.some(row => row.capability_id === 'agent-other'));
    // 未知游标：报错而不是静默空列表
    assert.throws(() => listCapabilityEvents(db, { projectId: 'proj-a', since: 'cevt-nope' }),
      /unknown capability event cursor/);
  } finally { db.close(); rmSync(root, { recursive: true, force: true }); }
});

test('回执：首次到达为准（重复不覆盖），摘要回答"多少人看到了"', () => {
  const { db, root } = makeDb();
  try {
    const row = recordCapabilityEvent(db, {
      eventType: 'mcp_catalog', scope: 'global', capabilityId: 'mcp-internal',
      summary: 'MCP 服务 mcp-internal 已发布', changedBy: 'human:admin',
    });
    assert.equal(markCapabilityEventReceived(db, row.event_id, 'user-1'), true, '首次到达');
    assert.equal(markCapabilityEventReceived(db, row.event_id, 'user-1'), false, '重复到达不算新回执');
    markCapabilityEventReceived(db, row.event_id, 'user-2');
    const summary = capabilityEventReceiptSummary(db, row.event_id);
    assert.equal(summary.received, 2);
    assert.ok(summary.lastSeenAt, '最近同步时间必须有值');
  } finally { db.close(); rmSync(root, { recursive: true, force: true }); }
});

test('P0-4c 推送契约：SSE 帧名必须是 server_event（前端 onServerEvent 只收这个帧名）', () => {
  const { db, root } = makeDb();
  try {
    const row = recordCapabilityEvent(db, {
      eventType: 'agent_config', scope: 'project', projectId: 'proj-a', agentId: 'qa-main',
      capabilityId: 'qa-main', summary: 'Agent qa-main 配置已更新（config）', changedBy: 'human:admin',
    });
    db.exec("CREATE TABLE projects(project_id TEXT PRIMARY KEY, owner_user_id TEXT); CREATE TABLE project_members(project_id TEXT, user_id TEXT); INSERT INTO projects VALUES('proj-a','alice'),('proj-b','mallory'); INSERT INTO project_members VALUES('proj-a','alice2');");
    const sent = [];
    const hub = { broadcast() { throw new Error('private event must not broadcast'); }, get(key) { return { publish(data,event) { sent.push({key,data,event}); } }; } };
    publishCapabilityEvent(hub, row, db);
    assert.deepEqual(sent.map(s => s.key).sort(), ['user:alice','user:alice2']);
    assert.equal(sent.length, 2, '项目事件只投递给项目 owner 和成员');
    // 本次修的回归点：帧名若不是 server_event，前端 onServerEvent 收不到——
    // 事件会落进 onRecord（record 消费者）而被静默丢弃，toast 永远不响。
    assert.equal(sent[0].event, 'server_event', 'SSE 帧名必须是 server_event（既定模式，同 schedule_fired）');
    assert.equal(sent[0].data.type, 'capability_changed');
    assert.equal(sent[0].data.summary, 'Agent qa-main 配置已更新（config）');
    assert.equal(sent[0].data.eventId, row.event_id, '载荷带事件 id（客户端游标推进用）');
    // 广播炸了不拦业务路径：hub 抛错时 publishCapabilityEvent 静默（事实已落库，离线者走拉取）
    const throwingHub = { broadcast: () => { throw new Error('hub gone'); } };
    assert.doesNotThrow(() => publishCapabilityEvent(throwingHub, row), '推送失败不拦业务路径');
  } finally { db.close(); rmSync(root, { recursive: true, force: true }); }
});


test('same-millisecond notifications page in insertion order without skipping UUIDs', () => {
  const {db,root}=makeDb();
  try {
    const ids=[];
    for(let i=0;i<123;i++)ids.push(recordCapabilityEvent(db,{eventType:'skill',capabilityId:'x',summary:`change ${i}`,changedBy:'admin'}).event_id);
    db.exec("UPDATE qa_capability_events SET occurred_at='2026-12-03T00:00:00.000Z'");
    const delivered=[];let since=null;
    while(true){const rows=listCapabilityEvents(db,{projectId:'p',since,limit:50});if(!rows.length)break;delivered.push(...rows.map(r=>r.event_id));since=rows.at(-1).event_id;}
    assert.deepEqual(delivered,ids);
  } finally {db.close();rmSync(root,{recursive:true,force:true});}
});
