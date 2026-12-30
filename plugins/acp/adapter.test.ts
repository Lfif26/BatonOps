import assert from 'node:assert/strict'
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, it } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { runInNewContext } from 'node:vm'
import { checkedCommand } from '../../desktop/bridge.mjs'
import { Core } from '../../src/core.ts'
import { git } from '../../src/git.ts'
import { initializePublication } from '../../src/repository-verification.ts'
import type { AdapterEvent, Controls, Profile, RunContext } from '../../src/contracts.ts'
import { Registry } from '../../src/registry.ts'
import adapter, {
  ACP_CAPABILITIES,
  isReadOnlyInspectionCommand,
  mapAcpOptionsToDecisions,
  parseApprovalReply,
} from './adapter.ts'
import {
  ANTIGRAVITY_INSTALL_HINT,
  DEFAULT_ANTIGRAVITY_APP_DATA_DIR,
  buildAcpArgs,
  matchModelAndEffort,
  resolveAcpExecutable,
  validateAcpMode,
  validateAppDataDir,
} from './presets.ts'
import {
  MAX_STDERR_CHARS,
  MAX_STDERR_LINE_CHARS,
  StderrRedactor,
  classifyAcpError,
  redactText,
} from './protocol.ts'

const MOCK_SERVER_SOURCE = String.raw`
const fs = require('node:fs')
const { spawn } = require('node:child_process')

const configPath = process.argv[2]
const tracePath = process.argv[3]
const cfg = JSON.parse(fs.readFileSync(configPath, 'utf8'))

const log = (entry) => {
  fs.appendFileSync(tracePath, JSON.stringify({ ...entry, pid: process.pid }) + '\n')
}
const send = (obj) => {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\n')
}

let serverReqId = 9000
const pendingClientReplies = new Map()
let activeSessionId = cfg.sessionId || '11111111-2222-4333-8444-555555555555'
let promptCount = 0
let holdPrompt = null
let grandchild = null

function askClient(method, params) {
  const id = ++serverReqId
  return new Promise((resolve, reject) => {
    pendingClientReplies.set(id, { resolve, reject })
    send({ id, method, params })
  })
}

async function handleRequest(msg) {
  log({ dir: 'in', kind: 'request', method: msg.method, params: msg.params })

  if (msg.method === 'initialize') {
    const loadSession = cfg.loadSession !== false
    send({
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: 'Antigravity ACP Server', version: '1.6.4' },
        agentCapabilities: {
          loadSession,
          sessionCapabilities: {
            resume: loadSession,
            close: cfg.closeSession !== false,
            load: loadSession,
            list: true,
          },
        },
      },
    })
    return
  }

  if (msg.method === 'session/new') {
    send({
      id: msg.id,
      result: {
        sessionId: activeSessionId,
        models: {
          currentModelId: 'gemini-4-neon-medium',
          availableModels: cfg.availableModels ?? [
            { modelId: 'gemini-4-neon-low', name: 'Gemini Neon (Low)' },
            { modelId: 'gemini-4-neon-medium', name: 'Gemini Neon (Medium)' },
            { modelId: 'gemini-4-neon-high', name: 'Gemini Neon (High)' },
            { modelId: 'gemini-4-neon-xhigh', name: 'Gemini Neon (XHigh)' },
            { modelId: 'gemini-helium-low', name: 'Gemini Helium (Low)' },
            { modelId: 'gemini-helium-medium', name: 'Gemini Helium (Medium)' },
            { modelId: 'gemini-helium-high', name: 'Gemini Helium (High)' },
            { modelId: 'gemini-helium-xhigh', name: 'Gemini Helium (XHigh)' },
          ],
        },
        modes: cfg.modes ?? {
          currentModeId: 'default',
          availableModes: [
            { id: 'default', name: 'Default' },
            { id: 'accept-edits', name: 'Accept Edits' },
            { id: 'auto', name: 'Auto' },
            { id: 'plan', name: 'Plan' },
          ],
        },
        configOptions: cfg.configOptions ?? [
          {
            id: 'model',
            category: 'model',
            currentValue: 'gemini-4-neon',
            options: [
              { value: 'gemini-4-neon', name: 'Gemini Neon' },
              { value: 'gemini-helium', name: 'Gemini Helium' },
            ],
          },
          {
            id: 'thought_level',
            category: 'thought_level',
            currentValue: 'medium',
            options: [
              { value: 'low', name: 'Low' },
              { value: 'medium', name: 'Medium' },
              { value: 'high', name: 'High' },
              { value: 'xhigh', name: 'XHigh' },
            ],
          },
          {
            id: 'mode',
            category: 'mode',
            currentValue: 'default',
            options: [
              { value: 'default', name: 'Default' },
              { value: 'accept-edits', name: 'Accept Edits' },
              { value: 'auto', name: 'Auto' },
              { value: 'plan', name: 'Plan' },
            ],
          },
        ],
      },
    })
    return
  }

  if (msg.method === 'session/load') {
    activeSessionId = msg.params.sessionId
    if (cfg.replayHistoryText) {
      send({
        method: 'session/update',
        params: {
          sessionId: activeSessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: cfg.replayHistoryText },
          },
        },
      })
      send({
        method: 'session/update',
        params: {
          sessionId: activeSessionId,
          update: { sessionUpdate: 'tool_call', toolCallId: 'old-tc', title: 'Old tool', kind: 'read' },
        },
      })
      send({
        method: 'session/update',
        params: {
          sessionId: activeSessionId,
          update: { sessionUpdate: 'plan', entries: [{ content: 'Old plan' }] },
        },
      })
      send({
        method: 'session/update',
        params: {
          sessionId: activeSessionId,
          update: { sessionUpdate: 'usage_update', totalTokens: 9999 },
        },
      })
    }
    send({
      id: msg.id,
      result: {
        sessionId: activeSessionId,
        modes: {
          currentModeId: 'default',
          availableModes: [{ id: 'default' }, { id: 'auto' }, { id: 'plan' }],
        },
      },
    })
    return
  }

  if (msg.method === 'session/set_mode') {
    send({
      method: 'session/update',
      params: {
        sessionId: activeSessionId,
        update: { sessionUpdate: 'current_mode_update', currentModeId: msg.params.modeId },
      },
    })
    send({ id: msg.id, result: {} })
    return
  }

  if (msg.method === 'session/set_model' || msg.method === 'session/set_config_option') {
    if (cfg.failSetModel && msg.method === 'session/set_model') {
      send({ id: msg.id, error: { code: -32601, message: 'session/set_model not supported' } })
      return
    }
    if (msg.method === 'session/set_config_option') {
      send({
        method: 'session/update',
        params: { sessionId: activeSessionId, update: { sessionUpdate: 'config_option_update' } },
      })
    }
    send({ id: msg.id, result: {} })
    return
  }

  if (msg.method === 'session/close') {
    send({ id: msg.id, result: {} })
    return
  }

  if (msg.method === 'session/prompt') {
    promptCount += 1
    const promptText = msg.params?.prompt?.[0]?.text ?? ''

    if (Array.isArray(cfg.crashWithStderrChunks)) {
      let idx = 0
      const writeNext = () => {
        if (idx >= cfg.crashWithStderrChunks.length) {
          setTimeout(() => process.exit(cfg.crashExitCode ?? 1), 15)
          return
        }
        process.stderr.write(cfg.crashWithStderrChunks[idx++], () => {
          setTimeout(writeNext, 5)
        })
      }
      writeNext()
      return
    }

    if (cfg.errorResponse) {
      if (cfg.stderrBeforeError) process.stderr.write(cfg.stderrBeforeError + '\n')
      send({ id: msg.id, error: cfg.errorResponse })
      return
    }

    if (cfg.holdUntilCancel) {
      if (cfg.spawnGrandchild) {
        grandchild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
        log({ kind: 'grandchild', grandchildPid: grandchild.pid })
      }
      send({
        method: 'session/update',
        params: {
          sessionId: activeSessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'working...' } },
        },
      })
      holdPrompt = { id: msg.id }
      return
    }

    if (cfg.waitForSteer && promptCount === 1) {
      send({
        method: 'session/update',
        params: {
          sessionId: activeSessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Part1:' + promptText + ';' } },
        },
      })
      holdPrompt = { id: msg.id }
      return
    }

    if (cfg.waitForSteer && promptCount === 2) {
      send({
        method: 'session/update',
        params: {
          sessionId: activeSessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Part2:' + promptText } },
        },
      })
      if (holdPrompt) {
        send({ id: holdPrompt.id, result: { stopReason: 'end_turn' } })
        holdPrompt = null
      }
      send({ id: msg.id, result: { stopReason: 'end_turn' } })
      return
    }

    if (Array.isArray(cfg.permissionChecks)) {
      const checkPermission = async (check) => {
        const reply = await askClient('session/request_permission', {
          sessionId: activeSessionId,
          toolCall: check.toolCall,
          options: check.options ?? [
            { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
            { optionId: 'allow-always', name: 'Allow always', kind: 'allow_always' },
            { optionId: 'reject-once', name: 'Reject once', kind: 'reject_once' },
            { optionId: 'reject-always', name: 'Reject always', kind: 'reject_always' },
          ],
        })
        log({ kind: 'permission_result', title: check.toolCall.title, reply })
        return { title: check.toolCall.title, reply }
      }
      const decisions = []
      if (cfg.concurrentPermissionChecks) {
        decisions.push(...await Promise.all(cfg.permissionChecks.map(checkPermission)))
      } else {
        for (const check of cfg.permissionChecks) decisions.push(await checkPermission(check))
      }
      send({
        method: 'session/update',
        params: {
          sessionId: activeSessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: JSON.stringify(decisions) },
          },
        },
      })
      send({ id: msg.id, result: { stopReason: 'end_turn' } })
      return
    }

    if (cfg.emitUpdates) {
      for (const upd of cfg.emitUpdates) {
        send({
          method: 'session/update',
          params: { sessionId: activeSessionId, update: upd },
        })
      }
    }

    const chunks = cfg.chunks ?? ['Hello from ACP']
    for (const chunk of chunks) {
      send({
        method: 'session/update',
        params: {
          sessionId: activeSessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: chunk } },
        },
      })
    }

    send({ id: msg.id, result: { stopReason: 'end_turn' } })
    return
  }

  send({ id: msg.id, error: { code: -32601, message: 'Unknown method ' + msg.method } })
}

let buf = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buf += chunk
  let idx = buf.indexOf('\n')
  while (idx !== -1) {
    const line = buf.slice(0, idx).replace(/\r$/, '')
    buf = buf.slice(idx + 1)
    if (line.trim()) {
      const msg = JSON.parse(line)
      if (msg.method && msg.id === undefined) {
        log({ dir: 'in', kind: 'notification', method: msg.method, params: msg.params })
        if (msg.method === 'session/cancel' && holdPrompt && !cfg.ignoreCancel) {
          send({ id: holdPrompt.id, result: { stopReason: 'cancelled' } })
          holdPrompt = null
        }
      } else if (msg.method && msg.id !== undefined) {
        handleRequest(msg).catch((err) => {
          send({ id: msg.id, error: { code: -32603, message: err.message } })
        })
      } else if (msg.id !== undefined && pendingClientReplies.has(msg.id)) {
        const waiter = pendingClientReplies.get(msg.id)
        pendingClientReplies.delete(msg.id)
        if (msg.error) waiter.reject(new Error(msg.error.message))
        else waiter.resolve(msg.result)
      }
    }
    idx = buf.indexOf('\n')
  }
})

process.stdin.on('end', () => {
  if (!cfg.ignoreCancel) {
    process.exit(0)
  }
})
`

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== 'ESRCH'
  }
}

