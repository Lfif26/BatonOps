import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmdirSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { Adapter, RunContext } from '../src/contracts.ts'
import { Core } from '../src/core.ts'
import { git } from '../src/git.ts'
import { Registry } from '../src/registry.ts'
import { initializePublication } from '../src/repository-verification.ts'
import { runtimePolicy } from '../src/runtime-policy.ts'
import { applySnapshotDelta } from '../src/snapshot-summary.ts'
import { Store } from '../src/store.ts'
import {
  SUPERVISOR_CONCURRENT_NOTICE_KEY,
  SUPERVISOR_CONCURRENT_WINDOW_MS,
  SUPERVISOR_EXTERNAL_LAST_KEY,
} from '../src/supervisor-control.ts'

const DENIED = /项目总控授权无效或已过期/
const EXT_A = 'external-codex-session-a'
const EXT_B = 'external-codex-session-b'
const EXT_C = 'external-codex-session-c'
const TASK = (title: string) => ({ title, prompt: 'Fixture task body', acceptance: 'Fixture acceptance' })

type AdapterResult = Awaited<ReturnType<Adapter['run']>>

async function createRepo() {
  const root = mkdtempSync(path.join(tmpdir(), 'ao-m21-relaxed-'))
  rmdirSync(root)
  await initializePublication(root)
  git(root, ['config', 'user.name', 'AO Fixture'])
  git(root, ['config', 'user.email', 'fixture@localhost'])
  writeFileSync(path.join(root, 'README.md'), 'M21 relaxed supervisor fixture\n')
  git(root, ['add', 'README.md'])
  const tree = git(root, ['write-tree'])
  const commit = git(root, ['commit-tree', tree, '-m', 'fixture baseline'])
  git(root, ['update-ref', 'refs/heads/main', commit])
  return root
}

function createCodexHarness() {
  const attempts: {
    ctx: RunContext
    sessionId: string
    finish(sessionId?: string): void
    emit(sessionId: string): void
  }[] = []
  const registry = new Registry()
  const adapter: Adapter = {
    id: 'codex',
    title: 'Fixture Codex',
    probe: async () => ({ available: true, capabilities: [] }),
    readCompletedNativeTurn: async () => ({ text: 'Recovered native turn', turnId: 'turn-1' }),
    run: async ctx => {
      const done = Promise.withResolvers<AdapterResult>()
      const sessionId = 'managed-codex-session-' + (attempts.length + 1)
      const attempt = {
        ctx,
        sessionId,
        finish: (id?: string) => done.resolve({ text: 'Completed', ...(id ? { sessionId: id } : {}) }),
        emit: (id: string) => ctx.emit({ type: 'session', sessionId: id, message: 'Fixture session' }),
      }
      attempts.push(attempt)
      ctx.bind({ send: async () => {} })
      const abort = () => done.reject(Object.assign(Error('Cancelled'), { code: 'CANCELLED' }))
      if (ctx.signal.aborted) abort()
      else ctx.signal.addEventListener('abort', abort, { once: true })
      if (!ctx.signal.aborted) attempt.emit(sessionId)
      return done.promise.finally(() => ctx.signal.removeEventListener('abort', abort))
    },
  }
  registry.modules.set('codex', adapter)
  return { registry, attempts }
}

async function waitFor<T>(read: () => T | Promise<T>, message: string): Promise<NonNullable<T>> {
  const deadline = Date.now() + 30_000
  do {
    const value = await read()
    if (value) return value
    await delay(20)
  } while (Date.now() < deadline)
  throw Error(message)
}

async function setupCore(t: TestContext, seed?: (store: Store) => void) {
  const root = await createRepo()
  if (seed) {
    const store = new Store(root)
    try {
      store.transaction(() => seed(store))
    } finally {
      store.db.close()
    }
  }
  const { registry, attempts } = createCodexHarness()
  const core = new Core(root, registry)
  t.after(async () => {
    try {
      for (const run of core.snapshot().runs) {
        if (run.live) await core.request('task.cancel', { id: run.taskId, expectedRunId: run.id })
      }
      await waitFor(async () => (await core.request('ping', {})).active === 0, 'Fixture runs did not drain')
    } finally {
      core.store.db.close()
      await rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
    }
  })
  return { root, core, registry, attempts }
}

function wire<T>(value: T): T {
  return JSON.parse(JSON.stringify(value))
}

