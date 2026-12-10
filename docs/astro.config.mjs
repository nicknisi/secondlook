import { defineConfig } from 'astro/config';
import starlight from '@astrojs/starlight';

export default defineConfig({
  site: 'https://secondlook.nisi.sh',
  integrations: [
    starlight({
      title: 'secondlook',
      description: 'Code review that checks its own work. Reviews a branch or pull request, verifies blocking findings against the actual code, and scores the change 1 to 5.',
      favicon: '/favicon.svg',
      logo: {
        src: './src/assets/logo.svg',
        alt: 'secondlook',
      },
      social: [
        { icon: 'github', label: 'GitHub', href: 'https://github.com/nicknisi/secondlook' },
      ],
      editLink: {
        baseUrl: 'https://github.com/nicknisi/secondlook/edit/main/docs/',
      },
      customCss: ['./src/styles/custom.css'],
      head: [
        {
          tag: 'meta',
          attrs: {
            property: 'og:image',
            content: 'https://secondlook.nisi.sh/social-preview.png',
          },
        },
        {
          tag: 'meta',
          attrs: {
            name: 'twitter:card',
            content: 'summary_large_image',
          },
        },
        {
          tag: 'meta',
          attrs: {
            name: 'twitter:image',
            content: 'https://secondlook.nisi.sh/social-preview.png',
          },
        },
      ],
      sidebar: [
        {
          label: 'Getting Started',
          items: [
            { label: 'Quickstart', slug: 'getting-started/quickstart' },
          ],
        },
        {
          label: 'Guides',
          items: [
            { label: 'CLI & Interactive TUI', slug: 'guides/cli-and-tui' },
            { label: 'Posting to Pull Requests', slug: 'guides/posting-to-prs' },
            { label: 'Pi Integration', slug: 'guides/pi-integration' },
            { label: 'GitHub Action', slug: 'guides/github-action' },
            { label: 'CodeRabbit Thread Scoring', slug: 'guides/coderabbit-threads' },
          ],
        },
        {
          label: 'Concepts',
          items: [
            { label: 'How a Review Runs', slug: 'concepts/how-it-works' },
            { label: 'Scoring & Impact', slug: 'concepts/scoring-and-impact' },
            { label: 'Repository Rules', slug: 'concepts/repository-rules' },
            { label: 'Incremental Re-review', slug: 'concepts/incremental-rereview' },
            { label: 'Security Model', slug: 'concepts/security' },
          ],
        },
        {
          label: 'Reference',
          items: [
            { label: 'CLI Flags & Exit Codes', slug: 'reference/cli' },
            { label: 'TypeScript Library', slug: 'reference/library' },
          ],
        },
      ],
    }),
  ],
});
