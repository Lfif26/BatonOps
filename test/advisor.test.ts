import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { git } from '../src/git.ts'
import { Store } from '../src/store.ts'
import {
  ADVISOR_REFERENCE_LABEL,
  LEGACY_GEMINI_ADVISOR,
  MANUAL_ADVISOR,
  MAX_ADVISOR_FILES,
  advisorState,
  createAdvisorConsultation,
  saveAdvisorAnswer,
  suggestedAdvisorFiles,
  validateAdvisorFiles,
} from '../src/advisor.ts'

function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), 'ao-advisor-'))
  git(root, ['init', '-b', 'main'])
  git(root, ['config', 'user.name', 'AO Fixture'])
  git(root, ['config', 'user.email', 'fixture@localhost'])
  mkdirSync(path.join(root, 'docs'), {recursive: true})
  writeFileSync(path.join(root, '调度_Agent_Orchestrator_原始需求文档_v0.1.md'), '# 原始需求\n这是需求正文。\n')
  writeFileSync(path.join(root, 'README.md'), '# 项目\nREADME 正文。\n')
  writeFileSync(path.join(root, 'docs', '开发计划.md'), '# 开发计划\n计划正文。\n')
  writeFileSync(path.join(root, 'docs', '项目说明.md'), '# 项目说明\n中文文档。\n')
  writeFileSync(path.join(root, '.gitignore'), 'ignored\n')
  git(root, ['add', '.'])
  git(root, ['commit', '-m', 'baseline'])
  return root
}

function openStore(root: string) {
  return new Store(root)
}

function prepareLegacyAdvisorSchema(store: Store) {
  store.db.exec(`CREATE TABLE advisor_consultations (
    id TEXT PRIMARY KEY,
    requestId TEXT NOT NULL UNIQUE,
    question TEXT NOT NULL,
    files TEXT NOT NULL,
    prompt TEXT NOT NULL,
    status TEXT NOT NULL,
    revision INTEGER NOT NULL,
    currentAnswerId TEXT,
    createdAt TEXT NOT NULL,
    updatedAt TEXT NOT NULL,
    answeredAt TEXT
  );CREATE TABLE advisor_answers (
    id TEXT PRIMARY KEY,
    consultationId TEXT NOT NULL REFERENCES advisor_consultations(id),
    revision INTEGER NOT NULL,
    text TEXT NOT NULL,
    digest TEXT NOT NULL,
    requestId TEXT NOT NULL UNIQUE,
    createdAt TEXT NOT NULL,
    UNIQUE(consultationId,revision),
    UNIQUE(consultationId,digest)
  )`)
}

function legacyGeminiPrompt(question: string, files: string[]) {
  const fileLines = files.length ? files.map(file => '- ' + file).join('\n') : '（本次没有指定项目文件。）'
  return [
    '外部参考咨询 · Gemini Web · 4 Neon（手动咨询）',
    '发送方式\n这是一次手动网页咨询。请由用户自己在 Gemini Web 新建对话并上传下列项目文件，然后发送本段文字。调度服务不会上传文件、不会调用模型，也不需要 API 密钥。',
    '咨询问题\n' + question,
    '手动上传的项目文件（相对路径）\n' + fileLines,
    '回答要求\n- 只依据用户上传的文件和问题作答，并指明依据的文件路径。',
    '答复用途\n本次答复会被用户粘回调度并保存为“外部参考”。',
  ].join('\n\n')
}