describe('ACP plugin adapter', () => {
  let tempDir = ''
  let mockServerPath = ''
  let caseCounter = 0

  before(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'batonops-acp-test-'))
    mockServerPath = join(tempDir, 'mock-acp-server.cjs')
    await writeFile(mockServerPath, MOCK_SERVER_SOURCE, 'utf8')
  })

  after(async () => {
    if (tempDir) {
      await rm(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    }
  })

  async function makeScenario(config: Record<string, unknown>, profileOverrides: Partial<Profile> = {}) {
    const id = ++caseCounter
    const cfgPath = join(tempDir, `scenario-${id}.json`)
    const tracePath = join(tempDir, `trace-${id}.jsonl`)
    await writeFile(cfgPath, JSON.stringify(config), 'utf8')
    await writeFile(tracePath, '', 'utf8')

    const profile: Profile = {
      id: `acp-test-${id}`,
      name: `ACP Test ${id}`,
      adapter: 'acp',
      acpPreset: 'custom',
      acpBin: process.execPath,
      acpArgs: JSON.stringify([mockServerPath, cfgPath, tracePath]),
      permissionMode: 'workspace-write',
      ...profileOverrides,
    }

    const readTrace = async () => {
      const content = await readFile(tracePath, 'utf8')
      return content
        .split('\n')
        .map(line => line.trim())
        .filter(Boolean)
        .map(line => JSON.parse(line))
    }

    return { profile, readTrace }
  }

  function createRunContext(
    profile: Profile,
    prompt: string,
    opts: { sessionId?: string; signal?: AbortSignal; onEvent?: (ev: AdapterEvent) => void } = {},
  ) {
    const events: AdapterEvent[] = []
    let boundControls: Controls = {}
    const controller = new AbortController()
    const ctx: RunContext = {
      cwd: tempDir,
      prompt,
      sessionId: opts.sessionId,
      profile,
      signal: opts.signal ?? controller.signal,
      emit(event) {
        events.push(event)
        opts.onEvent?.(event)
      },
      bind(controls) {
        boundControls = controls
      },
    }
    return {
      ctx,
      events,
      controller,
      getControls: () => boundControls,
    }
  }

  it('1. Registry discovers and loads plugins/acp/adapter.json with expected profileFields', async () => {
    const registry = new Registry()
    assert.equal(registry.has('acp'), true)
    assert.equal(registry.defaults().acp, true)
    assert.deepEqual(registry.profileFields('acp'), {
      acpPreset: 'string',
      acpBin: 'string',
      acpArgs: 'string',
      acpMode: 'string',
      acpAppDataDir: 'string',
      acpProject: 'string',
      acpSandbox: 'boolean',
    })

    const loaded = await registry.load('acp')
    assert.equal(loaded.id, 'acp')
    assert.equal(typeof loaded.probe, 'function')
    assert.equal(typeof loaded.run, 'function')
    assert.equal(typeof loaded.getSessionAccess, 'function')
    assert.equal(typeof loaded.performSessionAction, 'function')
  })

  it('2. probe detects version, reports helpful install hint when missing, and resolves Windows %LOCALAPPDATA%\\agy\\bin\\agy.exe fallback', async () => {
    // 2a. Valid executable version detection (using node.exe as executable supporting --version)
    const okProbe = await adapter.probe({
      id: 'acp-ok',
      name: 'ACP OK',
      adapter: 'acp',
      acpPreset: 'custom',
      acpBin: process.execPath,
    })
    assert.equal(okProbe.available, true)
    assert.match(okProbe.version ?? '', /^\d+\.\d+\.\d+/)
    assert.deepEqual(okProbe.capabilities, [...ACP_CAPABILITIES])

    // 2b. Missing antigravity binary gives install + login hint
    const missingResolved = await resolveAcpExecutable(
      { id: 'acp-miss', name: 'Missing', adapter: 'acp', acpPreset: 'antigravity' },
      {
        env: { PATH: '', LOCALAPPDATA: join(tempDir, 'nonexistent-localappdata') },
        platform: 'win32',
        checkExecutable: async () => undefined,
      },
    ).catch(err => err as Error)
    assert.ok(missingResolved instanceof Error)
    assert.equal(missingResolved.message, ANTIGRAVITY_INSTALL_HINT)
    assert.match(missingResolved.message, /irm https:\/\/antigravity\.google\/cli\/install\.ps1 \| iex/)
    assert.match(missingResolved.message, /agy login/)

    // 2c. Windows %LOCALAPPDATA%\agy\bin\agy.exe fallback resolution + real probe execution
    const fakeLocalAppData = join(tempDir, 'fake-localappdata')
    const fakeAgyDir = join(fakeLocalAppData, 'agy', 'bin')
    const fakeAgyExe = join(fakeAgyDir, 'agy.exe')
    await mkdir(fakeAgyDir, { recursive: true })
    await copyFile(process.execPath, fakeAgyExe)

    const fallback = await resolveAcpExecutable(
      { id: 'acp-fallback', name: 'Fallback', adapter: 'acp', acpPreset: 'antigravity' },
      {
        env: { PATH: '', LOCALAPPDATA: fakeLocalAppData },
        platform: 'win32',
      },
    )
    assert.equal(fallback.source, 'windows-localappdata')
    assert.equal(fallback.bin.toLowerCase(), fakeAgyExe.toLowerCase())

    // Also test adapter.probe with missing custom binary returns friendly unavailable Probe
    const unavailableProbe = await adapter.probe({
      id: 'acp-bad',
      name: 'Bad',
      adapter: 'acp',
      acpPreset: 'custom',
      acpBin: join(tempDir, 'definitely-missing-bin.exe'),
    })
    assert.equal(unavailableProbe.available, false)
    assert.deepEqual(unavailableProbe.capabilities, [])
    assert.match(unavailableProbe.message ?? '', /不存在或不可执行/)

    // probe must propagate assertAuthorized errors instead of swallowing them
    await assert.rejects(
      () =>
        adapter.probe(
          { id: 'acp-auth', name: 'Auth', adapter: 'acp', acpPreset: 'custom', acpBin: process.execPath },
          () => {
            throw new Error('AUTH_REQUIRED')
          },
        ),
      /AUTH_REQUIRED/,
    )
  })

  it('3. Full handshake: initialize -> session/new -> set_mode/set_model/set_config_option -> session/prompt -> streaming updates', async () => {
    const { profile, readTrace } = await makeScenario(
      {
        sessionId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
        emitUpdates: [
          { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '分析改动范围' } },
          { sessionUpdate: 'plan', entries: [{ content: '阅读协议并实现适配器', status: 'in_progress' }] },
          { sessionUpdate: 'tool_call', toolCallId: 'tc-1', title: 'Read src/contracts.ts', kind: 'read', status: 'in_progress' },
          { sessionUpdate: 'tool_call_update', toolCallId: 'tc-1', title: 'Read src/contracts.ts', status: 'completed' },
          { sessionUpdate: 'available_commands_update', availableCommands: [{ name: '/plan' }] },
          { sessionUpdate: 'usage_update', inputTokens: 120, outputTokens: 45, totalTokens: 165 },
        ],
        chunks: ['Hello ', 'Antigravity!'],
      },
      {
        model: 'Gemini Helium',
        effort: 'high',
        acpMode: 'auto',
        acpProject: 'BatonOps',
      },
    )

    const { ctx, events } = createRunContext(profile, '实现 ACP 适配器')
    const result = await adapter.run(ctx)

    assert.equal(result.sessionId, 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee')
    assert.equal(result.text, 'Hello Antigravity!')

    const trace = await readTrace()
    const methods = trace.filter((t: any) => t.kind === 'request').map((t: any) => t.method)
    assert.deepEqual(methods, [
      'initialize',
      'session/new',
      'session/set_mode',
      'session/set_model',
      'session/prompt',
      'session/close',
    ])

    const setModeReq = trace.find((t: any) => t.method === 'session/set_mode')
    assert.equal(setModeReq.params.modeId, 'auto')
    const setModelReq = trace.find((t: any) => t.method === 'session/set_model')
    assert.equal(setModelReq.params.modelId, 'gemini-helium-high')

    assert.ok(events.some(e => e.type === 'session' && e.sessionId === result.sessionId && e.data?.project === 'BatonOps'))
    const assistantEvents = events.filter(e => e.type === 'assistant')
    assert.equal(assistantEvents.length, 1, 'Chunks in one turn should coalesce into one assistant event')
    assert.equal(assistantEvents[0].message, 'Hello Antigravity!')
    assert.ok(events.some(e => e.type === 'activity' && e.data?.phase === 'tool_call' && e.message.includes('Read src/contracts.ts')))
    assert.ok(events.some(e => e.type === 'usage' && e.data?.totalTokens === 165))
    assert.equal(
      events.some(e => e.data?.phase === 'available_commands_update' || e.data?.phase === 'config_option_update'),
      false,
      'Handshake noise updates should not emit activity events',
    )

    // Also test set_config_option path when server uses configOptions (or set_model unsupported)
    const { profile: cfgProfile, readTrace: readCfgTrace } = await makeScenario(
      {
        availableModels: [],
        chunks: ['Configured via configOptions'],
      },
      {
        model: 'Gemini Neon',
        effort: 'xhigh',
      },
    )
    const cfgRun = createRunContext(cfgProfile, '测试 configOptions')
    const cfgResult = await adapter.run(cfgRun.ctx)
    assert.equal(cfgResult.text, 'Configured via configOptions')

    const cfgTrace = await readCfgTrace()
    const configCalls = cfgTrace.filter((t: any) => t.method === 'session/set_config_option').map((t: any) => t.params)
    assert.deepEqual(configCalls, [
      { sessionId: cfgResult.sessionId, configId: 'model', value: 'gemini-4-neon' },
      { sessionId: cfgResult.sessionId, configId: 'thought_level', value: 'xhigh' },
    ])

    // Verify matchModelAndEffort helper handles full modelId directly too
    const directPlan = matchModelAndEffort(
      'gemini-4-neon-high',
      undefined,
      [{ modelId: 'gemini-4-neon-high', name: 'Gemini Neon (High)' }],
      [],
    )
    assert.equal(directPlan.strategy, 'set_model')
    assert.equal(directPlan.modelId, 'gemini-4-neon-high')
  })

  for (const permissionMode of ['workspace-write', 'read-only'] as const) {
    it('M23-13 code-only ACP modes reach prompt under ' + permissionMode, async () => {
      const scenario = await makeScenario({
        modes: { currentModeId: 'code', availableModes: [{ id: 'code', name: 'Code' }] },
        configOptions: [],
        permissionChecks: [{ toolCall: { toolCallId: 'write', title: 'Edit demo.ts', kind: 'edit' } }],
      }, { permissionMode, acpMode: 'auto' })
      const { ctx, events } = createRunContext(scenario.profile, 'code-only modes')
      const result = await adapter.run(ctx)
      const trace = await scenario.readTrace()
      assert.ok(trace.some(entry => entry.method === 'session/prompt'))
      assert.ok(!trace.some(entry => entry.method === 'session/set_mode'))
      const readonly = permissionMode === 'read-only'
      assert.equal(events.some(e => e.type === 'diagnostic' && e.message.includes('通过权限回调强制执行只读拦截')), readonly)
      assert.equal(events.some(e => e.data?.phase === 'permission_readonly_deny'), readonly)
      assert.deepEqual(JSON.parse(result.text)[0].reply, {
        outcome: { outcome: 'selected', optionId: readonly ? 'reject-once' : 'allow-once' },
      })
    })
  }

  it('4. Permission policies: default workspace-write requires approval, auto allows, read-only hard-denies mutating/snake_case tools, and user approval allow/deny', async () => {
    // 4a. Default workspace-write (no acpMode, no approvalsReviewer) defaults to 'default' mode and emits approval
    const defaultScenario = await makeScenario(
      {
        permissionChecks: [
          { toolCall: { toolCallId: 'p-default', title: 'Write src/default.ts', kind: 'edit' } },
        ],
      },
      { permissionMode: 'workspace-write' },
    )
    const defaultRun = createRunContext(defaultScenario.profile, 'default approval test', {
      onEvent(ev) {
        if (ev.type === 'approval') {
          const reqId = ev.data?.requestId as string
          queueMicrotask(() => defaultRun.getControls().answer?.(reqId, 'approve'))
        }
      },
    })
    const defaultRes = await adapter.run(defaultRun.ctx)
    const defaultTrace = await defaultScenario.readTrace()
    const defaultSetMode = defaultTrace.find((t: any) => t.method === 'session/set_mode')
    assert.equal(defaultSetMode.params.modeId, 'default')
    assert.equal(defaultRun.events.filter(e => e.type === 'approval').length, 1)
    assert.deepEqual(JSON.parse(defaultRes.text)[0].reply, { outcome: { outcome: 'selected', optionId: 'allow-once' } })

    // 4b. Explicit auto mode automatically approves
    const autoScenario = await makeScenario(
      {
        permissionChecks: [
          { toolCall: { toolCallId: 'p1', title: 'Write src/demo.ts', kind: 'edit' } },
        ],
      },
      { permissionMode: 'workspace-write', acpMode: 'auto' },
    )
    const autoRun = createRunContext(autoScenario.profile, 'auto test')
    const autoRes = await adapter.run(autoRun.ctx)
    const autoDecisions = JSON.parse(autoRes.text)
    assert.deepEqual(autoDecisions[0].reply, { outcome: { outcome: 'selected', optionId: 'allow-once' } })

    // 4c. read-only mode forces default mode with strict permission guard:
    // hard-denies edit, mutating execute, redirection, and snake_case mutating titles,
    // while allowing strictly read-only tools and safe read-only inspection commands (git status/diff).
    const roScenario = await makeScenario(
      {
        permissionChecks: [
          { toolCall: { toolCallId: 'p-edit', title: 'Edit package.json', kind: 'edit' } },
          { toolCall: { toolCallId: 'p-exec', title: 'Run shell command', kind: 'execute' } },
          { toolCall: { toolCallId: 'p-git-commit', title: 'git commit -m "bad"', kind: 'execute', rawInput: { CommandLine: 'git commit -m "bad"' } } },
          { toolCall: { toolCallId: 'p-redir', title: 'echo x > a.txt', kind: 'execute', rawInput: { CommandLine: 'echo x > a.txt' } } },
          { toolCall: { toolCallId: 'p-snake-write', title: 'write_file src/a.ts', kind: 'read' } },
          { toolCall: { toolCallId: 'p-snake-run', title: 'run_command echo hi', kind: 'read' } },
          { toolCall: { toolCallId: 'p-read', title: 'read_file README.md', kind: 'read' } },
          { toolCall: { toolCallId: 'p-git-ro', title: 'git status --short; git diff --stat 76e8190 a00390b', kind: 'execute', rawInput: { CommandLine: 'git status --short; git diff --stat 76e8190 a00390b' } } },
          { toolCall: { toolCallId: 'p-regex-pipe', title: "Select-String -Path 'src\\*.ts' -Pattern 'FROM events|publish_acceptance_notes'", kind: 'execute', rawInput: { CommandLine: "Select-String -Path 'src\\*.ts' -Pattern 'FROM events|publish_acceptance_notes'" } } },
          { toolCall: { toolCallId: 'p-subshell', title: 'echo "$(rm -rf /)"', kind: 'execute', rawInput: { CommandLine: 'echo "$(rm -rf /)"' } } },
          { toolCall: { toolCallId: 'p-node-probe', title: 'node --disable-warning=ExperimentalWarning C:\\tmp\\probe.mjs', kind: 'execute', rawInput: { CommandLine: 'node --disable-warning=ExperimentalWarning C:\\tmp\\probe.mjs' } } },
          { toolCall: { toolCallId: 'p-herestring-probe', title: "@'\nconsole.log('ok')\n'@ | node --input-type=module", kind: 'execute', rawInput: { CommandLine: "@'\nconsole.log('ok')\n'@ | node --input-type=module" } } },
          { toolCall: { toolCallId: 'p-node-check', title: 'node scripts/check-design-tokens.mjs', kind: 'execute', rawInput: { CommandLine: 'node scripts/check-design-tokens.mjs' } } },
          { toolCall: { toolCallId: 'p-node-sync-check', title: 'node scripts/sync-design-tokens.mjs --check', kind: 'execute', rawInput: { CommandLine: 'node scripts/sync-design-tokens.mjs --check' } } },
          { toolCall: { toolCallId: 'p-node-sync-write', title: 'node scripts/sync-design-tokens.mjs', kind: 'execute', rawInput: { CommandLine: 'node scripts/sync-design-tokens.mjs' } } },
          { toolCall: { toolCallId: 'p-git-branch-create', title: 'git branch audit-sample', kind: 'execute', rawInput: { CommandLine: 'git branch audit-sample' } } },
          { toolCall: { toolCallId: 'p-git-config', title: 'git config --local user.name AuditSample', kind: 'execute', rawInput: { CommandLine: 'git config --local user.name AuditSample' } } },
          { toolCall: { toolCallId: 'p-git-update-ref', title: 'git update-ref refs/heads/audit HEAD', kind: 'execute', rawInput: { CommandLine: 'git update-ref refs/heads/audit HEAD' } } },
          { toolCall: { toolCallId: 'p-node-build', title: 'node build.js', kind: 'execute', rawInput: { CommandLine: 'node build.js' } } },
          { toolCall: { toolCallId: 'p-chain-evil', title: 'echo ok; git branch evil', kind: 'execute', rawInput: { CommandLine: 'echo ok; git branch evil' } } },
          { toolCall: { toolCallId: 'p-git-textconv', title: 'git diff --textconv', kind: 'execute', rawInput: { CommandLine: 'git diff --textconv' } } },
          { toolCall: { toolCallId: 'p-git-filters', title: 'git cat-file --filters HEAD:README.md', kind: 'execute', rawInput: { CommandLine: 'git cat-file --filters HEAD:README.md' } } },
          { toolCall: { toolCallId: 'p-title-only-exec', title: 'git status --short', kind: 'execute' } },
          { toolCall: { toolCallId: 'p-raw-argv-ok', title: 'Inspect status via argv', kind: 'execute', rawInput: { command: 'git', args: ['status', '--short'] } } },
          { toolCall: { toolCallId: 'p-raw-argv-filters', title: 'Inspect object with filters', kind: 'execute', rawInput: { command: 'git', args: ['cat-file', '--filters', 'HEAD:README.md'] } } },
        ],
      },
      {
        permissionMode: 'read-only',
        acpMode: 'auto', // Must be overridden by read-only!
        approvalsReviewer: 'auto_review', // Must be overridden by read-only!
      },
    )
    const roRun = createRunContext(roScenario.profile, 'readonly test')
    const roRes = await adapter.run(roRun.ctx)
    const roTrace = await roScenario.readTrace()
    const roSetMode = roTrace.find((t: any) => t.method === 'session/set_mode')
    assert.equal(roSetMode.params.modeId, 'default')
    const roDecisions = JSON.parse(roRes.text)
    assert.deepEqual(roDecisions[0].reply, { outcome: { outcome: 'selected', optionId: 'reject-once' } })
    assert.deepEqual(roDecisions[1].reply, { outcome: { outcome: 'selected', optionId: 'reject-once' } })
    assert.deepEqual(roDecisions[2].reply, { outcome: { outcome: 'selected', optionId: 'reject-once' } })
    assert.deepEqual(roDecisions[3].reply, { outcome: { outcome: 'selected', optionId: 'reject-once' } })
    assert.deepEqual(roDecisions[4].reply, { outcome: { outcome: 'selected', optionId: 'reject-once' } })
    assert.deepEqual(roDecisions[5].reply, { outcome: { outcome: 'selected', optionId: 'reject-once' } })
    assert.deepEqual(roDecisions[6].reply, { outcome: { outcome: 'selected', optionId: 'allow-once' } })
    assert.deepEqual(roDecisions[7].reply, { outcome: { outcome: 'selected', optionId: 'allow-once' } })
    assert.deepEqual(roDecisions[8].reply, { outcome: { outcome: 'selected', optionId: 'allow-once' } })
    assert.deepEqual(roDecisions[9].reply, { outcome: { outcome: 'selected', optionId: 'reject-once' } })
    assert.deepEqual(roDecisions[10].reply, { outcome: { outcome: 'selected', optionId: 'reject-once' } })
    assert.deepEqual(roDecisions[11].reply, { outcome: { outcome: 'selected', optionId: 'reject-once' } })
    assert.deepEqual(roDecisions[12].reply, { outcome: { outcome: 'selected', optionId: 'allow-once' } })
    assert.deepEqual(roDecisions[13].reply, { outcome: { outcome: 'selected', optionId: 'allow-once' } })
    assert.deepEqual(roDecisions[14].reply, { outcome: { outcome: 'selected', optionId: 'reject-once' } })
    assert.deepEqual(roDecisions[15].reply, { outcome: { outcome: 'selected', optionId: 'reject-once' } })
    assert.deepEqual(roDecisions[16].reply, { outcome: { outcome: 'selected', optionId: 'reject-once' } })
    assert.deepEqual(roDecisions[17].reply, { outcome: { outcome: 'selected', optionId: 'reject-once' } })
    assert.deepEqual(roDecisions[18].reply, { outcome: { outcome: 'selected', optionId: 'reject-once' } })
    assert.deepEqual(roDecisions[19].reply, { outcome: { outcome: 'selected', optionId: 'reject-once' } })
    assert.deepEqual(roDecisions[20].reply, { outcome: { outcome: 'selected', optionId: 'reject-once' } })
    assert.deepEqual(roDecisions[21].reply, { outcome: { outcome: 'selected', optionId: 'reject-once' } })
    assert.deepEqual(roDecisions[22].reply, { outcome: { outcome: 'selected', optionId: 'reject-once' } })
    assert.deepEqual(roDecisions[23].reply, { outcome: { outcome: 'selected', optionId: 'allow-once' } })
    assert.deepEqual(roDecisions[24].reply, { outcome: { outcome: 'selected', optionId: 'reject-once' } })

    // 4d. user mode emits approval event and forwards human approve & reject decisions
    const userScenario = await makeScenario(
      {
        permissionChecks: [
          { toolCall: { toolCallId: 'u1', title: 'Modify file A', kind: 'edit' } },
          { toolCall: { toolCallId: 'u2', title: 'Delete file B', kind: 'delete' } },
        ],
      },
      { permissionMode: 'workspace-write', approvalsReviewer: 'user' },
    )
    let approvalIndex = 0
    const userRun = createRunContext(userScenario.profile, 'user approval test', {
      onEvent(ev) {
        if (ev.type === 'approval') {
          const idx = ++approvalIndex
          const reqId = ev.data?.requestId as string
          const controls = userRun.getControls()
          queueMicrotask(() => {
            controls.answer?.(reqId, idx === 1 ? 'approve' : 'deny')
          })
        }
      },
    })
    const userRes = await adapter.run(userRun.ctx)
    const userDecisions = JSON.parse(userRes.text)
    assert.deepEqual(userDecisions[0].reply, { outcome: { outcome: 'selected', optionId: 'allow-once' } })
    assert.deepEqual(userDecisions[1].reply, { outcome: { outcome: 'selected', optionId: 'reject-once' } })
    assert.equal(userRun.events.filter(e => e.type === 'approval').length, 2)
    assert.equal(userRun.events.filter(e => e.data?.resolvedRequestId).length, 2)
  })

  it('5. session/load resume (including capability guard) and controls.send (ao steer)', async () => {
    // 5a. Server without loadSession capability fails explicitly instead of silently starting a new session
    const noLoad = await makeScenario({ loadSession: false })
    const noLoadRun = createRunContext(noLoad.profile, 'resume fail', { sessionId: 'existing-session-1' })
    await assert.rejects(() => adapter.run(noLoadRun.ctx), /未声明 loadSession 能力/)
    const noLoadTrace = await noLoad.readTrace()
    assert.equal(noLoadTrace.some((t: any) => t.method === 'session/new'), false)

    // 5b. session/load resumes cleanly without polluting output with replayed history, and controls.send steers mid-run
    const steerScenario = await makeScenario({
      loadSession: true,
      replayHistoryText: 'OLD_HISTORY_SHOULD_NOT_APPEAR',
      waitForSteer: true,
    })
    let steerSent = false
    const steerRun = createRunContext(steerScenario.profile, 'InitialTask', {
      sessionId: 'resume-session-42',
      onEvent(ev) {
        if (ev.type === 'activity' && ev.data?.phase === 'agent_message_streaming' && !steerSent) {
          steerSent = true
          const controls = steerRun.getControls()
          queueMicrotask(() => {
            controls.send?.('SteerDirective')
          })
        }
      },
    })
    const steerRes = await adapter.run(steerRun.ctx)
    assert.equal(steerRes.sessionId, 'resume-session-42')
    assert.equal(steerRes.text, 'Part1:InitialTask;Part2:SteerDirective')
    assert.equal(steerRes.text.includes('OLD_HISTORY_SHOULD_NOT_APPEAR'), false)
    assert.equal(steerRun.events.some(e => e.type === 'usage' && e.data?.totalTokens === 9999), false)
    assert.equal(steerRun.events.some(e => e.data?.toolCallId === 'old-tc'), false)
    assert.equal(steerRun.events.some(e => e.data?.phase === 'plan'), false)

    const steerTrace = await steerScenario.readTrace()
    const loadReq = steerTrace.find((t: any) => t.method === 'session/load')
    assert.equal(loadReq.params.sessionId, 'resume-session-42')
    const prompts = steerTrace.filter((t: any) => t.method === 'session/prompt').map((t: any) => t.params.prompt[0].text)
    assert.deepEqual(prompts, ['InitialTask', 'SteerDirective'])
  })

  it('6. AbortSignal sends session/cancel and terminates entire process tree with no orphan processes', async () => {
    const cancelScenario = await makeScenario({
      holdUntilCancel: true,
      spawnGrandchild: true,
      ignoreCancel: true, // Force tree termination fallback (taskkill /T /F on Windows)
    })

    const cancelRun = createRunContext(cancelScenario.profile, 'long task', {
      onEvent(ev) {
        if (ev.type === 'activity' && ev.data?.phase === 'agent_message_streaming') {
          setTimeout(() => cancelRun.controller.abort(), 60)
        }
      },
    })

    await assert.rejects(
      () => adapter.run(cancelRun.ctx),
      (err: any) => err?.code === 'CANCELLED',
    )

    const trace = await cancelScenario.readTrace()
    const cancelNotification = trace.find((t: any) => t.kind === 'notification' && t.method === 'session/cancel')
    assert.ok(cancelNotification, 'Expected session/cancel notification to be sent')

    const serverPid = trace[0]?.pid as number
    const grandchildEntry = trace.find((t: any) => t.kind === 'grandchild')
    assert.equal(typeof serverPid, 'number')
    assert.equal(typeof grandchildEntry?.grandchildPid, 'number')

    // Give OS a brief moment to reap handles, then verify both server and grandchild are gone
    await new Promise(resolve => setTimeout(resolve, 150))
    assert.equal(isPidAlive(serverPid), false, 'ACP server process should not remain alive')
    assert.equal(isPidAlive(grandchildEntry.grandchildPid), false, 'Grandchild process should not remain orphaned')
  })

  it('7. Maps 429 / RESOURCE_EXHAUSTED and quota errors to code RATE_LIMIT / QUOTA and emits quota event', async () => {
    // 7a. 429 / RESOURCE_EXHAUSTED -> RATE_LIMIT
    const rateScenario = await makeScenario({
      errorResponse: { code: 429, message: 'HTTP 429 RESOURCE_EXHAUSTED: rate limit exceeded' },
    })
    const rateRun = createRunContext(rateScenario.profile, 'trigger 429')
    await assert.rejects(
      () => adapter.run(rateRun.ctx),
      (err: any) => err?.code === 'RATE_LIMIT',
    )
    assert.ok(rateRun.events.some(e => e.type === 'quota' && e.data?.code === 'RATE_LIMIT'))

    // 7b. Quota exhausted -> QUOTA
    const quotaScenario = await makeScenario({
      errorResponse: { code: -32000, message: 'RESOURCE_EXHAUSTED: insufficient_quota for account' },
    })
    const quotaRun = createRunContext(quotaScenario.profile, 'trigger quota')
    await assert.rejects(
      () => adapter.run(quotaRun.ctx),
      (err: any) => err?.code === 'QUOTA',
    )
    assert.ok(quotaRun.events.some(e => e.type === 'quota' && e.data?.code === 'QUOTA'))

    // 7c. Benign stderr mentioning "quota" or line number "402" must NOT be misclassified as QUOTA
    const benignErr = classifyAcpError('SyntaxError in quota_helper.ts at line 402')
    assert.equal(benignErr.code, undefined)
    const http402Err = classifyAcpError('HTTP 402 Payment Required')
    assert.equal(http402Err.code, 'QUOTA')
  })

  it('8. Redacts credentials (including cross-chunk splits, quoted secrets, PKCS8 keys, and event data fields)', async () => {
    const rawSecretA = 'my super secret value with spaces'
    const rawSecretB = 'single quoted pass 123'
    const rawToken = 'sk-' + 'proj-secret1234567890abcdef'
    const rawBearer = 'eyJhbGciOiJIUzI1NiIs' + 'InR5cCI6IkpXVCJ9.payload.sig'
    const rawPem =
      '-----BEGIN ' + 'PKCS8 PRIVATE KEY-----\nMIIEvAIBADANBgkqhkiG9w0\n-----END ' + 'PKCS8 PRIVATE KEY-----'

    // Unit check redactText directly
    const redactedSample = redactText(
      `api_key="${rawSecretA}" password='${rawSecretB}' Authorization: Bearer ${rawBearer} key=${rawToken} https://alice:topsecret@example.com/repo ${rawPem}`,
    )
    assert.equal(redactedSample.includes(rawSecretA), false)
    assert.equal(redactedSample.includes(rawSecretB), false)
    assert.equal(redactedSample.includes(rawToken), false)
    assert.equal(redactedSample.includes(rawBearer), false)
    assert.equal(redactedSample.includes('topsecret'), false)
    assert.equal(redactedSample.includes('MIIEvAIBADANBgkqhkiG9w0'), false)
    assert.match(redactedSample, /\[已隐藏\]/)

    // End-to-end check: cross-chunk secrets in assistant output + secrets in tool_call/approval/usage data fields
    const leakScenario = await makeScenario(
      {
        emitUpdates: [
          {
            sessionUpdate: 'tool_call',
            toolCallId: `tc-Bearer ${rawBearer}`,
            title: `curl -H "Authorization: Bearer ${rawBearer}" --api-key "${rawSecretA}"`,
            kind: 'execute',
            status: `api_key="${rawSecretA}"`,
          },
          {
            sessionUpdate: 'usage_update',
            totalTokens: 10,
            cost: { amount: 0.01, currency: `token=${rawToken}` },
          },
        ],
        chunks: [
          'Result with split token: sk-',
          'proj-secret1234567890abcdef and password="alpha ',
          'secret_tail" finished.',
        ],
      },
      { permissionMode: 'workspace-write', acpMode: 'auto' },
    )

    const leakRun = createRunContext(leakScenario.profile, 'redact cross-chunk test')
    const leakResult = await adapter.run(leakRun.ctx)
    const serializedEvents = JSON.stringify(leakRun.events)

    for (const secret of [rawSecretA, rawBearer, rawToken, 'alpha secret_tail']) {
      assert.equal(serializedEvents.includes(secret), false, `Events leaked secret: ${secret}`)
      assert.equal(leakResult.text.includes(secret), false, `Return text leaked secret: ${secret}`)
    }
    const assistantEvents = leakRun.events.filter(e => e.type === 'assistant')
    assert.equal(assistantEvents.length, 1)
    assert.match(assistantEvents[0].message, /\[已隐藏\]/)

    // Also verify approval event redaction on quoted secrets and optionId
    const approvalLeak = await makeScenario(
      {
        permissionChecks: [
          {
            toolCall: {
              toolCallId: `perm-${rawToken}`,
              title: `Run export token="${rawSecretA}" password='${rawSecretB}'`,
              kind: 'execute',
            },
          },
        ],
      },
      { permissionMode: 'workspace-write', approvalsReviewer: 'user' },
    )
    const approvalRun = createRunContext(approvalLeak.profile, 'redact approval test', {
      onEvent(ev) {
        if (ev.type === 'approval') {
          const reqId = ev.data?.requestId as string
          queueMicrotask(() => approvalRun.getControls().answer?.(reqId, 'approve'))
        }
      },
    })
    const approvalRes = await adapter.run(approvalRun.ctx)
    const approvalSerialized = JSON.stringify(approvalRun.events)
    for (const secret of [rawSecretA, rawSecretB, rawToken]) {
      assert.equal(approvalSerialized.includes(secret), false, `Approval events leaked secret: ${secret}`)
      assert.equal(approvalRes.text.includes(secret), false, `Approval result leaked secret: ${secret}`)
    }
  })

  it('9. Validates acpAppDataDir and acpMode security (default, valid passthrough, empty omission, traversal/shell/control-char rejection)', () => {
    // Default Antigravity app-data-dir
    const defaultArgs = buildAcpArgs({
      id: 'ag-default',
      name: 'AG Default',
      adapter: 'acp',
    })
    assert.deepEqual(defaultArgs, [
      'acp',
      '--stdio',
      '--process-per-session',
      '--sandbox',
      '--app-data-dir',
      DEFAULT_ANTIGRAVITY_APP_DATA_DIR,
    ])

    // Custom safe acpAppDataDir + acpSandbox: false
    const customArgs = buildAcpArgs({
      id: 'ag-custom',
      name: 'AG Custom',
      adapter: 'acp',
      acpAppDataDir: 'my-isolated-archive',
      acpSandbox: false,
      acpArgs: '--verbose --tag "team alpha"',
    })
    assert.deepEqual(customArgs, [
      'acp',
      '--stdio',
      '--process-per-session',
      '--app-data-dir',
      'my-isolated-archive',
      '--verbose',
      '--tag',
      'team alpha',
    ])

    // Explicit empty string omits --app-data-dir
    const omittedArgs = buildAcpArgs({
      id: 'ag-empty',
      name: 'AG Empty',
      adapter: 'acp',
      acpAppDataDir: '',
    })
    assert.deepEqual(omittedArgs, ['acp', '--stdio', '--process-per-session', '--sandbox'])

    // Reject path traversal, control characters, leading dash, and shell metacharacters
    assert.throws(() => validateAppDataDir('../escape'), /路径穿越/)
    assert.throws(() => validateAppDataDir('foo\\..\\bar'), /路径穿越/)
    assert.throws(() => validateAppDataDir('bad\ndir'), /控制字符/)
    assert.throws(() => validateAppDataDir('bad\0dir'), /控制字符/)
    assert.throws(() => validateAppDataDir('--injected-flag'), /连字符/)
    assert.throws(() => validateAppDataDir('dir;whoami'), /特殊字符/)
    assert.throws(() => validateAppDataDir('dir&echo'), /特殊字符/)
    assert.throws(() => validateAppDataDir('dir|cat'), /特殊字符/)
    assert.throws(() => validateAppDataDir('$(id)'), /特殊字符/)
    assert.throws(() => validateAppDataDir('`id`'), /特殊字符/)
    assert.throws(
      () =>
        buildAcpArgs({
          id: 'ag-bad',
          name: 'AG Bad',
          adapter: 'acp',
          acpAppDataDir: '../outside',
        }),
      /路径穿越/,
    )

    // validateAcpMode checks
    assert.equal(validateAcpMode(undefined), undefined)
    assert.equal(validateAcpMode('  auto  '), 'auto')
    assert.throws(() => validateAcpMode(123 as unknown), /字符串/)
    assert.throws(() => validateAcpMode('auto\nplan'), /无效字符/)
    assert.throws(() => validateAcpMode('a'.repeat(81)), /长度超限/)
  })

  it('10. getSessionAccess and performSessionAction expose read-only copy-id and agy resume command with app-data-dir', async () => {
    const run = {
      id: 'run-1',
      cwd: tempDir,
      status: 'succeeded',
      active: false,
      sessionId: '12345678-1234-4123-8123-123456789abc',
      profile: {
        id: 'ag-1',
        name: 'Antigravity',
        adapter: 'acp',
        acpPreset: 'antigravity',
      },
    }

    const access = await adapter.getSessionAccess!(run, tempDir)
    assert.match(access.mode, /Antigravity ACP/)
    assert.deepEqual(
      access.actions.map(a => a.id),
      ['copy-id', 'copy-resume'],
    )

    const copyId = await adapter.performSessionAction!(run, 'copy-id', tempDir)
    assert.deepEqual(copyId, { kind: 'copy', text: run.sessionId })

    // Default antigravity preset includes default --app-data-dir antigravity-batonops
    const copyResumeDefault = await adapter.performSessionAction!(run, 'copy-resume', tempDir)
    assert.deepEqual(copyResumeDefault, {
      kind: 'copy',
      text: `agy -r ${run.sessionId} --app-data-dir ${DEFAULT_ANTIGRAVITY_APP_DATA_DIR}`,
    })

    // Explicit empty acpAppDataDir omits --app-data-dir
    const copyResumeEmpty = await adapter.performSessionAction!(
      { ...run, profile: { ...run.profile, acpAppDataDir: '' } },
      'copy-resume',
      tempDir,
    )
    assert.deepEqual(copyResumeEmpty, { kind: 'copy', text: `agy -r ${run.sessionId}` })

    // Custom dir containing spaces is quoted safely
    const copyResumeQuoted = await adapter.performSessionAction!(
      { ...run, profile: { ...run.profile, acpAppDataDir: 'My Archive Dir' } },
      'copy-resume',
      tempDir,
    )
    assert.deepEqual(copyResumeQuoted, {
      kind: 'copy',
      text: `agy -r ${run.sessionId} --app-data-dir "My Archive Dir"`,
    })
  })

  it('11. P1-01: strict read-only inspection whitelist rejects all mutating/unproven commands and shell bypasses', () => {
    const allowed = [
      'git status --short',
      'git diff --stat HEAD~1',
      'git log -n 5 --oneline',
      'git show HEAD:package.json',
      'git rev-parse --verify HEAD',
      'git ls-tree -r --name-only HEAD',
      'git ls-files',
      'git cat-file -t HEAD',
      'git merge-base HEAD main',
      'git grep -n "ACP_CAPABILITIES"',
      'git log --grep "# --list" -n 1',
      'git describe --always',
      'git shortlog -sn',
      'git rev-list --count HEAD',
      'git branch',
      'git branch --show-current',
      'git branch --list',
      'git branch --list "ao/*"',
      'git branch --list "# --list"',
      'git branch --list --abbrev audit-sample',
      'git branch --abbrev=8 --list',
      'git branch --color=auto --list',
      'git branch --list --color audit-sample',
      'git branch --abbrev --color',
      'git branch -l audit-sample',
      'git branch audit-sample --list',
      'git branch --contains HEAD audit-sample',
      'git branch --no-contains=HEAD audit-sample',
      'git branch --merged HEAD audit-sample',
      'git branch --no-merged HEAD audit-sample',
      'git branch --points-at HEAD audit-sample',
      'git branch -a -v',
      'git branch -r',
      'git -C src status --short',
      'git --no-pager --no-optional-locks diff --stat',
      'git status --short && git diff --stat',
      'Get-Content package.json | Select-String version',
      "Select-String -Path 'src\\*.ts' -Pattern 'FROM events|publish_acceptance_notes'",
      'Get-ChildItem src',
      'Test-Path README.md',
      'rg "ACP_CAPABILITIES" plugins/acp',
      'findstr /S ACP "plugins\\acp\\*.ts"',
      'dir src',
      'type README.md',
      'ls -la',
      'cat README.md | head -n 5 | wc -l',
      'tail -n 20 README.md',
      'node -v',
      'node --version',
      'node scripts/check-design-tokens.mjs',
      'node scripts/check-token-contrast.mjs',
      'node scripts/sync-design-tokens.mjs --check',
      'node scripts/check-oss-readiness.mjs',
      'node --disable-warning=ExperimentalWarning scripts/check-oss-readiness.mjs',
    ]
    for (const cmd of allowed) {
      assert.equal(isReadOnlyInspectionCommand(cmd), true, `Expected read-only command to be allowed: ${cmd}`)
    }

    const denied = [
      '',
      "Select-String -Path src\\*.ts -Pattern 'FROM events|publish_acceptance_notes'",
      'findstr /S ACP plugins\\acp\\*.ts',
      'git add README.md',
      'git commit -m "x"',
      'git branch audit-sample',
      'git branch audit-sample # --list',
      'git branch --abbrev audit-sample # --list',
      'git branch audit-sample "# --list"',
      'git status # comment',
      'git status;# --list',
      '# git status',
      'git status\u2028git branch evil',
      'git branch -a audit-sample',
      'git branch -d tmp',
      'git branch -D tmp',
      'git branch -m old new',
      'git branch --abbrev audit-sample',
      'git branch --color audit-sample',
      'git branch --abbrev=8 audit-sample',
      'git branch --list --abbrev=loose',
      'git branch --list --color=loose',
      'git branch --list --contains HEAD --force audit-sample',
      'git branch --format=%(refname) audit-sample',
      'git branch --sort refname audit-sample',
      'git tag --list',
      'git config --local user.name AuditSample',
      'git update-ref refs/heads/audit HEAD',
      'git -c core.fsmonitor=evil status',
      'git --config-env=core.pager=X status',
      'git diff --output=leak.txt',
      'git diff --ext-diff',
      'git diff --textconv',
      'git show --textconv HEAD:README.md',
      'git log --textconv -n 1',
      'git cat-file --filters HEAD:README.md',
      'git cat-file --textconv HEAD:README.md',
      'git cat-file --smudge HEAD:README.md',
      'git diff --smudge',
      'git grep -O vim foo',
      'git grep -nO foo',
      'node build.js',
      'node -e "require(\'fs\').writeFileSync(\'x\',\'1\')"',
      'node --input-type=module',
      'node scripts/sync-design-tokens.mjs',
      'node scripts/check-design-tokens.mjs --extra',
      'python -c "print(1)"',
      'echo ok; git branch evil',
      'git status && git branch evil',
      'git status || git branch evil',
      'git status | tee out.txt',
      'git status > out.txt',
      'cat README.md >> out.txt',
      'rg --pre evil.sh pattern',
      'rg --pre=evil.sh pattern',
      'cat "unclosed',
      'cat "foo\\" ; git branch evil"',
      'cat "$(whoami)"',
      'cat "`whoami`"',
      'git status & git branch evil',
      'GIT_SSH_COMMAND=evil git status',
      '.\\git.exe status',
      'git status\ngit branch evil',
    ]
    for (const cmd of denied) {
      assert.equal(isReadOnlyInspectionCommand(cmd), false, `Expected command to be denied: ${cmd}`)
    }
  })

  it('R2-P1-01: ACP only approves read-only branch forms in both command text and argv', async () => {
    const cases = [
      { args: ['branch', '--abbrev', 'audit-sample'], expected: 'reject-once' },
      { args: ['branch', '--color', 'audit-sample'], expected: 'reject-once' },
      { args: ['branch', '--list', '--abbrev', 'audit-sample'], expected: 'allow-once' },
      { args: ['branch', '--abbrev=8', '--list'], expected: 'allow-once' },
    ]
    const permissionChecks = cases.flatMap(({args}, index) => [
      { toolCall: { title: 'Command ' + index, kind: 'execute', rawInput: { CommandLine: ['git', ...args].join(' ') } } },
      { toolCall: { title: 'Argv ' + index, kind: 'execute', rawInput: { command: 'git', args } } },
    ])
    const scenario = await makeScenario({ permissionChecks }, { permissionMode: 'read-only' })
    const { ctx, events } = createRunContext(scenario.profile, 'Git branch permission callback')
    await adapter.run(ctx)
    const replies = (await scenario.readTrace()).filter(entry => entry.kind === 'permission_result')
    assert.deepEqual(
      replies.map(entry => [entry.title, entry.reply]),
      permissionChecks.map(({toolCall}, index) => [
        toolCall.title, { outcome: { outcome: 'selected', optionId: cases[Math.floor(index / 2)].expected } },
      ]),
    )
    assert.equal(events.some(event => event.type === 'approval'), false)
  })

  it('R3-P1-01: ACP rejects unquoted shell comments across CommandLine and string args while preserving argv contract', async () => {
    const cases: Array<{ title: string; rawInput: Record<string, unknown>; expected: 'allow-once' | 'reject-once' }> = [
      { title: 'cmd-branch-hash', rawInput: { CommandLine: 'git branch audit-sample # --list' }, expected: 'reject-once' },
      { title: 'cmd-branch-abbrev-hash', rawInput: { CommandLine: 'git branch --abbrev audit-sample # --list' }, expected: 'reject-once' },
      { title: 'cmd-branch-list-abbrev', rawInput: { CommandLine: 'git branch --list --abbrev audit-sample' }, expected: 'allow-once' },
      { title: 'cmd-branch-abbrev-eq-list', rawInput: { CommandLine: 'git branch --abbrev=8 --list' }, expected: 'allow-once' },
      { title: 'cmd-log-quoted-hash', rawInput: { CommandLine: 'git log --grep "# --list" -n 1' }, expected: 'allow-once' },
      { title: 'cmd-branch-quoted-hash', rawInput: { CommandLine: 'git branch audit-sample "# --list"' }, expected: 'reject-once' },
      { title: 'str-args-branch-hash', rawInput: { command: 'git', args: 'branch audit-sample # --list' }, expected: 'reject-once' },
      { title: 'str-args-abbrev-hash', rawInput: { command: 'git', args: 'branch --abbrev audit-sample # --list' }, expected: 'reject-once' },
      { title: 'str-args-cmd-hash', rawInput: { command: 'git#', args: 'status' }, expected: 'reject-once' },
      { title: 'str-args-status-ok', rawInput: { command: 'git', args: 'status --short' }, expected: 'allow-once' },
      { title: 'only-str-args-hash', rawInput: { args: 'git branch audit-sample # --list' }, expected: 'reject-once' },
      { title: 'only-str-args-quoted-hash', rawInput: { args: 'git log --grep "# --list" -n 1' }, expected: 'allow-once' },
      { title: 'argv-positional-hash-list', rawInput: { command: 'git', args: ['branch', 'audit-sample', '# --list'] }, expected: 'reject-once' },
      { title: 'argv-branch-abbrev', rawInput: { command: 'git', args: ['branch', '--abbrev', 'audit-sample'] }, expected: 'reject-once' },
      { title: 'argv-literal-hash-and-list', rawInput: { command: 'git', args: ['branch', 'audit-sample', '#', '--list'] }, expected: 'allow-once' },
      { title: 'argv0-packed-hash-cmd', rawInput: { command: 'git branch audit-sample # --list', args: [] }, expected: 'reject-once' },
      { title: 'argv0-only-packed-hash', rawInput: { args: ['git branch audit-sample # --list'] }, expected: 'reject-once' },
      { title: 'argv-literal-escape', rawInput: { args: ['git', 'log', '--grep', '\\"foo # --bar'] }, expected: 'allow-once' },
      { title: 'command-control', rawInput: { command: 'git\n', args: ['status'] }, expected: 'reject-once' },
    ]
    for (const args of ['log --grep \\"foo # --bar', "log --grep \\'foo # --bar", 'status\\', 'status\\\n', 'status\n', 'status\u2028', '\rstatus']) {
      const command = 'git ' + args
      for (const rawInput of [{CommandLine:command}, {command:'git',args}, {args:command}, {args:[command]}]) {
        cases.push({ title:'unsafe-'+cases.length, rawInput, expected:'reject-once' })
      }
    }
    for (const edge of ['\n', '\r', '\u2029', '\t']) {
      for (const rawInput of [{CommandLine:edge+'git status'}, {args:edge+'git status'}, {args:['git','status'+edge]}]) {
        cases.push({ title:'control-'+cases.length, rawInput, expected:'reject-once' })
      }
    }
    const permissionChecks = cases.map(({ title, rawInput }) => ({
      toolCall: { title, kind: 'execute', rawInput },
    }))
    const scenario = await makeScenario({ permissionChecks }, { permissionMode: 'read-only' })
    const { ctx, events } = createRunContext(scenario.profile, 'R3-P1-01 comment boundary check')
    await adapter.run(ctx)
    const replies = (await scenario.readTrace()).filter(entry => entry.kind === 'permission_result')
    assert.deepEqual(
      replies.map(entry => [entry.title, entry.reply]),
      cases.map(({ title, expected }) => [title, { outcome: { outcome: 'selected', optionId: expected } }]),
    )
    assert.equal(events.some(event => event.type === 'approval'), false)
  })

  it('R2-P1-02/03: saving 调度审批 requires a human, and tightening the project blocks pending ACP allows', { timeout: 45000 }, async t => {
    const nativeOptions = [
      { optionId: 'native-grant', name: 'Grant once', kind: 'allow_once' },
      { optionId: 'native-remember', name: 'Remember approval', kind: 'allow_always' },
      { optionId: 'native-reject', name: 'Reject once', kind: 'reject_once' },
    ]
    const scenario = await makeScenario({
      concurrentPermissionChecks: true,
      permissionChecks: ['edit-a', 'edit-b'].map(toolCallId => ({
        toolCall: { toolCallId, title: 'Edit fixture ' + toolCallId, kind: 'edit' },
        options: nativeOptions,
      })),
    }, { permissionMode: 'read-only', acpMode: 'auto' })
    const root = join(tempDir, 'core-project')
    await initializePublication(root)
    git(root, ['config', 'user.name', 'AO Fixture'])
    git(root, ['config', 'user.email', 'fixture@localhost'])
    await writeFile(join(root, 'README.md'), 'ACP permission fixture\n')
    git(root, ['add', 'README.md'])
    git(root, ['commit', '-m', 'baseline'])

    const registry = new Registry()
    const acp = await registry.load('acp')
    const forwarded: string[] = []
    const questionAnswers: string[] = []
    let answerAcp: Controls['answer']
    registry.modules.set('acp', {
      ...acp,
      run(ctx) {
        return acp.run({
          ...ctx,
          bind(controls) {
            answerAcp = controls.answer
            ctx.bind({
              ...controls,
              async answer(id, value, authorize) {
                forwarded.push(value)
                if (id === 'fixture-question') {
                  authorize?.()
                  questionAnswers.push(value)
                  return
                }
                await controls.answer!(id, value, authorize)
              },
            })
            ctx.emit({ type: 'user_input', message: 'Fixture question', data: { requestId: 'fixture-question' } })
          },
        })
      },
    })
    const core = new Core(root, registry)
    t.after(async () => {
      const idle = new Promise<void>(resolve => { core.onIdleClose = resolve })
      await core.request('shutdown', { mode: 'stop' })
      await idle
      core.store.db.close()
    })
    await core.request('policy.save', { manualAcceptance: true })
    await core.request('project.settings', { permissionMode: 'workspace-write' })
    await core.request('profile.save', scenario.profile)
    const profiles = await core.request('profiles.state')
    const profile = profiles.profiles.find(item => item.id === scenario.profile.id)
    assert.equal(profile.acpMode, 'auto')
    const window: { boardProfiles?: any } = {}
    const source = await readFile(new URL('../../desktop/profiles.js', import.meta.url), 'utf8')
    runInNewContext(source, { window, console })
    const ui = window.boardProfiles
    const draft = ui.profileDraft(profile, 'edit', profiles)
    assert.equal(draft.approvalsReviewer, 'acp_auto')
    const payload = checkedCommand('profile.save',
      ui.profilePayload({ ...draft, permissionMode: 'workspace-write', approvalsReviewer: 'user' }))
    assert.equal(payload.approvalsReviewer, 'user')
    assert.equal(Object.hasOwn(payload, 'acpMode'), false)
    const saved = await core.request('profile.save', payload)
    assert.equal(saved.acpMode, undefined)

    const task = await core.request('task.create', {
      title: 'ACP pending approval fixture', prompt: 'Request permission', acceptance: 'Check ACP reply', profileId: saved.id,
    })
    await core.request('task.dispatch', { id: task.id })
    const waitForRun = async (condition: (run: any) => boolean) => {
      const deadline = Date.now() + 15000
      while (Date.now() < deadline) {
        const run = core.store.runs(task.id)[0]
        if (run?.status === 'failed') throw Error(run.error)
        if (run && condition(run)) return run
        await delay(25)
      }
      assert.fail('Timed out waiting for ACP run state')
    }
    const run = await waitForRun(run => run.pendingRequests.length === 3 || run.status === 'succeeded')
    assert.equal(run.profile.permissionMode, 'workspace-write')
    const pending = run.pendingRequests.filter(request => request.kind === 'approval')
    assert.equal(pending.length, 2, 'Both edits must wait for human approval')
    assert.equal((await scenario.readTrace()).filter(entry => entry.kind === 'permission_result').length, 0)
    assert.equal(core.store.events(0, task.id, 500).some(event => event.data?.phase === 'permission_auto_allow'), false)

    await core.request('project.settings', { permissionMode: 'read-only' })
    const decide = (requestId: string, value: string) => core.request('run.answer', { id: run.id, requestId, value })
    const requestId = pending.find(request => request.toolCallId === 'edit-a').requestId
    for (const decision of ['accept', 'acceptForSession', 'allow_once', 'allow_always', 'native-grant', 'native-remember', 'Grant once']) {
      await assert.rejects(decide(requestId, decision), /当前有效权限为只读/)
    }
    assert.deepEqual(forwarded, [], 'Core must reject before invoking adapter.answer')
    assert.ok(answerAcp)
    await assert.rejects(answerAcp(requestId, 'native-grant'), /只读配置不允许/)
    await assert.rejects(answerAcp(requestId, 'native-remember'), /只读配置不允许/)
    assert.equal(core.store.runs(task.id)[0].pendingRequests.length, 3)
    assert.equal((await scenario.readTrace()).filter(entry => entry.kind === 'permission_result').length, 0)

    assert.deepEqual(await decide('fixture-question', 'accept'), { answered: true })
    assert.deepEqual(questionAnswers, ['accept'])
    assert.deepEqual(await decide(requestId, 'decline'), { answered: true })
    const cancelId = pending.find(request => request.toolCallId === 'edit-b').requestId
    assert.deepEqual(await decide(cancelId, 'cancelled'), { answered: true })
    await waitForRun(run => run.status === 'succeeded')
    assert.deepEqual(forwarded, ['accept', 'decline', 'cancelled'])
    const trace = await scenario.readTrace()
    assert.equal(trace.find(entry => entry.method === 'session/set_mode').params.modeId, 'default')
    const replies = trace.filter(entry => entry.kind === 'permission_result')
    assert.deepEqual(replies.map(entry => [entry.title, entry.reply]), [
      ['Edit fixture edit-a', { outcome: { outcome: 'selected', optionId: 'native-reject' } }],
      ['Edit fixture edit-b', { outcome: { outcome: 'cancelled' } }],
    ])
  })

  it('12. P1-02: single-use approval NEVER escalates to allow_always across all 4 option combinations', async () => {
    const onlyAlways = [
      { optionId: 'allow-always', name: 'Allow always', kind: 'allow_always' },
      { optionId: 'reject-once', name: 'Reject once', kind: 'reject_once' },
    ]
    const onlyOnce = [
      { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
      { optionId: 'reject-once', name: 'Reject once', kind: 'reject_once' },
    ]
    const both = [
      { optionId: 'opt-once', name: 'Allow once', kind: 'allow_once' },
      { optionId: 'opt-always', name: 'Allow always', kind: 'allow_always' },
      { optionId: 'opt-reject', name: 'Reject once', kind: 'reject_once' },
      { optionId: 'opt-reject-always', name: 'Reject always', kind: 'reject_always' },
    ]
    const unknownOnly = [
      { optionId: 'custom-opt', name: 'Custom option', kind: 'unknown' },
    ]

    // 1. Only allow_always + reject_once: single-use replies must fail-closed to cancelled, never allow-always
    assert.deepEqual(mapAcpOptionsToDecisions(onlyAlways), ['acceptForSession', 'decline', 'cancelled'])
    for (const singleReply of ['allow_once', 'allow-once', 'allowed-once', 'approve', 'accept', 'allow', '允许一次']) {
      assert.deepEqual(
        parseApprovalReply(singleReply, onlyAlways, false),
        { outcome: 'cancelled' },
        `Single-use reply ${singleReply} must not escalate to allow_always`,
      )
    }
    assert.deepEqual(parseApprovalReply('acceptForSession', onlyAlways, false), { outcome: 'selected', optionId: 'allow-always' })
    assert.deepEqual(parseApprovalReply('allow_always', onlyAlways, false), { outcome: 'selected', optionId: 'allow-always' })
    assert.deepEqual(parseApprovalReply('decline', onlyAlways, false), { outcome: 'selected', optionId: 'reject-once' })
    assert.throws(() => parseApprovalReply('acceptForSession', onlyAlways, true), /只读配置不允许/)

    // 2. Only allow_once + reject_once
    assert.deepEqual(mapAcpOptionsToDecisions(onlyOnce), ['accept', 'decline', 'cancelled'])
    for (const singleReply of ['allow_once', 'allow-once', 'allowed-once', 'approve', 'accept', 'allow']) {
      assert.deepEqual(parseApprovalReply(singleReply, onlyOnce, false), { outcome: 'selected', optionId: 'allow-once' })
    }
    assert.deepEqual(parseApprovalReply('acceptForSession', onlyOnce, false), { outcome: 'cancelled' })
    assert.deepEqual(parseApprovalReply('allow_always', onlyOnce, false), { outcome: 'cancelled' })
    assert.deepEqual(parseApprovalReply('decline', onlyOnce, false), { outcome: 'selected', optionId: 'reject-once' })

    // 3. Both allow_once and allow_always (with custom optionIds)
    assert.deepEqual(mapAcpOptionsToDecisions(both), ['accept', 'acceptForSession', 'decline', 'cancelled'])
    assert.deepEqual(parseApprovalReply('accept', both, false), { outcome: 'selected', optionId: 'opt-once' })
    assert.deepEqual(parseApprovalReply('allow_once', both, false), { outcome: 'selected', optionId: 'opt-once' })
    assert.deepEqual(parseApprovalReply('acceptForSession', both, false), { outcome: 'selected', optionId: 'opt-always' })
    assert.deepEqual(parseApprovalReply('allow_always', both, false), { outcome: 'selected', optionId: 'opt-always' })
    assert.deepEqual(parseApprovalReply('decline', both, false), { outcome: 'selected', optionId: 'opt-reject' })
    assert.deepEqual(parseApprovalReply('reject_always', both, false), { outcome: 'selected', optionId: 'opt-reject-always' })
    assert.deepEqual(parseApprovalReply('cancelled', both, false), { outcome: 'cancelled' })

    // 4. Unknown options only
    assert.deepEqual(mapAcpOptionsToDecisions(unknownOnly), ['cancelled'])
    for (const reply of ['accept', 'allow_once', 'allow_always', 'acceptForSession', 'decline', 'cancelled']) {
      assert.deepEqual(parseApprovalReply(reply, unknownOnly, false), { outcome: 'cancelled' })
    }
    assert.deepEqual(parseApprovalReply('custom-opt', unknownOnly, false), { outcome: 'selected', optionId: 'custom-opt' })
    assert.throws(() => parseApprovalReply('custom-opt', unknownOnly, true), /只读配置不允许/)
    assert.throws(() => parseApprovalReply('invalid-choice', unknownOnly, false), /无法识别/)

    // 5. allow_always MUST NEVER be selected by display name (e.g. Confirm) or case-insensitive matching
    const strictAlways = [
      { optionId: 'Opt-Always', name: 'Confirm', kind: 'allow_always' },
      { optionId: 'reject-once', name: 'Reject once', kind: 'reject_once' },
    ]
    for (const rejectedReply of [
      'Confirm',
      'confirm',
      'opt-always',
      'OPT-ALWAYS',
      'ALLOW_ALWAYS',
      'acceptforsession',
      'allow-always',
      'always',
      '本会话允许',
    ]) {
      assert.throws(
        () => parseApprovalReply(rejectedReply, strictAlways, false),
        /无法识别/,
        `Reply ${rejectedReply} must not select allow_always`,
      )
    }
    assert.deepEqual(parseApprovalReply('allow_always', strictAlways, false), { outcome: 'selected', optionId: 'Opt-Always' })
    assert.deepEqual(parseApprovalReply('acceptForSession', strictAlways, false), { outcome: 'selected', optionId: 'Opt-Always' })
    assert.deepEqual(parseApprovalReply('Opt-Always', strictAlways, false), { outcome: 'selected', optionId: 'Opt-Always' })
    assert.throws(() => parseApprovalReply('Opt-Always', strictAlways, true), /只读配置不允许/)

    const untypedAlways = [
      { optionId: 'allow-always', name: 'Confirm' },
      { optionId: 'reject-once', name: 'Reject once' },
    ]
    assert.throws(() => parseApprovalReply('Confirm', untypedAlways, false), /无法识别/)
    assert.throws(() => parseApprovalReply('ALLOW-ALWAYS', untypedAlways, false), /无法识别/)
    assert.deepEqual(parseApprovalReply('allow-always', untypedAlways, false), { outcome: 'selected', optionId: 'allow-always' })

    // End-to-end check via adapter.run: server offers only [allow_always, reject_once] and user sends 'accept'
    const scenario = await makeScenario(
      {
        permissionChecks: [
          {
            toolCall: { toolCallId: 'p-only-always', title: 'Write secret.ts', kind: 'edit' },
            options: onlyAlways,
          },
          {
            toolCall: { toolCallId: 'p-only-always-session', title: 'Write session.ts', kind: 'edit' },
            options: onlyAlways,
          },
        ],
      },
      { permissionMode: 'workspace-write', approvalsReviewer: 'user' },
    )
    let callIdx = 0
    const seenApprovals: AdapterEvent[] = []
    const runCtx = createRunContext(scenario.profile, 'p1-02 e2e', {
      onEvent(ev) {
        if (ev.type === 'approval') {
          seenApprovals.push(ev)
          const idx = ++callIdx
          const reqId = ev.data?.requestId as string
          queueMicrotask(() => {
            runCtx.getControls().answer?.(reqId, idx === 1 ? 'accept' : 'acceptForSession')
          })
        }
      },
    })
    const res = await adapter.run(runCtx.ctx)
    const results = JSON.parse(res.text)
    assert.deepEqual(seenApprovals[0].data?.decisions, ['acceptForSession', 'decline', 'cancelled'])
    assert.deepEqual(seenApprovals[0].data?.options, ['acceptForSession', 'decline', 'cancelled'])
    assert.deepEqual(results[0].reply, { outcome: { outcome: 'cancelled' } })
    assert.deepEqual(results[1].reply, { outcome: { outcome: 'selected', optionId: 'allow-always' } })
  })

  it('13. P1-05: stderr redacts BEFORE truncation across 4096/8192 bounds, cross-chunk splits, nested escapes, and abnormal exits', async () => {
    const canary = 'TAIL_CANARY_SECRET_987654'

    // 13a. 4096 boundary: single line > 4096 and <= 8192 with credential value ending in TAIL_CANARY
    const r4096 = new StderrRedactor()
    const payload4096 = `error: api_key="${'A'.repeat(MAX_STDERR_CHARS + 200)}${canary}"\n`
    r4096.push(payload4096)
    r4096.flush()
    const tail4096 = r4096.tail()
    assert.equal(tail4096.includes(canary), false, '4096 boundary leaked TAIL_CANARY')
    assert.match(tail4096, /api_key=\[已隐藏\]/)

    // 13b. Exact 8192 boundary: full line length === MAX_STDERR_LINE_CHARS
    const rExact8192 = new StderrRedactor()
    const prefix = 'token="'
    const suffix = `${canary}"`
    const padLen = MAX_STDERR_LINE_CHARS - prefix.length - suffix.length
    const exactLine = `${prefix}${'B'.repeat(padLen)}${suffix}`
    assert.equal(exactLine.length, MAX_STDERR_LINE_CHARS)
    rExact8192.push(exactLine + '\n')
    rExact8192.flush()
    const tailExact8192 = rExact8192.tail()
    assert.equal(tailExact8192.includes(canary), false, 'Exact 8192 boundary leaked TAIL_CANARY')
    assert.match(tailExact8192, /token=\[已隐藏\]/)

    // 13c. Oversized no-newline line (> 8192 chars): conservatively replaced without leaking tail fragment
    const rOver8192 = new StderrRedactor()
    const overLine = `password="${'C'.repeat(MAX_STDERR_LINE_CHARS + 600)}${canary}"`
    rOver8192.push(overLine.slice(0, 3000))
    rOver8192.push(overLine.slice(3000, 7000))
    rOver8192.push(overLine.slice(7000))
    rOver8192.flush()
    const tailOver8192 = rOver8192.tail()
    assert.equal(tailOver8192.includes(canary), false, 'Oversized >8192 line leaked TAIL_CANARY')
    assert.match(tailOver8192, /\[stderr 超长片段已隐藏\]/)

    // 13d. Cross-chunk split credential + nested JSON escaping + multiline PEM & quoted secret
    const rChunks = new StderrRedactor()
    rChunks.push('prefix auth_token="chunk1_')
    rChunks.push('chunk2_')
    rChunks.push(`${canary}"\n`)
    rChunks.push(`{\\"api_key\\":\\"nested \\\\\\"escaped\\\\\\" ${canary}\\",\\"status\\":\\"ok\\"}\n`)
    rChunks.push(['-----BEGIN ', 'PRIVATE KEY-----\n'].join(''))
    rChunks.push(`MIIEvAIBADAN${canary}\n`)
    rChunks.push('-----END PRIVATE KEY-----\n')
    rChunks.push('client_secret="line1\n')
    rChunks.push(`line2_${canary}"\n`)
    rChunks.flush()
    const tailChunks = rChunks.tail()
    assert.equal(tailChunks.includes(canary), false, 'Cross-chunk / nested escape / multiline leaked TAIL_CANARY')
    assert.match(tailChunks, /auth_token=\[已隐藏\]/)
    assert.match(tailChunks, /\\"api_key\\":\[已隐藏\]/)

    // 13d-2. Oversized first line (>8192) opening multiline quoted secret -> subsequent line must remain redacted until closing quote
    const rOversizedFirst = new StderrRedactor()
    rOversizedFirst.push(`api_key="${'H'.repeat(MAX_STDERR_LINE_CHARS + 300)}\n`)
    rOversizedFirst.push(`line2_${canary}"\n`)
    rOversizedFirst.push('after_close_visible=ok\n')
    rOversizedFirst.flush()
    const tailOversizedFirst = rOversizedFirst.tail()
    assert.equal(tailOversizedFirst.includes(canary), false, 'Oversized first line leaked multiline TAIL_CANARY')
    assert.match(tailOversizedFirst, /\[stderr 超长片段已隐藏\]/)
    assert.match(tailOversizedFirst, /after_close_visible=ok/)

    // 13d-3. Oversized middle line (>8192) inside multiline quoted secret & nested escaped multiline secret must NOT clear state
    const rOversizedMiddle = new StderrRedactor()
    rOversizedMiddle.push('client_secret="first_line\n')
    rOversizedMiddle.push(`${'M'.repeat(MAX_STDERR_LINE_CHARS + 500)}\n`)
    rOversizedMiddle.push(`third_line_${canary}"\n`)
    rOversizedMiddle.push('{\\"api_key\\":\\"nested_line1 \\\\\\"inner\\\\\\" \n')
    rOversizedMiddle.push(`${'N'.repeat(MAX_STDERR_LINE_CHARS + 400)}\n`)
    rOversizedMiddle.push(`nested_line3_${canary}\\",\\"after\\":\\"safe\\"}\n`)
    rOversizedMiddle.flush()
    const tailOversizedMiddle = rOversizedMiddle.tail()
    assert.equal(tailOversizedMiddle.includes(canary), false, 'Oversized middle line leaked TAIL_CANARY')
    assert.equal(tailOversizedMiddle.includes('nested_line1'), false, 'Nested escaped multiline first line leaked')
    assert.match(tailOversizedMiddle, /\\"after\\":\\"safe\\"/)

    // 13d-4. Oversized middle line (>8192) inside PEM block must NOT clear inPrivateKey state
    const rOversizedPem = new StderrRedactor()
    rOversizedPem.push(['-----BEGIN ', 'PRIVATE KEY-----\n'].join(''))
    rOversizedPem.push(`${'P'.repeat(MAX_STDERR_LINE_CHARS + 500)}\n`)
    rOversizedPem.push(`PEM_BODY_${canary}\n`)
    rOversizedPem.push('-----END PRIVATE KEY-----\n')
    rOversizedPem.push('post_pem_status=ready\n')
    rOversizedPem.flush()
    const tailOversizedPem = rOversizedPem.tail()
    assert.equal(tailOversizedPem.includes(canary), false, 'Oversized PEM middle line leaked TAIL_CANARY')
    assert.match(tailOversizedPem, /post_pem_status=ready/)

    // 13e. Real ACP child process writing >4096, >8192, and oversized-multiline/PEM stderr chunks then exiting abnormally
    const crash4096 = await makeScenario({
      crashExitCode: 1,
      crashWithStderrChunks: [
        `fatal: api_key="${'D'.repeat(2500)}`,
        `${'E'.repeat(2200)}${canary}"\n`,
      ],
    })
    const crash4096Run = createRunContext(crash4096.profile, 'crash 4096')
    await assert.rejects(
      () => adapter.run(crash4096Run.ctx),
      (err: Error) => {
        assert.equal(err.message.includes(canary), false, `Abnormal exit (4096) leaked TAIL_CANARY: ${err.message}`)
        assert.match(err.message, /\[已隐藏\]/)
        return true
      },
    )

    const crashOver8192 = await makeScenario({
      crashExitCode: 1,
      crashWithStderrChunks: [
        `fatal: secret="${'F'.repeat(5000)}`,
        `${'G'.repeat(5000)}${canary}"`,
      ],
    })
    const crashOver8192Run = createRunContext(crashOver8192.profile, 'crash >8192')
    await assert.rejects(
      () => adapter.run(crashOver8192Run.ctx),
      (err: Error) => {
        assert.equal(err.message.includes(canary), false, `Abnormal exit (>8192) leaked TAIL_CANARY: ${err.message}`)
        assert.match(err.message, /\[stderr 超长片段已隐藏\]/)
        return true
      },
    )

    const crashMultilineOversized = await makeScenario({
      crashExitCode: 1,
      crashWithStderrChunks: [
        `fatal: {\\"api_key\\":\\"${'Q'.repeat(MAX_STDERR_LINE_CHARS + 200)}\n`,
        `unclosed_tail_${canary}`,
      ],
    })
    const crashMultilineRun = createRunContext(crashMultilineOversized.profile, 'crash multiline oversized')
    await assert.rejects(
      () => adapter.run(crashMultilineRun.ctx),
      (err: Error) => {
        assert.equal(err.message.includes(canary), false, `Abnormal exit (multiline oversized) leaked TAIL_CANARY: ${err.message}`)
        assert.match(err.message, /\[stderr 超长片段已隐藏\]/)
        return true
      },
    )

    const crashPemOversized = await makeScenario({
      crashExitCode: 1,
      crashWithStderrChunks: [
        ['-----BEGIN ', 'PRIVATE KEY-----\n'].join(''),
        `${'R'.repeat(MAX_STDERR_LINE_CHARS + 200)}\n`,
        `unclosed_pem_${canary}`,
      ],
    })
    const crashPemRun = createRunContext(crashPemOversized.profile, 'crash PEM oversized')
    await assert.rejects(
      () => adapter.run(crashPemRun.ctx),
      (err: Error) => {
        assert.equal(err.message.includes(canary), false, `Abnormal exit (PEM oversized) leaked TAIL_CANARY: ${err.message}`)
        assert.match(err.message, /\[stderr 超长片段已隐藏\]/)
        return true
      },
    )

    // classifyAcpError with nested escaped JSON in error payload must not leak TAIL_CANARY
    const classified = classifyAcpError(
      { code: -32000, message: `{\\"api_key\\":\\"inner ${canary}\\",\\"reason\\":\\"failed\\"}` },
      tail4096,
    )
    assert.equal(classified.message.includes(canary), false)
    assert.match(classified.message, /\[已隐藏\]/)
  })
})
