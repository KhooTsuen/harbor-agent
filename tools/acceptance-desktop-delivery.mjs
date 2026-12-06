import assert from 'node:assert/strict'
import { readFile, readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { SEND } from './shot/ui-selectors.mjs'
import { focusComposer } from './acceptance-desktop-launch.mjs'

export const reportFile = 'readonly-report.md'
export const reportPrompt = 'HARBOR_READONLY_REPORT'
export const reportReply = 'HARBOR-REPORT-DONE'
export const editReply = 'HARBOR-DESKTOP-FIXTURE-DONE'
export const reportContent = '# 只读验收报告\n\nHARBOR_REPORT_BODY\n'
const delivery = (key) => `[id=${JSON.stringify(`flow-delivery-${key}`)}]`
const selectors = { center: '[aria-label="任务中心"]', undo: '[aria-label="可撤销的改动"]' }

export async function checkNativeDelivery({ click, wait, evaluate, evidence }) {
  assert.equal(evidence.requests[0]?.hasImage, true)
  assert.ok(evidence.requests.some((item) => item.returnedTool === 'verify'))
  await click('delivery task link', ['查看任务'], 'section[aria-label="交付"] button')
  await click('delivery conversation link', ['定位到对话'], '[aria-label="任务中心"] button')
  await click('delivery changes link', ['查看改动 · 2 个文件'], 'section[aria-label="交付"] button')
  await wait('task-specific changes', () => evaluate(`document.querySelector('[aria-label="任务改动"]')?.innerText.includes('second.txt')`))
}

async function revealCount(data) {
  const logs = join(data, 'logs')
  const names = (await readdir(logs)).filter((name) => /^actions-.*\.jsonl$/.test(name))
  const files = await Promise.all(names.map((name) => readFile(join(logs, name), 'utf8')))
  return files.flatMap((file) => file.split('\n')).filter(Boolean).map((line) => JSON.parse(line))
    .filter((row) => row.kind === 'ipc' && row.name === 'fs:reveal' && row.ok).length
}

export async function checkDesktopDelivery({ final, evaluate, wait, click, stageOf, data, workspace, getTasks, evidence, cdp, startReport }) {
  const sessionId = final.sessionId
  const reportPath = join(workspace, reportFile)
  const stamp = () => stat(reportPath, { bigint: true }).then((value) => value.mtimeNs.toString())
  const mtime = await stamp()
  const loadSession = () => evaluate(`window.workbench.loadSession(${JSON.stringify(sessionId)})`)
  const answer = async (taskId, marker) => (await loadSession())?.messages.find((message) =>
    message.role === 'assistant' && message.execTaskId === taskId && message.content.includes(marker) && !message.partial)

  stageOf('run readonly task in same conversation')
  const editAnswer = await wait('cold-resumed answer persisted', () => answer(final.id, editReply))
  startReport()
  await wait('readonly composer', () => evaluate(focusComposer))
  await cdp.send('Input.insertText', { text: `${reportPrompt}：只读取并总结 ${reportFile}，不要修改任何文件。` })
  await wait('send readonly report request', () => evaluate(SEND))
  const readonly = await wait('second task completed', async () => (await getTasks()).find((task) => task.id !== final.id && task.status === 'completed'))
  assert.equal(readonly.sessionId, sessionId)
  assert.equal((await getTasks()).length, 2)
  assert.deepEqual(readonly.changedFiles, [])
  assert.deepEqual(readonly.steps.filter((step) => step.ok).map((step) => step.tool), ['read_file'])
  assert.equal(await stamp(), mtime)
  assert.equal(await readFile(reportPath, 'utf8'), reportContent)
  const reportAnswer = await wait('readonly answer persisted', () => answer(readonly.id, reportReply))
  assert.notEqual(editAnswer.key, reportAnswer.key)

  // 产物发现不在此用例范围：用真实 IPC 登记已有文件，再为原答复补上 fixture 元数据。
  const saved = await evaluate(`window.workbench.artifactSave(${JSON.stringify({
    taskId: readonly.id, sessionId, threadId: sessionId, sourceMessageId: reportAnswer.key,
    name: '只读验收报告', type: 'report', path: reportFile, content: reportContent,
  })})`)
  assert.equal(saved?.ok, true)
  assert.equal(saved.artifact.path, reportFile)
  const persisted = await evaluate(`window.workbench.appendMessage(${JSON.stringify(sessionId)}, ${JSON.stringify({
    ...reportAnswer, artifacts: [saved.artifact],
  })})`)
  assert.equal(persisted?.ok, true)
  await cdp.send('Page.reload')

  stageOf('open readonly report from delivery')
  const cardKey = (marker) => wait(`rendered delivery for ${marker}`, () => evaluate(`(() => {
    const cards = [...document.querySelectorAll('article[data-message-id]')].filter((article) =>
      article.innerText.includes(${JSON.stringify(marker)}) && article.querySelector('section[aria-label="交付"]'));
    return cards.length === 1 ? cards[0].dataset.messageId : false;
  })()`))
  const reportKey = await cardKey(reportReply)
  const editKey = await cardKey(editReply)
  assert.notEqual(reportKey, editKey)
  const reportCard = delivery(reportKey)
  await wait('readonly artifact available', () => evaluate(`document.querySelector(${JSON.stringify(reportCard)})?.innerText.includes('文件可用')`))
  assert.equal(await evaluate(`document.querySelector(${JSON.stringify(reportCard)})?.innerText.includes('查看改动')`), false)
  const reveals = await revealCount(data)
  await click('open artifact from its delivery card', ['打开'], `${reportCard} button`)
  await wait('report reveal dispatched', async () => await revealCount(data) > reveals)
  assert.equal(await evaluate(`document.querySelector(${JSON.stringify(reportCard)})?.innerText.includes('文件可用')`), true)
  evidence.steps.push({ check: 'readonly-report-open', taskId: readonly.id, sessionId, reportFile, artifactId: saved.artifact.id, mtimeNs: mtime })

  stageOf('locate both tasks and their exact answers')
  for (const [task, message, key, other, marker] of [[readonly, reportAnswer, reportKey, editKey, reportReply], [final, editAnswer, editKey, reportKey, editReply]]) {
    const card = delivery(key)
    await click('open exact task from delivery', ['查看任务'], `${card} button`)
    const row = await wait('only intended task opened', () => evaluate(`(() => {
      const expanded = [...document.querySelectorAll('${selectors.center} button[aria-expanded="true"][aria-controls]')];
      if (expanded.length !== 1 || expanded[0].getAttribute('aria-label') !== ${JSON.stringify(`任务：${task.title || task.goal}`)}) return false;
      const detail = document.getElementById(expanded[0].getAttribute('aria-controls'));
      return detail?.querySelector('[aria-label="成果"]')?.innerText.includes(${JSON.stringify(marker)}) ? detail.id : false;
    })()`))
    await wait('locate conversation from exact row', () => evaluate(`(() => {
      const detail = document.getElementById(${JSON.stringify(row)});
      const buttons = [...(detail?.parentElement?.querySelectorAll('button') ?? [])];
      const locate = buttons.find((button) => button.textContent.trim() === '定位到对话');
      if (!locate || !locate.getClientRects().length) return false;
      locate.click(); return true;
    })()`))
    await wait('intended delivery card (not the other) highlighted', () => evaluate(`Boolean(
      document.querySelector(${JSON.stringify(`${card}.flow-target-highlight`)}) &&
      !document.querySelector(${JSON.stringify(`${delivery(other)}.flow-target-highlight`)})
    )`))
    evidence.steps.push({ check: 'same-session-exact-delivery', taskId: task.id, sessionId, answerId: message.key })
  }

  stageOf('inspect and undo exact edit changeset')
  const editCard = delivery(editKey)
  const first = join(workspace, 'first.txt')
  const firstStamp = (await stat(first, { bigint: true })).mtimeNs
  await click('open task changes', ['查看改动 · 2 个文件'], `${editCard} button`)
  await wait('only edit files in task changes', () => evaluate(`(() => {
    const text = document.querySelector('[aria-label="任务改动"]')?.innerText ?? '';
    return text.includes('first.txt') && text.includes('second.txt') && !text.includes(${JSON.stringify(reportFile)});
  })()`))
  await click('open task for rollback', ['查看任务'], `${editCard} button`)
  const undoText = await wait('identifiable rollback row', () => evaluate(`(() => {
    const rows = [...document.querySelectorAll('${selectors.undo} button')].filter((button) => button.textContent.trim() === '撤销');
    const target = rows.filter((button) => button.parentElement.innerText.includes('1 个文件 · second.txt'));
    if (rows.length !== 2 || target.length !== 1 || !rows.some((button) => button.parentElement.innerText.includes('1 个文件 · first.txt'))) return false;
    const text = target[0].parentElement.innerText;
    target[0].click();
    return text;
  })()`))
  await wait('rollback success toast', () => evaluate(`document.body.innerText.includes('已撤销这次改动')`))
  const remaining = (await readdir(workspace)).sort()
  assert.ok(!remaining.includes('second.txt'), `Rollback left edited file: ${remaining}`)
  assert.equal(await readFile(first, 'utf8'), 'fixture-first\n')
  assert.equal((await stat(first, { bigint: true })).mtimeNs, firstStamp)
  assert.equal(await readFile(reportPath, 'utf8'), reportContent)
  assert.equal(await stamp(), mtime)
  evidence.steps.push({ check: 'undo-exact-changeset', taskId: final.id, sessionId, undoText, removed: 'second.txt', preserved: ['first.txt', reportFile] })
}
