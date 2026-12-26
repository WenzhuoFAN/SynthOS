'use strict';

const MODELS = ['gpt-6.2-sol', 'gpt-6.3-astra', 'gpt-6.1-terra', 'gpt-6-luna'];
const EFFORTS = ['low', 'medium', 'high', 'xhigh'];
// Exact read-only invocations only. A user rule can make a built-in decision
// stricter but cannot override a dangerous operation, path or network grant.
const READ_ONLY = ['pwd', 'ls', 'ls -la', 'git status', 'git status --short', 'git diff', 'git diff --stat',
  'git log -1', 'git branch --show-current', 'Get-Location', 'Get-ChildItem'];

function commandPolicy(text, { allowCommands = [], riskCommands = [] }) {
  const lower = text.toLowerCase();
  const danger = riskCommands.some(rule => lower.includes(rule.toLowerCase()));
  return { danger, allowed: !danger && READ_ONLY.includes(text) && allowCommands.includes(text) };
}

// Git invoked by a model or by the terminal needs an explicit decision for
// operations that may discard work. Panel actions have their own confirmations.
function destructiveGit(args) {
  let index = 0;
  while (args[index]?.startsWith('-')) {
    const flag = args[index++];
    if (['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--config-env'].includes(flag)) index++;
  }
  const command = args[index]?.toLowerCase();
  const rest = args.slice(index + 1);
  const force = rest.some(arg => arg === '--force' || /^-[a-zA-Z]*f/.test(arg));
  switch (command) {
    case 'push': case 'restore': case 'rm': return true;
    case 'reset': return rest.some(arg => ['--hard', '--merge', '--keep'].includes(arg));
    case 'checkout': return force || rest.includes('--') || rest.includes('-B') || rest.includes('.');
    case 'switch': return force || rest.includes('--discard-changes');
    case 'clean': return !rest.some(arg => arg === '--dry-run' || /^-[a-zA-Z]*n/.test(arg));
    case 'branch': return force || rest.some(arg => ['-D', '-d', '--delete'].includes(arg));
    case 'stash': return rest.some(arg => ['drop', 'clear', 'pop'].includes(arg));
    case 'worktree': return rest.includes('remove') || rest.includes('prune');
    default: return false;
  }
}

module.exports = { MODELS, EFFORTS, READ_ONLY, commandPolicy, destructiveGit };
