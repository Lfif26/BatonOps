import test, {type TestContext} from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { checkout, git, integrate, prepareState, review, type GitRun } from '../src/git.ts'
import { captureWorkflowBase, integrateWorkflowChild, type WorkflowGitBase } from '../src/workflow-git.ts'

const baseline = 'top\nline 2\nline 3\nline 4\nline 5\nline 6\nline 7\nbottom\n'

function write(cwd: string, file: string, content: string | Buffer) {
  writeFileSync(path.join(cwd, file), content)
}

function read(cwd: string, file: string) {
  return readFileSync(path.join(cwd, file), 'utf8').replaceAll('\r\n', '\n')
}

function project(t: TestContext) {
  const root = mkdtempSync(path.join(tmpdir(), 'ao-workflow-git-'))
  t.after(() => rmSync(root, {recursive: true, force: true, maxRetries: 12, retryDelay: 150}))
  git(root, ['init', '-b', 'main'])
  git(root, ['config', 'user.name', 'Workflow Test'])
  git(root, ['config', 'user.email', 'workflow-test@localhost'])
  git(root, ['config', 'core.autocrlf', 'true'])
  git(root, ['config', 'commit.gpgsign', 'false'])
  prepareState(root)
  write(root, '.gitignore', '*.local\n')
  write(root, 'feature.txt', baseline)
  write(root, 'old-doc.txt', 'existing document\n')
  write(root, 'obsolete.txt', 'obsolete document\n')
  git(root, ['add', '.'])
  git(root, ['commit', '-m', 'Project baseline'])
  return root
}

function run(root: string, attemptId: string, capture?: WorkflowGitBase): GitRun {
  return {...checkout(root, attemptId, capture?.inherited), attemptId}
}

function head(cwd: string) {
  return git(cwd, ['rev-parse', 'HEAD'])
}

function accept(root: string, parent: GitRun, child: GitRun) {
  return integrateWorkflowChild(root, parent, child, review(root, child).revision, child.attemptId)
}

