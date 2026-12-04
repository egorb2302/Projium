import fs from 'node:fs'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { words } from './locales.mjs'
const run = promisify(execFile)
const ENV = { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' }

const gitIn = repo => async args => {
  try {
    return (await run('git', args, { cwd: repo, env: ENV, timeout: 120e3, windowsHide: true })).stdout.trim()
  } catch (e) {
    throw new Error(`git ${args[0]}: ${e?.killed ? 'timed out' : typeof e?.code === 'number' ? `exit ${e.code}` : 'did not start'}`)
  }
}

const DAILY = /^Daily log \d{4}-\d{2}-\d{2}$/

export const createStreak = ({ repo, atMinutes, notify, clock = () => Date.now(), offsetMin = -new Date().getTimezoneOffset(), branch = 'main', file = 'daily.log', lang = 'en' }) => {
  const git = gitIn(repo)
  const local = now => new Date(now + offsetMin * 60e3)
  const dayOf = now => local(now).toISOString().slice(0, 10)
  const minutesOf = now => local(now).getUTCHours() * 60 + local(now).getUTCMinutes()
  let done = null
  let inFlight = null
  const failures = new Map()

  const onlyDailyCommits = async (base, tip) => {
    const subjects = (await git(['log', '--format=%s', `${base}..${tip}`])).split('\n').filter(Boolean)
    const files = (await git(['diff', '--name-only', base, tip])).split('\n').filter(Boolean)
    return subjects.every(s => DAILY.test(s)) && files.every(f => f === file)
  }

  const onlyAddedDays = async () => {
    const committed = await git(['show', `HEAD:${file}`]).then(t => `${t}\n`.replace(/^\n$/, ''), () => '')
    const log = path.join(repo, file)
    const text = fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : ''
    return text.startsWith(committed) && text.slice(committed.length).split('\n').filter(Boolean).every(l => /^\d{4}-\d{2}-\d{2}$/.test(l))
  }

  const commitToday = async day => {
    if ((await git(['rev-parse', '--abbrev-ref', 'HEAD'])) !== branch) throw new Error(`the streak repo is not on ${branch}`)
    const dirty = (await git(['diff', '--name-only', '--no-renames', '-z', 'HEAD'])).split('\0').filter(Boolean)
    if (dirty.length && dirty.every(f => f === file) && await onlyAddedDays()) await git(['restore', '--staged', '--worktree', '--source=HEAD', '--', file])
    if (await git(['status', '--porcelain', '--untracked-files=no'])) throw new Error('the streak repo has uncommitted changes')
    await git(['pull', '--rebase', '--quiet', 'origin', branch])
    const remote = await git(['rev-parse', '--verify', 'FETCH_HEAD^{commit}'])
    if (!(await onlyDailyCommits(remote, 'HEAD'))) throw new Error(`the streak repo has local commits besides ${file}`)
    const log = path.join(repo, file)
    const text = fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : ''
    if (!text.split('\n').includes(day)) {
      fs.writeFileSync(log, `${text}${day}\n`)
      await git(['add', '--', file])
      await git(['commit', '--quiet', '-m', `Daily log ${day}`])
    }
    const tip = await git(['rev-parse', '--verify', 'HEAD^{commit}'])
    if (!(await onlyDailyCommits(remote, tip))) throw new Error(`the streak repo has local commits besides ${file}`)
    await git(['push', '--quiet', 'origin', `${tip}:refs/heads/${branch}`])
  }

  const tick = async () => {
    const now = clock()
    const day = dayOf(now)
    if (inFlight || done === day || minutesOf(now) < atMinutes || !fs.existsSync(path.join(repo, '.git'))) return
    const f = failures.get(day) ?? { n: 0, last: 0 }
    if (f.last && now - f.last < 15 * 60e3) return
    inFlight = commitToday(day)
    try {
      await inFlight
      done = day
      failures.clear()
    } catch (e) {
      failures.set(day, { n: f.n + 1, last: now })
      console.error(new Date(now).toISOString(), 'streak failed', e.message)
      if (f.n + 1 === 3 && notify) await notify(words(lang, 'digest').streakFailed(path.basename(repo), day, e.message)).catch(() => {})
    } finally {
      inFlight = null
    }
  }

  return { tick }
}