test('外部 AI 咨询只保存路径和答复，默认建议来自真实项目文件', () => {
  const root = fixture()
  const store = openStore(root)
  try {
    const suggestions = suggestedAdvisorFiles(root)
    assert.deepEqual(suggestions, [
      '调度_Agent_Orchestrator_原始需求文档_v0.1.md',
      'README.md',
      'docs/开发计划.md',
    ])

    const beforeTasks = store.tasks().length
    const beforeRuns = store.runs().length
    const created = createAdvisorConsultation(store, {
      question: '请比较现有实现与原始需求，指出最值得先补的三处差距。',
      files: suggestions,
      requestId: 'create-001',
    })
    assert.equal(created.status, 'pending')
    assert.equal(created.statusLabel, '待回填')
    assert.equal(created.revision, 1)
    assert.equal(created.externalReference, true)
    assert.equal(created.canAccept, false)
    assert.equal(created.canMerge, false)
    assert.equal(created.referenceLabel, ADVISOR_REFERENCE_LABEL)
    assert.equal(created.modelId, MANUAL_ADVISOR.id)
    assert.equal(created.modelName, MANUAL_ADVISOR.name)
    assert.deepEqual(created.files, suggestions)
    assert.match(created.prompt, /外部 AI 咨询/)
    assert.match(created.prompt, /任意外部 AI/)
    assert.match(created.prompt, /不会上传文件、不会调用模型/)
    assert.match(created.prompt, /调度_Agent_Orchestrator_原始需求文档_v0\.1\.md/)
    assert.doesNotMatch(created.prompt, /这是需求正文/)
    assert.doesNotMatch(created.prompt, /Gemini Web/)
    assert.equal(store.tasks().length, beforeTasks)
    assert.equal(store.runs().length, beforeRuns)

    const retried = createAdvisorConsultation(store, {
      question: '请比较现有实现与原始需求，指出最值得先补的三处差距。',
      files: suggestions,
      requestId: 'create-001',
    })
    assert.equal(retried.id, created.id)

    const state = advisorState(store)
    assert.equal(state.capabilities.invokesModel, false)
    assert.equal(state.capabilities.uploadsFiles, false)
    assert.equal(state.capabilities.acceptsWork, false)
    assert.equal(state.capabilities.mergesGit, false)
    assert.equal(state.pending.length, 1)
    assert.equal(state.history.length, 0)
    assert.equal(state.counts.pending, 1)
    assert.equal(JSON.stringify(state).includes('apiKey'), false)
  } finally {
    store.db.close()
  }
})

test('新咨询默认记为外部 AI，也可以填写目标 AI 名称', () => {
  const root = fixture()
  const store = openStore(root)
  try {
    const generic = createAdvisorConsultation(store, {
      question: '默认记录应写成哪一种外部 AI？',
      files: ['README.md'],
      requestId: 'create-generic',
    })
    assert.equal(generic.modelId, MANUAL_ADVISOR.id)
    assert.equal(generic.modelName, MANUAL_ADVISOR.name)
    assert.match(generic.prompt, /目标外部 AI\n任意外部 AI（由用户选择）/)

    const targeted = createAdvisorConsultation(store, {
      question: '把材料转交给指定的外部 AI。',
      files: ['README.md'],
      target: 'ChatGPT',
      requestId: 'create-target',
    })
    assert.equal(targeted.modelId, MANUAL_ADVISOR.id)
    assert.equal(targeted.modelName, 'ChatGPT')
    assert.match(targeted.prompt, /外部 AI 咨询 · ChatGPT/)
    assert.match(targeted.prompt, /目标外部 AI\nChatGPT/)
    assert.match(targeted.prompt, /手动转交的项目文件（相对路径）/)

    const state = advisorState(store)
    assert.deepEqual(state.pending.map(item => item.modelName), ['ChatGPT', MANUAL_ADVISOR.name])
    assert.equal(JSON.stringify(state).includes('apiKey'), false)
  } finally {
    store.db.close()
  }
})

test('新咨询正文引用旧发送说明时仍保留填写的目标 AI', () => {
  const root = fixture()
  const store = openStore(root)
  try {
    const question = [
      '请核对我引用的旧说明是否仍然适用：',
      '发送方式',
      '这是一次手动网页咨询。请由用户自己在 Gemini Web 新建对话并上传下列项目文件，然后发送本段文字。',
    ].join('\n')
    const created = createAdvisorConsultation(store, {
      question,
      files: ['README.md'],
      target: 'Claude',
      requestId: 'create-quoted-legacy',
    })
    assert.equal(created.modelId, MANUAL_ADVISOR.id)
    assert.equal(created.modelName, 'Claude')
    assert.match(created.prompt, /外部 AI 咨询 · Claude/)
    assert.match(created.prompt, /目标外部 AI\nClaude/)
    assert.doesNotMatch(created.prompt, /任意外部 AI（由用户选择）/)
    const reopened = advisorState(store, {id: created.id})
    assert.equal(reopened.selected?.modelName, 'Claude')
    assert.match(String(reopened.selected?.prompt), /目标外部 AI\nClaude/)
  } finally {
    store.db.close()
  }
})

