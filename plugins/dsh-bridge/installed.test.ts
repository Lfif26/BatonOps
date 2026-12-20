import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { once } from 'node:events'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createBridgeLaunch, inspectBridge } from './index.ts'

// The SDK worker targets Desktop. Other installations can supply their public DSH node_modules.
const desktop = process.env.DSH_DESKTOP_ROOT || 'E:/DSH_Desktop'
const standalone = process.env.DSH_BRIDGE_TEST_MODULES
const exe = standalone ? process.execPath : join(desktop, 'DeepSeek Harness.exe')
const modules = standalone || join(desktop, 'resources', 'app.asar', 'dsh', 'node_modules')
const skip = !standalone && !process.env.DSH_DESKTOP_ROOT && !existsSync(exe) && '未指定已安装的 DSH 0.2.x 运行时'

for (const withMeter of [false, true]) {
  test(`已安装 DSH 通过 Cordis overlay 加载：${withMeter ? '同宿主费用与失败插件' : '无费用服务'}`,
    { skip, timeout: 30000 }, async t => {
      const launch = await createBridgeLaunch()
      const env = { ...launch.env, ELECTRON_RUN_AS_NODE: '1',
        SystemRoot: process.env.SystemRoot, PATH: process.env.PATH }
      const meterDir = withMeter ? process.env.DSH_BRIDGE_TEST_METER : undefined
      const child = spawn(exe, [fileURLToPath(new URL('./test/boot.mjs', import.meta.url)), modules,
        ...(meterDir ? [meterDir] : [])], { env, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe', 'ipc'] })
      let stderr = ''
      child.stderr!.on('data', part => { stderr = (stderr + part).slice(-16000) })
      const exit = once(child, 'exit')
      t.after(async () => {
        if (child.exitCode === null && child.signalCode === null) child.kill()
        await exit
      })
      async function message() {
        return Promise.race([once(child, 'message').then(([value]) => value), exit.then(() => {
          // Only classify fixture startup failures. Third-party stderr can contain unrelated data.
          const reason = /Upstream source mismatch/.test(stderr) ? '上游指纹不符' :
            /EACCES|EPERM/.test(stderr) ? '测试来源读取受限' : 'DSH 测试宿主提前退出'
          throw new Error(reason)
        })])
      }
      assert.equal((await message()).ready, true)
      const ready = message()
      child.send({ withMeter, overlay: launch.overlay })
      const host = await ready
      assert.equal(host.health, withMeter ? 'ok' : 'missing_service')
      t.diagnostic(`DSH ${host.version}；费用来源 ${host.upstream ? '固定提交聚合实现 + 受控账本' : withMeter ? '受控同宿主服务' : '未加载'}`)
      const inspect = (sessionId?: string) => inspectBridge({ ...launch.connection, sessionId })
      const base = await inspect()
      assert.equal(base.version, 1)
      assert.deepEqual(base.capabilities, { sessionCost: withMeter, pluginHealth: true, balance: withMeter })
      assert.equal(base.cost, null)
      if (withMeter) {
        assert.equal(base.balance?.amount, 12.5)
        assert.equal(base.balance?.currency, 'CNY')
        assert.equal(base.balance?.source, 'dsh-cost-meter')
        assert.ok(Number.isFinite(base.balance?.fetchedAt) && base.balance!.fetchedAt > 0)
        assert.doesNotMatch(JSON.stringify(base), /controlled-private/)
        const realFailure = base.warnings.find(w => w.plugin === 'fixture-failing-plugin')
        assert.equal(realFailure?.code, 'plugin_failed')
        assert.match(realFailure!.message, /更新或手动关闭/)
        for (const [sessionId, amount, currency] of [['measured',7,'CNY'],['usd-only',0.25,'USD'],['zero',0,'USD']] as const) {
          const snapshot = await inspect(sessionId)
          assert.deepEqual(snapshot.cost, { sessionId, amount, currency, source: 'dsh-cost-meter' })
          assert.equal(snapshot.balance?.amount, 12.5)
          assert.equal(snapshot.balance?.currency, 'CNY')
        }
        assert.equal((await inspect('absent')).health, 'no_record')
        const failed = await inspect('fail')
        assert.ok(failed.warnings.some(w => w.plugin === 'dsh-cost-meter' && w.code === 'read_failed'))
        assert.equal((await inspect('measured')).health, 'ok')
      } else {
        assert.equal(base.balance, null)
        const absent = await inspect('measured')
        assert.equal(absent.health, 'missing_service')
        assert.equal(absent.balance, null)
        assert.deepEqual(absent.warnings, [])
      }
      await assert.rejects(inspectBridge({ ...launch.connection, token: 'A'.repeat(43) }), /身份校验/)
      child.send({ stop: true })
      assert.equal((await exit)[0], 0)
      await assert.rejects(inspect(), /未连接/)
    })
}