test('场景 1：新项目默认宽松模式，外部合法 CODEX_THREAD_ID 免绑直写并自动记录安全深链', async t => {
  const { core } = await setupCore(t)

  assert.equal(runtimePolicy(core.store).strictSupervisorBinding, false)
  const initialSnap = await core.request('snapshot', {})
  assert.equal(initialSnap.project.policy.strictSupervisorBinding, false)
  assert.equal(initialSnap.project.supervisor, null)
  assert.deepEqual(initialSnap.supervisor, { lastExternalSupervisor: null, concurrentNotice: null })

  const initialSummary = wire(await core.request('snapshot.summary', {}))
  assert.equal(initialSummary.project.policy.strictSupervisorBinding, false)
  assert.deepEqual(initialSummary.supervisor, { lastExternalSupervisor: null, concurrentNotice: null })

  // 非法上下文与非法线程 ID 必须 fail-closed，且不得写入 lastExternalSupervisor。
  for (const invalid of [null, [], 'raw-string', {}, { codexThreadId: '' }, { codexThreadId: 'abc' },
    { codexThreadId: 'bad thread id' }, { codexThreadId: '../escape-attempt' }, { codexThreadId: 12345 }]) {
    await assert.rejects(core.request('task.create', TASK('Invalid context'), invalid), DENIED)
  }
  assert.equal(core.store.get(SUPERVISOR_EXTERNAL_LAST_KEY), null)
  assert.equal(core.store.tasks().length, 0)

  // 未调用 project.bind，外部合法 CODEX_THREAD_ID 直接建单。
  const created = await core.request('task.create', TASK('Relaxed direct write'), { codexThreadId: EXT_A })
  assert.ok(created.id)
  assert.equal(core.store.tasks().length, 1)

  const snap = await core.request('snapshot', {})
  assert.equal(snap.project.supervisor, null)
  assert.equal(snap.supervisor.lastExternalSupervisor?.harness, 'codex')
  assert.equal(snap.supervisor.lastExternalSupervisor?.threadId, EXT_A)
  assert.equal(snap.supervisor.lastExternalSupervisor?.link, 'codex://threads/' + EXT_A)
  assert.ok(Number.isFinite(Date.parse(snap.supervisor.lastExternalSupervisor?.updatedAt)))
  assert.equal(snap.supervisor.concurrentNotice, null)

  const summary = wire(await core.request('snapshot.summary', {}))
  assert.deepEqual(summary.supervisor.lastExternalSupervisor, snap.supervisor.lastExternalSupervisor)
  assert.equal(summary.supervisor.concurrentNotice, null)

  // snapshot.delta 能感知 lastExternalSupervisor 变化并正确合并。
  const delta = wire(await core.request('snapshot.delta', { cursor: initialSummary.cursor }))
  assert.equal(delta.mode, 'delta')
  assert.equal(delta.unchanged, false)
  assert.equal(delta.meta?.supervisor?.lastExternalSupervisor?.threadId, EXT_A)
  assert.equal(delta.meta?.supervisor?.lastExternalSupervisor?.link, 'codex://threads/' + EXT_A)
  const { cursor: _c1, earliestAvailableSeq: _e1, ...expectedSummary } = summary
  const { cursor: _c0, earliestAvailableSeq: _e0, ...baseSummary } = initialSummary
  assert.deepEqual(applySnapshotDelta(baseSummary, delta), expectedSummary)

  // 即使库中链接字段被篡改为不安全协议，投影层也只按安全白名单重算链接。
  const stored = core.store.get(SUPERVISOR_EXTERNAL_LAST_KEY)
  core.store.set(SUPERVISOR_EXTERNAL_LAST_KEY, { ...stored, link: 'javascript:alert(1)' })
  assert.equal((await core.request('snapshot', {})).supervisor.lastExternalSupervisor?.link, 'codex://threads/' + EXT_A)
  assert.equal((await core.request('snapshot.summary', {})).supervisor.lastExternalSupervisor?.link, 'codex://threads/' + EXT_A)
})