test('新咨询目标与旧 Gemini 显示名相同时，空目标重试仍算不同记录', () => {
  const root = fixture()
  const store = openStore(root)
  try {
    const created = createAdvisorConsultation(store, {
      question: '目标名称与旧来源同名的新咨询',
      files: ['README.md'],
      target: LEGACY_GEMINI_ADVISOR.name,
      requestId: 'create-same-legacy-name',
    })
    assert.equal(created.modelId, MANUAL_ADVISOR.id)
    assert.equal(created.modelName, LEGACY_GEMINI_ADVISOR.name)
    assert.throws(() => createAdvisorConsultation(store, {
      question: '目标名称与旧来源同名的新咨询',
      files: ['README.md'],
      target: '',
      requestId: 'create-same-legacy-name',
    }), /操作 ID/)
    const retried = createAdvisorConsultation(store, {
      question: '目标名称与旧来源同名的新咨询',
      files: ['README.md'],
      target: LEGACY_GEMINI_ADVISOR.name,
      requestId: 'create-same-legacy-name',
    })
    assert.equal(retried.id, created.id)
  } finally {
    store.db.close()
  }
})

test('空答复提示使用外部 AI 措辞', () => {
  const root = fixture()
  const store = openStore(root)
  try {
    const created = createAdvisorConsultation(store, {
      question: '空答复校验',
      files: ['README.md'],
      requestId: 'create-empty-answer',
    })
    assert.throws(() => saveAdvisorAnswer(store, {
      id: created.id,
      text: '  \n  ',
      expectedRevision: 1,
      requestId: 'answer-empty',
    }), /需要填写外部 AI 答复/)
  } finally {
    store.db.close()
  }
})

test('旧 Gemini 咨询补齐历史来源并保留已有答复版本', () => {
  const root = fixture()
  const store = openStore(root)
  try {
    prepareLegacyAdvisorSchema(store)
    store.db.prepare(`INSERT INTO advisor_consultations
      (id,requestId,question,files,prompt,status,revision,currentAnswerId,createdAt,updatedAt,answeredAt)
      VALUES(?,?,?,?,?,'answered',2,?,?,?,?)`).run(
      'ADV-legacy', 'create-legacy', '旧 Gemini 咨询', '["README.md"]',
      legacyGeminiPrompt('旧 Gemini 咨询', ['README.md']),
      'ADA-legacy', '2026-11-22T01:00:00.000Z', '2026-11-22T02:00:00.000Z', '2026-11-22T02:00:00.000Z'
    )
    store.db.prepare(`INSERT INTO advisor_answers
      (id,consultationId,revision,text,digest,requestId,createdAt)
      VALUES(?,?,?,?,?,?,?)`).run(
      'ADA-legacy', 'ADV-legacy', 2, '旧 Gemini 答复原文', 'legacy-digest', 'answer-legacy', '2026-11-22T02:00:00.000Z'
    )

    const state = advisorState(store, {id: 'ADV-legacy'})
    assert.equal(state.history.length, 1)
    assert.equal(state.history[0].modelId, LEGACY_GEMINI_ADVISOR.id)
    assert.equal(state.history[0].modelName, LEGACY_GEMINI_ADVISOR.name)
    assert.equal(state.history[0].answerCount, 1)
    assert.equal(state.selected?.revision, 2)
    assert.equal(state.selected?.answers.length, 1)
    assert.equal(state.selected?.answers[0].text, '旧 Gemini 答复原文')
    assert.doesNotMatch(String(state.selected?.prompt), /新建对话|Gemini Web|手动网页咨询/)
    assert.match(String(state.selected?.prompt), /外部 AI 咨询 · 外部 AI（手动咨询）/)
    assert.match(String(state.selected?.prompt), /任意外部 AI/)
    assert.equal(state.selected?.canAccept, false)
    assert.equal(state.selected?.canMerge, false)

    const reopened = advisorState(store, {id: 'ADV-legacy'})
    assert.equal(reopened.history[0].modelName, LEGACY_GEMINI_ADVISOR.name)
    assert.equal(reopened.selected?.answers.length, 1)
    assert.doesNotMatch(String(reopened.selected?.prompt), /新建对话|Gemini Web/)
    const stored = store.db.prepare('SELECT prompt FROM advisor_consultations WHERE id=?').get('ADV-legacy') as any
    assert.match(String(stored.prompt), /Gemini Web 新建对话/, '原始提示保留在数据库中')
  } finally {
    store.db.close()
  }
})

