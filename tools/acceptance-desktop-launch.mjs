import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { appSelfTestPassed } from '../scripts/lib/run.mjs'

export const focusComposer = `(() => {
  const input = [...document.querySelectorAll('textarea')].find((element) => element.getClientRects().length && !element.disabled);
  if (!input) return false;
  input.focus();
  return true;
})()`

export const button = (labels, selector = 'button', action = true) => `(() => {
  const options = ${JSON.stringify(labels)};
  const element = [...document.querySelectorAll(${JSON.stringify(selector)})].find(e => !e.disabled && e.getClientRects().length &&
    [e.getAttribute('aria-label'), e.getAttribute('title'), e.textContent.trim()].some(x => options.includes(x)));
  ${action ? 'element?.click();' : ''} return Boolean(element);
})()`

export function desktopIsolationArgs(proxy) {
  assert.ok(Number.isInteger(proxy) && proxy > 0 && proxy < 65536)
  return [
    `--proxy-server=http://127.0.0.1:${proxy}`, '--proxy-bypass-list=127.0.0.1;localhost;[::1]',
    '--disable-background-networking', '--disable-component-update', '--disable-domain-reliability',
    '--disable-sync', '--no-first-run', '--disable-quic', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost',
  ]
}

export async function runDesktopSelfTest({ exe, cwd, env, data, proxy }, launch = spawn) {
  const child = launch(exe, ['--self-test', ...desktopIsolationArgs(proxy)], {
    cwd, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  })
  let stdout = ''
  let stderr = ''
  let timedOut = false
  child.stdout.setEncoding('utf8').on('data', (part) => { stdout = (stdout + part).slice(-131072) })
  child.stderr.setEncoding('utf8').on('data', (part) => { stderr = (stderr + part).slice(-8192) })
  const timeout = setTimeout(() => { timedOut = true; child.kill() }, 45000)
  try {
    const status = await new Promise((ok, no) => { child.once('close', ok); child.once('error', no) })
    if (timedOut || !appSelfTestPassed({ status, stdout }, data)) {
      throw Error(`Packaged self-test ${timedOut ? 'timed out' : 'failed'} (exit=${status})\n${stdout.slice(-8192)}\n${stderr}`)
    }
    return { status, dataDir: data, checks: ['renderer', 'ipc', 'session', 'filesystem', 'shell', 'pty', 'paths'] }
  } finally {
    clearTimeout(timeout)
  }
}