test('场景 2：10 分钟内跨不同外部会话写入发射 1 次并发软提示，重复 check 不刷屏，超窗不误报', async t => {
  const { core, registry } = await setupCore(t)
  const noticeEvents = () => core.store.events(0, undefined, 200).filter(e => e.type === 'supervisor.concurrent_notice')

  // 会话 A 连续写入两次：同会话不发射并发提示。
  await core.request('task.create', TASK('A first'), { codexThreadId: EXT_A })
  await core.request('task.create', TASK('A second'), { codexThreadId: EXT_A })
  assert.equal(noticeEvents().length, 0)
  assert.equal((await core.request('snapshot', {})).supervisor.concurrentNotice, null)

  const beforeB = wire(await core.request('snapshot.summary', {}))

  // 10 分钟内会话 B 写入：放行，且恰好发射 1 次 supervisor.concurrent_notice。
  const fromB = await core.request('task.create', TASK('B within 10m'), { codexThreadId: EXT_B })
  assert.ok(fromB.id)
  const events = noticeEvents()
  assert.equal(events.length, 1)
  assert.equal(events[0].data.harness, 'codex')
  assert.equal(events[0].data.previousThreadId, EXT_A)
  assert.equal(events[0].data.currentThreadId, EXT_B)
  assert.equal(events[0].data.windowMs, SUPERVISOR_CONCURRENT_WINDOW_MS)
  assert.match(events[0].message, /10 分钟内/)

  const snapAfterB = await core.request('snapshot', {})
  assert.equal(snapAfterB.supervisor.lastExternalSupervisor?.threadId, EXT_B)
  assert.equal(snapAfterB.supervisor.concurrentNotice?.active, true)
  assert.equal(snapAfterB.supervisor.concurrentNotice?.previousThreadId, EXT_A)
  assert.equal(snapAfterB.supervisor.concurrentNotice?.currentThreadId, EXT_B)
  assert.equal(snapAfterB.supervisor.concurrentNotice?.windowMs, SUPERVISOR_CONCURRENT_WINDOW_MS)

  const summaryAfterB = wire(await core.request('snapshot.summary', {}))
  assert.deepEqual(summaryAfterB.supervisor.concurrentNotice, snapAfterB.supervisor.concurrentNotice)
  const deltaB = wire(await core.request('snapshot.delta', { cursor: beforeB.cursor }))
  assert.equal(deltaB.mode, 'delta')
  assert.equal(deltaB.unchanged, false)
  assert.equal(deltaB.meta?.supervisor?.concurrentNotice?.currentThreadId, EXT_B)
  assert.ok(deltaB.newEvents.some((ev: any) => ev.type === 'supervisor.concurrent_notice' && ev.data?.currentThreadId === EXT_B))

  // 同一次异步请求内二次 check() 复核不会重复发射事件。
  core.store.set('enabled', Object.fromEntries(Object.keys(core.enabled()).map(k => [k, k === 'codex'])))
  const load = registry.load.bind(registry)
  let probeCalls = 0
  t.mock.method(registry, 'load', async (id: string) => {
    const mod = await load(id)
    return {
      ...mod,
      probe: async () => {
        probeCalls++
        return { available: true, capabilities: [] }
      },
    }
  })
  // 从 B 切换回 A 发起会多次调用 authorize() 闭包的异步操作 plugins.refresh，确认只发射 1 次新事件。
  await core.request('plugins.refresh', {}, { codexThreadId: EXT_A })
  assert.equal(probeCalls, 1)
  assert.equal(noticeEvents().length, 2)

  // 直接复核同一闭包多次也不会重复记录或发事件。
  const check = (core as any).supervisor.authorize({ codexThreadId: EXT_B })
  assert.equal(noticeEvents().length, 3)
  check()
  check()
  check()
  assert.equal(noticeEvents().length, 3)

  // 超过 10 分钟窗口后，旧软提示自然过期为 null，且新外部会话 C 写入不再误报。
  const staleAt = new Date(Date.now() - SUPERVISOR_CONCURRENT_WINDOW_MS - 60_000).toISOString()
  const activeSummary = wire(await core.request('snapshot.summary', {}))
  assert.ok(activeSummary.supervisor.concurrentNotice)
  core.store.set(SUPERVISOR_EXTERNAL_LAST_KEY, {
    harness: 'codex',
    threadId: EXT_B,
    updatedAt: staleAt,
    link: 'codex://threads/' + EXT_B,
  })
  core.store.set(SUPERVISOR_CONCURRENT_NOTICE_KEY, {
    ...core.store.get(SUPERVISOR_CONCURRENT_NOTICE_KEY),
    at: staleAt,
  })
  assert.equal((await core.request('snapshot', {})).supervisor.concurrentNotice, null)
  const expiredDelta = wire(await core.request('snapshot.delta', { cursor: activeSummary.cursor }))
  assert.equal(expiredDelta.mode, 'delta')
  assert.equal(expiredDelta.unchanged, false)
  assert.equal(expiredDelta.meta?.supervisor?.concurrentNotice, null)

  await core.request('task.create', TASK('C after window'), { codexThreadId: EXT_C })
  assert.equal(noticeEvents().length, 3)
  assert.equal((await core.request('snapshot', {})).supervisor.concurrentNotice, null)
  assert.equal((await core.request('snapshot', {})).supervisor.lastExternalSupervisor?.threadId, EXT_C)
})