test('旧版创建的咨询用同一 requestId 重试时返回原记录并保留 Gemini 来源', () => {
  const root = fixture()
  const store = openStore(root)
  try {
    prepareLegacyAdvisorSchema(store)
    store.db.prepare(`INSERT INTO advisor_consultations
      (id,requestId,question,files,prompt,status,revision,currentAnswerId,createdAt,updatedAt,answeredAt)
      VALUES(?,?,?,?,?,'pending',1,NULL,?,?,NULL)`).run(
      'ADV-legacy-retry', 'create-legacy-retry', '旧版咨询重试', '["README.md"]',
      legacyGeminiPrompt('旧版咨询重试', ['README.md']),
      '2026-11-22T01:00:00.000Z', '2026-11-22T01:00:00.000Z'
    )

    const retried = createAdvisorConsultation(store, {
      question: '旧版咨询重试',
      files: ['README.md'],
      requestId: 'create-legacy-retry',
    })
    assert.equal(retried.id, 'ADV-legacy-retry')
    assert.equal(retried.modelId, LEGACY_GEMINI_ADVISOR.id)
    assert.equal(retried.modelName, LEGACY_GEMINI_ADVISOR.name)
    assert.doesNotMatch(retried.prompt, /新建对话|Gemini Web|手动网页咨询/)
    assert.match(retried.prompt, /外部 AI 咨询 · 外部 AI（手动咨询）/)
    assert.equal(retried.revision, 1)
    assert.equal(retried.answers.length, 0)
    assert.equal(store.db.prepare('SELECT COUNT(*) AS count FROM advisor_consultations').get().count, 1)
    assert.equal(advisorState(store).pending.length, 1)
    const stored = store.db.prepare('SELECT prompt FROM advisor_consultations WHERE id=?').get('ADV-legacy-retry') as any
    assert.match(String(stored.prompt), /Gemini Web 新建对话/, '原始提示保留在数据库中')

    const retriedFromBoard = createAdvisorConsultation(store, {
      question: '旧版咨询重试',
      files: ['README.md'],
      target: '',
      requestId: 'create-legacy-retry',
    })
    assert.equal(retriedFromBoard.id, 'ADV-legacy-retry')
    assert.equal(retriedFromBoard.modelName, LEGACY_GEMINI_ADVISOR.name)

    assert.throws(() => createAdvisorConsultation(store, {
      question: '旧版咨询重试',
      files: ['README.md'],
      target: 'ChatGPT',
      requestId: 'create-legacy-retry',
    }), /操作 ID/)
  } finally {
    store.db.close()
  }
})