test('isolated stages inherit actual files and the Worker can later integrate normally', t => {
  const root = project(t)
  const parent = run(root, 'Worker')
  const projectHead = head(root)
  const parentHead = head(parent.cwd)
  const parentBase = parent.base
  write(parent.cwd, 'feature.txt', baseline.replace('top', 'staged version'))
  git(parent.cwd, ['add', 'feature.txt'])
  write(parent.cwd, 'feature.txt', baseline.replace('top', 'worker feature'))
  write(parent.cwd, '新文件.txt', 'worker new file\n')
  write(parent.cwd, 'user.local', 'ignored user file\n')
  const staged = git(parent.cwd, ['ls-files', '--stage'])

  const capture = captureWorkflowBase(root, parent)
  const audit = run(root, 'Audit', capture)
  assert.equal(capture.snapshot.revision, review(root, parent).revision)
  assert.equal(audit.base, capture.inherited.start)
  assert.equal(head(audit.cwd), capture.snapshot.commit)
  assert.equal(review(root, audit).diff, '')
  assert.equal(read(audit.cwd, 'feature.txt'), baseline.replace('top', 'worker feature'))
  assert.equal(read(audit.cwd, '新文件.txt'), 'worker new file\n')
  assert.equal(existsSync(path.join(audit.cwd, 'user.local')), false)

  // A zero-change review can finish even if the parent accumulates more changes.
  write(parent.cwd, 'feature.txt', baseline.replace('top', 'worker updated'))
  const audited = accept(root, parent, audit)
  assert.equal(audited.changed, false)
  assert.equal(head(root), projectHead)
  assert.equal(head(parent.cwd), parentHead)

  const gitCapture = captureWorkflowBase(root, parent)
  const gitTask = run(root, 'Git', gitCapture)
  const binary = Buffer.from([0, 255, 13, 10, 1, 0])
  write(gitTask.cwd, 'feature.txt', baseline.replace('top', 'worker updated').replace('bottom', 'auxiliary fix'))
  write(gitTask.cwd, 'image.bin', binary)
  git(gitTask.cwd, ['mv', 'old-doc.txt', 'renamed-doc.txt'])
  git(gitTask.cwd, ['rm', 'obsolete.txt'])
  git(gitTask.cwd, ['commit', '-m', 'Prepare file layout'])
  write(parent.cwd, 'feature.txt', baseline.replace('top', 'worker while child was running'))
  write(parent.cwd, 'later.txt', 'later user file\n')

  const accepted = accept(root, parent, gitTask)
  assert.equal(accepted.changed, true)
  assert.equal(head(root), projectHead)
  assert.equal(head(parent.cwd), parentHead)
  assert.equal(parent.base, parentBase)
  assert.equal(gitTask.base, gitCapture.inherited.base)
  assert.equal(git(parent.cwd, ['ls-files', '--stage']), staged)
  assert.equal(read(parent.cwd, 'feature.txt'),
    baseline.replace('top', 'worker while child was running').replace('bottom', 'auxiliary fix'))
  assert.equal(read(parent.cwd, '新文件.txt'), 'worker new file\n')
  assert.equal(read(parent.cwd, 'later.txt'), 'later user file\n')
  assert.equal(read(parent.cwd, 'user.local'), 'ignored user file\n')
  assert.equal(read(parent.cwd, 'renamed-doc.txt'), 'existing document\n')
  assert.equal(existsSync(path.join(parent.cwd, 'old-doc.txt')), false)
  assert.equal(existsSync(path.join(parent.cwd, 'obsolete.txt')), false)
  assert.deepEqual(readFileSync(path.join(parent.cwd, 'image.bin')), binary)

  const docs = run(root, 'Docs', captureWorkflowBase(root, parent))
  assert.match(read(docs.cwd, 'feature.txt'), /auxiliary fix/)
  assert.deepEqual(readFileSync(path.join(docs.cwd, 'image.bin')), binary)
  assert.equal(read(docs.cwd, 'later.txt'), 'later user file\n')
  assert.equal(review(root, docs).diff, '')
  write(docs.cwd, 'guide.md', '# Usage\n')
  accept(root, parent, docs)
  assert.deepEqual(accept(root, parent, audit), audited)
  assert.deepEqual(accept(root, parent, gitTask), accepted)
  assert.equal(head(root), projectHead)

  write(root, 'main-only.txt', 'main advanced independently\n')
  git(root, ['add', 'main-only.txt'])
  git(root, ['commit', '-m', 'Independent main change'])
  const targetBeforeDelivery = head(root)
  const reviewed = review(root, parent).revision
  assert.throws(() => integrate(root, parent, reviewed, 'Accept Worker'), /暂存/)
  assert.equal(git(parent.cwd, ['ls-files', '--stage']), staged)
  assert.equal(head(root), targetBeforeDelivery)
  assert.equal(head(parent.cwd), parentHead)
  // The worker explicitly selects the reviewed contents of the separately staged file.
  git(parent.cwd, ['add', '--', 'feature.txt'])
  const delivery = integrate(root, parent, reviewed, 'Accept Worker')
  assert.equal(delivery.merged, head(root))
  assert.equal(read(root, 'main-only.txt'), 'main advanced independently\n')
  assert.equal(read(root, '新文件.txt'), 'worker new file\n')
  assert.equal(read(root, 'guide.md'), '# Usage\n')
  assert.match(read(root, 'feature.txt'), /auxiliary fix/)
})