test('场景 3：宽松模式下受管总控（运行中或只读）严格拦截不松动，受管工具保持原行为', async t => {
  const { core, attempts } = await setupCore(t)
  assert.equal(runtimePolicy(core.store).strictSupervisorBinding, false)

  const initial = await core.request('supervisor.state', {})
  await core.request('supervisor.start', {
    profileId: 'codex',
    prompt: 'Managed supervisor check',
    requestId: 'm21-managed-1',
    expectedSessionId: initial.current?.id ?? null,
    expectedBindingRevision: initial.bindingRevision,
    expectedControlRevision: initial.controlRevision,
  })
  const owner = await waitFor(() => attempts[0], 'Managed supervisor did not start')
  const active = await waitFor(async () => {
    const view = await core.request('supervisor.state', {})
    return view.current?.nativeSessionId === owner.sessionId && view
  }, 'Managed supervisor did not bind')

  const managedTool = owner.ctx.managedBaton!
  assert.equal(typeof managedTool, 'function')

  // 运行中的受管总控：即使宽松模式，隐式 CODEX_THREAD_ID 写操作必须硬拒绝。
  await assert.rejects(core.request('task.create', TASK('Managed escalation without cred'), { codexThreadId: owner.sessionId }), DENIED)
  // 即使持有有效凭据，运行中的受管总控也必须拒绝 CLI 写操作。
  const { credential } = await core.request('supervisor.credential', { expectedBindingRevision: active.bindingRevision })
  await core.request('policy.save', { strictSupervisorBinding: false })
  assert.equal(runtimePolicy(core.store).strictSupervisorBinding, false)
  await assert.rejects(
    core.request('task.create', TASK('Managed active escalation with cred'), { codexThreadId: owner.sessionId, credential }),
    DENIED
  )

  // 原生受管工具 baton_status / baton_create_draft 仍按原受管契约工作。
  const status = managedTool(owner.sessionId, 'call-status-1', 'baton_status', {})
  assert.deepEqual(Object.keys(status).sort(), ['asOf', 'awaitingReview', 'running', 'total', 'unscheduled'])
  const draft = managedTool(owner.sessionId, 'call-draft-1', 'baton_create_draft', {
    title: '受管草稿',
    prompt: '仅创建草稿',
    acceptance: '不自动派发',
  })
  assert.equal(core.store.task(String(draft.taskId)).requested, 0)
  assert.throws(() => managedTool('wrong-thread', 'call-bad-1', 'baton_status', {}))

  // 只读权限下，受管工具禁止建草稿，且宽松模式下 CLI 写操作无论是否带凭据均被拒绝。
  core.store.set('permissionMode', 'read-only')
  assert.throws(() => managedTool(owner.sessionId, 'call-draft-ro', 'baton_create_draft', TASK('Readonly draft')))
  await assert.rejects(core.request('task.create', TASK('Managed readonly no cred'), { codexThreadId: owner.sessionId }), DENIED)

  owner.finish(owner.sessionId)
  await waitFor(() => core.store.task(active.current.taskId).status === 'review', 'Managed task did not settle to review')
  await assert.rejects(core.request('task.create', TASK('Managed readonly after finish no cred'), { codexThreadId: owner.sessionId }), DENIED)
  await assert.rejects(
    core.request('task.create', TASK('Managed readonly after finish with cred'), { codexThreadId: owner.sessionId, credential }),
    DENIED
  )

  // 即使权限恢复为 workspace-write 并换绑到外部会话，历史受管线程仍不能借宽松模式免凭据提权。
  core.store.set('permissionMode', 'workspace-write')
  const finishedState = await core.request('supervisor.state', {})
  await core.request('project.bind', {
    threadId: EXT_A,
    harness: 'codex',
    expectedBindingRevision: finishedState.bindingRevision,
  })
  await assert.rejects(
    core.request('task.create', TASK('Historical managed thread cannot bypass relaxed mode'), { codexThreadId: owner.sessionId }),
    DENIED
  )
})