test('旧 Gemini 待回填记录升级后预览和复制提示适用于任意外部 AI', () => {
  const root = fixture()
  const first = openStore(root)
  try {
    prepareLegacyAdvisorSchema(first)
    first.db.prepare(`INSERT INTO advisor_consultations
      (id,requestId,question,files,prompt,status,revision,currentAnswerId,createdAt,updatedAt,answeredAt)
      VALUES(?,?,?,?,?,'pending',1,NULL,?,?,NULL)`).run(
      'ADV-legacy-pending', 'create-legacy-pending', '旧 Gemini 待回填咨询', '["README.md"]',
      legacyGeminiPrompt('旧 Gemini 待回填咨询', ['README.md']),
      '2026-11-22T01:00:00.000Z', '2026-11-22T01:00:00.000Z'
    )
  } finally {
    first.db.close()
  }

  const second = openStore(root)
  try {
    const state = advisorState(second, {id: 'ADV-legacy-pending'})
    assert.equal(state.pending.length, 1)
    assert.equal(state.pending[0].modelId, LEGACY_GEMINI_ADVISOR.id)
    assert.equal(state.pending[0].modelName, LEGACY_GEMINI_ADVISOR.name)
    assert.equal(state.pending[0].status, 'pending')
    assert.equal(state.pending[0].revision, 1)
    assert.equal(state.pending[0].answerCount, 0)
    assert.doesNotMatch(state.pending[0].prompt, /新建对话|Gemini Web|手动网页咨询/)
    assert.match(state.pending[0].prompt, /外部 AI 咨询 · 外部 AI（手动咨询）/)
    assert.match(state.pending[0].prompt, /请由用户自己把下列项目文件和本段文字交给选定的外部 AI/)
    assert.match(state.pending[0].prompt, /旧 Gemini 待回填咨询/)
    assert.match(state.pending[0].prompt, /- README\.md/)
    const stored = second.db.prepare('SELECT prompt FROM advisor_consultations WHERE id=?').get('ADV-legacy-pending') as any
    assert.match(String(stored.prompt), /Gemini Web 新建对话/, '原始提示保留在数据库中')

    const saved = saveAdvisorAnswer(second, {
      id: 'ADV-legacy-pending',
      text: '升级后回填的外部答复',
      expectedRevision: 1,
      requestId: 'answer-legacy-pending',
    })
    assert.equal(saved.consultation.modelName, LEGACY_GEMINI_ADVISOR.name)
    assert.equal(saved.consultation.prompt, state.pending[0].prompt)
    assert.equal(saved.consultation.status, 'answered')
    assert.equal(saved.consultation.revision, 2)
  } finally {
    second.db.close()
  }

  const third = openStore(root)
  try {
    const state = advisorState(third, {id: 'ADV-legacy-pending'})
    assert.equal(state.history.length, 1)
    assert.equal(state.history[0].modelName, LEGACY_GEMINI_ADVISOR.name)
    assert.doesNotMatch(String(state.selected?.prompt), /新建对话|Gemini Web/)
    assert.equal(state.selected?.answers[0].text, '升级后回填的外部答复')
    const stored = third.db.prepare('SELECT prompt FROM advisor_consultations WHERE id=?').get('ADV-legacy-pending') as any
    assert.match(String(stored.prompt), /Gemini Web 新建对话/, '原始提示保留在数据库中')
  } finally {
    third.db.close()
  }
})

test('文件清单只接受项目内普通文件并拒绝元数据、凭据和越界路径', () => {
  const root = fixture()
  const outside = mkdtempSync(path.join(tmpdir(), 'ao-advisor-outside-'))
  writeFileSync(path.join(outside, 'outside.md'), '# outside\n')
  writeFileSync(path.join(root, '.env'), 'TOKEN=not-for-upload\n')
  writeFileSync(path.join(root, 'token.txt'), 'not-for-upload\n')
  writeFileSync(path.join(root, '密钥.txt'), 'not-for-upload\n')
  writeFileSync(path.join(root, 'docs', 'credentials.json'), '{}\n')
  mkdirSync(path.join(root, '.ao'), {recursive: true})
  writeFileSync(path.join(root, '.ao', 'state.sqlite'), 'not uploaded\n')

  assert.deepEqual(validateAdvisorFiles(root, ['docs\\项目说明.md']), ['docs/项目说明.md'])
  assert.deepEqual(validateAdvisorFiles(root, ['.gitignore']), ['.gitignore'])
  assert.deepEqual(validateAdvisorFiles(root, []), [])
  for (const unsafe of [
    '../outside.md',
    path.join(outside, 'outside.md'),
    'C:/Windows/win.ini',
    '.git/config',
    '.AO/state.sqlite',
    '.ao/state.sqlite',
    '.env',
    'token.txt',
    '密钥.txt',
    'docs/credentials.json',
    '.ssh/id_rsa',
    'docs',
    'missing.md',
    'docs/../README.md',
    'https://example.com/README.md',
  ]) {
    assert.throws(() => validateAdvisorFiles(root, [unsafe]), /相对路径|越出|凭据|普通文件|不存在|元数据|无效字符/)
  }
  assert.throws(() => validateAdvisorFiles(root, Array(MAX_ADVISOR_FILES + 1).fill('README.md')), /最多/)

  const link = path.join(root, 'docs', 'outside-link.md')
  try {
    symlinkSync(path.join(outside, 'outside.md'), link, 'file')
    assert.throws(() => validateAdvisorFiles(root, ['docs/outside-link.md']), /普通文件/)
  } catch (error: any) {
    if (!['EPERM', 'EACCES', 'UNKNOWN'].includes(error?.code)) throw error
  }
})

