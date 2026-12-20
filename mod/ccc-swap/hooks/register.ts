import type { Register } from 'claude-code'

// ccc's /swap inside Claude Code: the accounts in Claude Code's own question
// dialog, each with how much of its usage is left, and the conversation
// carried over to the one picked. Nothing here asks the model, so it works on
// an account that has run out. ccc, waiting behind Claude Code, reopens the
// conversation on the account picked, and answers Claude Code's questions
// about copying it there.
//
// ccc loads this with --plugin-dir on every launch it waits behind. The work
// is profiles.cjs's: this only asks and shows.

type Account = {
  key: string
  name: string
  ready: boolean
  gpt: boolean
  sameAs: string | null
  fiveHourLeft: number | null
  weekLeft: number | null
}

// The dialog takes up to four options; any other account number can be typed
// under its "Other".
const MAX_OPTIONS = 4

// The tighter of the two limits is what is left to use now.
function left(account: Account): number | null {
  const known = [account.fiveHourLeft, account.weekLeft].filter((n): n is number => typeof n === 'number')
  return known.length ? Math.min(...known) : null
}

function label(account: Account): string {
  const now = left(account)
  const usage = account.gpt ? 'GPT models' : now === null ? 'usage not known' : `${now}% left`
  return `${account.key} · ${account.name} · ${usage}`
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'swap',
      description: 'Carry this conversation over to another ccc account',
      argumentHint: '[account number]',
    })
    // ccc's /swap hook, for a Claude Code that cannot load this, stands aside.
    await $.env.set('CCC_SWAP_MOD', '1')
    return next(e)
  })

  on('command.run', { command: 'swap' }, async ($, e) => {
    const home = (await $.env.get('HOME')) ?? ''
    const profiles = `${home}/.claude-profiles`
    const env = await $.process.hookEnv()
    const said = (text: string) => ({ text, isTextDisplayOnly: true as const })

    let target = e.args.trim().replace(/^-/, '')
    if (!/^[0-9]*$/.test(target)) return said('Usage: /swap, or /swap <account number>')

    if (!target) {
      $.ui.toast('Checking how much each account has left...')
      const listed = await $.process.run(['node', `${profiles}/picker.mjs`, '--json'], { env, timeoutMs: 30000 })
      let accounts: Account[] = []
      try {
        accounts = JSON.parse(listed.stdout)
      } catch {
        return said('ccc could not list the accounts. ccc list shows them.')
      }
      const current = await $.env.get('CCC_SLOT')
      // Claude accounts with the most left first; the GPT accounts after them.
      const choices = accounts
        .filter(a => a.ready && a.key !== current)
        .sort((a, b) => Number(a.gpt) - Number(b.gpt) || (left(b) ?? -1) - (left(a) ?? -1))
        .slice(0, MAX_OPTIONS)
      if (choices.length === 0) return said('There is no other signed-in account to move to. ccc list shows them all.')

      const [only] = choices
      const options = choices.length === 1 && only ? [label(only), 'Stay on this account'] : choices.map(label)
      let answer: string
      try {
        answer = await $.ui.ask('Which account should this conversation move to?', { options, header: 'Swap to' })
      } catch {
        return said('Nothing was swapped.')
      }
      const picked = choices.find(a => label(a) === answer)
      // Under Other, an account number typed in.
      target = picked ? picked.key : (answer.trim().replace(/^-/, '').match(/^[0-9]+/)?.[0] ?? '')
      if (!target) return said('Nothing was swapped.')
    }

    const session = await $.session.id()
    const done = await $.process.run(['node', `${profiles}/profiles.cjs`, 'swap-request', target, session], {
      env,
      timeoutMs: 30000,
    })
    return said(done.stdout.trim() || done.stderr.trim() || 'ccc could not swap.')
  })
}