test('场景 4：宽松模式下显式非法/错代次凭据一律 fail-closed 拒绝，绝不回退宽松放行', async t => {
  const { core } = await setupCore(t)
  assert.equal(runtimePolicy(core.store).strictSupervisorBinding, false)

  for (const badCred of ['', null, false, 'invalid-cred', 'ao_sup_' + '0'.repeat(64)]) {
    await assert.rejects(
      core.request('task.create', TASK('Bad explicit cred'), { codexThreadId: EXT_A, credential: badCred }),
      DENIED
    )
  }
  assert.equal(core.store.get(SUPERVISOR_EXTERNAL_LAST_KEY), null)
  assert.equal(core.store.tasks().length, 0)

  // 绑定 A 并签发凭据，再显式保持宽松模式；随后换绑 B，A 的旧代次凭据仍必须被硬拒绝。
  const boundA = await core.request('project.bind', { threadId: EXT_A, harness: 'codex' })
  const issuedA = await core.request('supervisor.credential', { expectedBindingRevision: boundA.bindingRevision })
  await core.request('policy.save', { strictSupervisorBinding: false })
  assert.equal(runtimePolicy(core.store).strictSupervisorBinding, false)

  // 当前代次合法凭据仍可通过。
  assert.ok((await core.request('task.create', TASK('Valid cred'), { codexThreadId: EXT_A, credential: issuedA.credential })).id)

  // 换绑到 B 后，旧代次凭据即使携带合法 codexThreadId 也必须 fail-closed 拒绝。
  await core.request('project.bind', { threadId: EXT_B, harness: 'codex', expectedBindingRevision: boundA.bindingRevision })
  await assert.rejects(
    core.request('task.create', TASK('Stale cred A'), { codexThreadId: EXT_A, credential: issuedA.credential }),
    DENIED
  )
  await assert.rejects(
    core.request('task.create', TASK('Stale cred with B thread'), { codexThreadId: EXT_B, credential: issuedA.credential }),
    DENIED
  )
})

test('场景 5：严格模式一键回退及长操作期间动态切回 true 时二次 check fail-closed 拦截', async t => {
  const { core, registry } = await setupCore(t)

  // 非 boolean 值报错。
  await assert.rejects(core.request('policy.save', { strictSupervisorBinding: 'true' }), /运行开关值无效/)
  await assert.rejects(core.request('policy.save', { strictSupervisorBinding: 1 }), /运行开关值无效/)

  const beforeToggle = wire(await core.request('snapshot.summary', {}))
  const saved = await core.request('policy.save', { strictSupervisorBinding: true })
  assert.equal(saved.strictSupervisorBinding, true)
  assert.equal((await core.request('snapshot', {})).project.policy.strictSupervisorBinding, true)

  const toggleDelta = wire(await core.request('snapshot.delta', { cursor: beforeToggle.cursor }))
  assert.equal(toggleDelta.mode, 'delta')
  assert.equal(toggleDelta.unchanged, false)
  assert.equal(toggleDelta.meta?.project?.policy?.strictSupervisorBinding, true)

  // 开启严格模式后，未绑定外部会话立即被拒。
  await assert.rejects(core.request('task.create', TASK('Blocked in strict mode'), { codexThreadId: EXT_A }), DENIED)

  // 绑定 A 后仅 A 放行、B 被拒；换绑 B 后 A 被拒、B 放行。
  const boundA = await core.request('project.bind', { threadId: EXT_A, harness: 'codex' })
  assert.ok((await core.request('task.create', TASK('Bound A in strict'), { codexThreadId: EXT_A })).id)
  await assert.rejects(core.request('task.create', TASK('Unbound B in strict'), { codexThreadId: EXT_B }), DENIED)
  await core.request('project.bind', { threadId: EXT_B, harness: 'codex', expectedBindingRevision: boundA.bindingRevision })
  await assert.rejects(core.request('task.create', TASK('Stale A in strict'), { codexThreadId: EXT_A }), DENIED)
  assert.ok((await core.request('task.create', TASK('Bound B in strict'), { codexThreadId: EXT_B })).id)

  // 切回宽松模式，在异步长操作准备期间动态切回 strictSupervisorBinding=true，二次 check 必须 fail-closed 拦截。
  await core.request('policy.save', { strictSupervisorBinding: false })
  core.store.set('enabled', { codex: true, dsh: false, opencodex: false })
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  let probeCalls = 0
  t.mock.method(registry, 'load', async () => {
    entered.resolve()
    await release.promise
    return {
      probe: async () => {
        probeCalls++
        return { available: true, capabilities: [] }
      },
    }
  })

  const inFlight = core.request('plugins.refresh', {}, { codexThreadId: EXT_A })
  void inFlight.catch(() => {})
  await entered.promise
  try {
    await core.request('policy.save', { strictSupervisorBinding: true })
  } finally {
    release.resolve()
  }
  await assert.rejects(inFlight, DENIED)
  assert.equal(probeCalls, 0)
})