test('a stale revision, wrong parent and overlapping edits leave both worktrees intact', t => {
  const root = project(t)
  const parent = run(root, 'Parent')
  const other = run(root, 'Other')
  write(parent.cwd, 'feature.txt', baseline.replace('top', 'parent at dispatch'))
  const child = run(root, 'Child', captureWorkflowBase(root, parent))
  const oldRevision = review(root, child).revision
  write(child.cwd, 'feature.txt', baseline.replace('top', 'child edit'))
  write(child.cwd, 'auxiliary.txt', 'auxiliary file\n')
  write(parent.cwd, 'feature.txt', baseline.replace('top', 'conflicting manual edit'))
  write(parent.cwd, 'manual.txt', 'parent user file\n')
  const childRevision = review(root, child).revision
  const parentRevision = review(root, parent).revision
  const projectHead = head(root)

  assert.throws(() => integrateWorkflowChild(root, parent, child, oldRevision, 'stale'), /已变化/)
  assert.throws(() => accept(root, other, child), /底版/)
  assert.throws(() => accept(root, parent, child), /冲突.*feature\.txt/s)
  assert.equal(review(root, parent).revision, parentRevision)
  assert.equal(review(root, child).revision, childRevision)
  assert.equal(read(parent.cwd, 'manual.txt'), 'parent user file\n')
  assert.equal(existsSync(path.join(parent.cwd, 'auxiliary.txt')), false)
  assert.equal(head(root), projectHead)

  write(parent.cwd, 'feature.txt', baseline.replace('top', 'parent at dispatch'))
  assert.equal(accept(root, parent, child).changed, true)
  assert.equal(read(parent.cwd, 'feature.txt'), baseline.replace('top', 'child edit'))
  write(parent.cwd, 'feature.txt', baseline.replace('top', 'later manual edit'))
  accept(root, parent, child)
  assert.match(read(parent.cwd, 'feature.txt'), /later manual edit/)
})

test('an incoming addition cannot overwrite an ignored user file', t => {
  const root = project(t)
  const parent = run(root, 'Parent')
  const child = run(root, 'Child', captureWorkflowBase(root, parent))
  // The child intentionally versions a file the parent's current rules ignore.
  write(child.cwd, 'private.local', 'child content\n')
  git(child.cwd, ['add', '-f', 'private.local'])
  git(child.cwd, ['commit', '-m', 'Track auxiliary file'])
  write(child.cwd, 'other.txt', 'child change\n')
  write(parent.cwd, 'private.local', 'user content\n')
  assert.throws(() => accept(root, parent, child), /private\.local/)
  assert.equal(read(parent.cwd, 'private.local'), 'user content\n')
  assert.equal(read(child.cwd, 'private.local'), 'child content\n')
  assert.equal(existsSync(path.join(parent.cwd, 'other.txt')), false)
})

test('a failed receipt can be recovered after the parent worktree was updated', t => {
  const root = project(t)
  const parent = run(root, 'Parent')
  const capture = captureWorkflowBase(root, parent)
  const child = run(root, 'Child', capture)
  const other = run(root, 'Next', capture)
  const projectHead = head(root)
  write(child.cwd, 'feature.txt', baseline.replace('bottom', 'child addition'))
  const scope = capture.snapshot.ref.split('/snapshots/')[0]
  const acceptedDirectory = path.join(root, '.git', scope, 'accepted')
  mkdirSync(path.dirname(acceptedDirectory), {recursive: true})
  writeFileSync(acceptedDirectory, 'obstruct the receipt ref')

  assert.throws(() => accept(root, parent, child), /写入辅助工单验收记录/)
  assert.equal(read(parent.cwd, 'feature.txt'), baseline.replace('bottom', 'child addition'))
  assert.throws(() => accept(root, parent, other), /另一项未完成/)
  rmSync(acceptedDirectory)
  write(parent.cwd, 'later.txt', 'user edit after interrupted accept\n')
  const writerRef = scope + '/writer'
  const baseTree = git(root, ['rev-parse', projectHead + '^{tree}'])
  const activeWriter = git(root, ['commit-tree', baseTree, '-m', String(process.pid)])
  git(root, ['update-ref', writerRef, activeWriter])
  assert.throws(() => accept(root, parent, child), /已有进程/)
  const expiredWriter = git(root, ['commit-tree', baseTree, '-m', '2147483647'])
  git(root, ['update-ref', writerRef, expiredWriter, activeWriter])

  const recovered = accept(root, parent, child)
  assert.equal(recovered.changed, true)
  assert.equal(git(root, ['show', recovered.merged + ':later.txt']), 'user edit after interrupted accept')
  assert.equal(read(parent.cwd, 'feature.txt'), baseline.replace('bottom', 'child addition'))
  assert.equal(read(parent.cwd, 'later.txt'), 'user edit after interrupted accept\n')
  assert.deepEqual(accept(root, parent, child), recovered)
  assert.equal(accept(root, parent, other).changed, false)
  assert.equal(git(root, ['for-each-ref', '--format=%(objectname)', writerRef]), '')
  assert.equal(head(root), projectHead)
})
