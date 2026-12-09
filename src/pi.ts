import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { main, parsePr, realDeps, type Deps } from './cli.js';

const STATUS = 'review';

/** `/review main` means `--base main`; a PR URL or `owner/repo#number` means `--pr`. */
export function argvOf(args: string): string[] {
  const words = args.trim().split(/\s+/).filter(Boolean);
  const first = words[0];
  if (!first || first.startsWith('-')) return words;
  return [parsePr(first, false) ? '--pr' : '--base', ...words];
}

/** The /review command. It runs the same code as the `secondlook` command line, in the session's directory. */
export function register(pi: ExtensionAPI, depsFor: (cwd: string) => Deps = realDeps): void {
  pi.registerCommand('review', {
    description:
      'Review this branch or a pull request and score it 1 to 5: /review [base | pr-url] [--pr ref] [--model id]',
    handler: async (args, ctx) => {
      const out: string[] = [];
      if (ctx.hasUI) ctx.ui.setStatus(STATUS, 'reviewing…');
      try {
        // Asked for mid-turn, the review is of the work once that turn is done, not of files still being edited.
        await ctx.waitForIdle();
        await main(argvOf(args), { ...depsFor(ctx.cwd), write: (text) => out.push(text) });
      } catch (error) {
        // Without a UI there is nowhere to show a notice, so let pi report the failure itself.
        if (!ctx.hasUI) throw error;
        ctx.ui.notify(`Review failed: ${error instanceof Error ? error.message : String(error)}`, 'error');
        return;
      } finally {
        if (ctx.hasUI) ctx.ui.setStatus(STATUS, undefined);
      }
      // In the transcript and in the model's context, so "fix these" works as the next prompt.
      // triggerTurn is spelled out: left unset, a review that ends while the agent is busy is steered into that run.
      pi.sendMessage({ customType: 'review', content: out.join('\n'), display: true }, { triggerTurn: false });
    },
  });
}

export default function reviewExtension(pi: ExtensionAPI): void {
  register(pi);
}