test('场景 6：已有凭据的旧库自动继承 strictSupervisorBinding=true，且无关 policy.save 不固化推断默认值', async t => {
  const legacyDigest = 'a'.repeat(64)
  const { core: legacyCore } = await setupCore(t, store => {
    store.set('supervisor.authorization.credential', legacyDigest)
    store.set('runtimePolicy', { revision: 3, lowQuotaPercent: 15 })
  })

  assert.equal(runtimePolicy(legacyCore.store).strictSupervisorBinding, true)
  assert.equal((await legacyCore.request('snapshot', {})).project.policy.strictSupervisorBinding, true)
  assert.equal((await legacyCore.request('snapshot.summary', {})).project.policy.strictSupervisorBinding, true)
  // 旧库绝不静默降级，未绑定外部会话必须被严格拦截。
  await assert.rejects(legacyCore.request('task.create', TASK('Legacy strict enforced'), { codexThreadId: EXT_A }), DENIED)

  // 无关 policy.save（改 lowQuotaPercent）后仍返回 true，且不得把推断值钉死写入 runtimePolicy。
  const saved = await legacyCore.request('policy.save', { lowQuotaPercent: 25 })
  assert.equal(saved.strictSupervisorBinding, true)
  assert.equal(saved.lowQuotaPercent, 25)
  const persistedLegacy = legacyCore.store.get('runtimePolicy')
  assert.equal(Object.hasOwn(persistedLegacy, 'strictSupervisorBinding'), false)
  assert.equal(runtimePolicy(legacyCore.store).strictSupervisorBinding, true)

  // 旧库没有签发标记，首次变更绑定清除摘要前必须补记。
  await legacyCore.request('project.bind', { threadId: EXT_B, harness: 'codex' })
  assert.equal(legacyCore.store.get('supervisor.authorization.credential'), null)
  assert.equal(runtimePolicy(legacyCore.store).strictSupervisorBinding, true)
  await assert.rejects(legacyCore.request('task.create', TASK('Legacy after bind'), { codexThreadId: EXT_A }), DENIED)

  // 显式关闭后才会持久化 false 并放开宽松模式。
  const relaxed = await legacyCore.request('policy.save', { strictSupervisorBinding: false })
  assert.equal(relaxed.strictSupervisorBinding, false)
  assert.equal(legacyCore.store.get('runtimePolicy').strictSupervisorBinding, false)
  assert.ok((await legacyCore.request('task.create', TASK('Explicitly relaxed legacy'), { codexThreadId: EXT_A })).id)

  // 新项目（无凭据）做无关 policy.save 同样不得把推断默认 false 钉死写入 runtimePolicy。
  const { core: freshCore } = await setupCore(t)
  const freshSaved = await freshCore.request('policy.save', { lowQuotaPercent: 20 })
  assert.equal(freshSaved.strictSupervisorBinding, false)
  assert.equal(Object.hasOwn(freshCore.store.get('runtimePolicy'), 'strictSupervisorBinding'), false)
})

test('签发凭据后换绑仍继承严格模式，显式关闭后旧会话才可免绑写入', async t => {
  const { core } = await setupCore(t)
  const bound = await core.request('project.bind', { threadId: EXT_A, harness: 'codex' })
  await core.request('supervisor.credential', { expectedBindingRevision: bound.bindingRevision })
  assert.equal(core.store.get('supervisor.authorization.credentialEverIssued'), true)
  await core.request('project.bind', { threadId: EXT_B, harness: 'codex', expectedBindingRevision: bound.bindingRevision })
  assert.equal(core.store.get('supervisor.authorization.credential'), null)
  assert.equal(runtimePolicy(core.store).strictSupervisorBinding, true)
  await assert.rejects(core.request('task.create', TASK('Revoked A'), { codexThreadId: EXT_A }), DENIED)
  assert.equal(core.store.tasks().length, 0)
  const saved = await core.request('policy.save', { lowQuotaPercent: 25 })
  assert.equal(saved.strictSupervisorBinding, true)
  assert.equal(Object.hasOwn(core.store.get('runtimePolicy'), 'strictSupervisorBinding'), false)

  await core.request('policy.save', { strictSupervisorBinding: false })
  assert.ok((await core.request('task.create', TASK('Relaxed A'), { codexThreadId: EXT_A })).id)
})