test('重开保留待回填和历史，同一答复重试不增加修订，旧修订不能覆盖', () => {
  const root = fixture()
  const first = openStore(root)
  const created = createAdvisorConsultation(first, {
    question: '请指出原始需求里尚未验收的第一阶段能力。',
    files: ['README.md', 'docs/开发计划.md'],
    requestId: 'create-persist',
  })
  first.db.close()

  const second = openStore(root)
  try {
    const reopened = advisorState(second)
    assert.equal(reopened.pending.length, 1)
    assert.equal(reopened.pending[0].id, created.id)
    assert.equal(reopened.history.length, 0)

    const saved = saveAdvisorAnswer(second, {
      id: created.id,
      text: '外部参考建议：先核对第一阶段的服务重启恢复。',
      expectedRevision: 1,
      requestId: 'answer-persist-1',
    })
    assert.equal(saved.duplicate, false)
    assert.equal(saved.answer.referenceLabel, ADVISOR_REFERENCE_LABEL)
    assert.equal(saved.answer.canAccept, false)
    assert.equal(saved.answer.canMerge, false)
    assert.equal(saved.consultation.revision, 2)
    assert.equal(saved.consultation.status, 'answered')

    const duplicate = saveAdvisorAnswer(second, {
      id: created.id,
      text: '外部参考建议：先核对第一阶段的服务重启恢复。',
      expectedRevision: 1,
      requestId: 'answer-persist-2',
    })
    assert.equal(duplicate.duplicate, true)
    assert.equal(duplicate.answer.id, saved.answer.id)
    assert.equal(duplicate.consultation.revision, 2)

    assert.throws(() => saveAdvisorAnswer(second, {
      id: created.id,
      text: '另一个版本的答复',
      expectedRevision: 1,
      requestId: 'answer-stale',
    }), /版本已变化/)

    const revised = saveAdvisorAnswer(second, {
      id: created.id,
      text: '补充后的外部参考建议：先核对恢复，再检查角色验收。',
      expectedRevision: 2,
      requestId: 'answer-persist-3',
    })
    assert.equal(revised.consultation.revision, 3)
    assert.equal(revised.consultation.answers.length, 2)
    assert.equal(second.tasks().length, 0)
    assert.equal(second.runs().length, 0)
  } finally {
    second.db.close()
  }

  const third = openStore(root)
  try {
    const state = advisorState(third, {id: created.id})
    assert.equal(state.pending.length, 0)
    assert.equal(state.history.length, 1)
    assert.equal(state.history[0].answerCount, 2)
    assert.equal(state.history[0].statusLabel, '已回填')
    assert.match(state.history[0].latestAnswerPreview, /补充后的外部参考建议/)
    assert.equal(state.selected?.answers.length, 2)
    assert.equal(state.selected?.externalReference, true)
    assert.equal(state.selected?.canAccept, false)
    assert.equal(state.selected?.canMerge, false)
  } finally {
    third.db.close()
  }
})

test('两个窗口用同一旧修订回填时只接受先提交的一条', () => {
  const root = fixture()
  const left = openStore(root)
  const right = openStore(root)
  try {
    const created = createAdvisorConsultation(left, {
      question: '两个窗口同时回填会怎样？',
      files: ['README.md'],
      requestId: 'create-two-windows',
    })
    const winner = saveAdvisorAnswer(left, {
      id: created.id,
      text: '先提交的网页答复',
      expectedRevision: 1,
      requestId: 'answer-left',
    })
    assert.equal(winner.consultation.revision, 2)
    assert.throws(() => saveAdvisorAnswer(right, {
      id: created.id,
      text: '后提交的网页答复',
      expectedRevision: 1,
      requestId: 'answer-right',
    }), /版本已变化/)
    assert.equal(advisorState(left).history[0].answerCount, 1)
  } finally {
    left.db.close()
    right.db.close()
  }
})
