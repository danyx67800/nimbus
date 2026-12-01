import { api } from '../api.js';
import { t } from '../i18n.js';
import { navigate } from '../router.js';
import { h, icon, relativeTime } from '../ui.js';
import type { View } from './types.js';

interface BachecaSummary {
  id: string;
  name: string;
  description: string;
  ownerId: string;
  memberCount: number;
  boardCount: number;
  updatedAt: number;
  default: boolean;
  shared: boolean;
}

interface BachecasResponse {
  bachecas: BachecaSummary[];
}

export function renderBachecas(): View {
  let loading = true;
  let failed = false;
  let disposed = false;
  let bachecas: BachecaSummary[] = [];

  const page = h('div', { class: 'stack projects-page' });
  const head = h(
    'div',
    { class: 'page-head' },
    h(
      'div',
      { class: 'grow' },
      h('h1', { text: t('board.title') }),
      h('p', { class: 'sub', text: t('board.bachecasSubtitle') }),
    ),
  );

  function bachecaTile(bacheca: BachecaSummary): HTMLElement {
    const target = bacheca.shared
      ? `/board?project=${encodeURIComponent(bacheca.id)}`
      : `/board?bacheca=${encodeURIComponent(bacheca.id)}`;
    return h(
      'article',
      {
        class: 'project-tile',
        tabindex: '0',
        role: 'button',
        onclick: () => navigate(target),
        onkeydown: (event: KeyboardEvent) => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            navigate(target);
          }
        },
      },
      h(
        'div',
        { class: 'project-tile-head' },
        h('span', { class: 'project-tile-icon' }, icon(bacheca.shared ? 'users' : 'kanban', 20)),
        h(
          'div',
          { class: 'grow' },
          h('strong', { text: bacheca.name }),
          h('span', { text: bacheca.shared ? t('board.sharedBadge') : t('board.personalBadge') }),
        ),
        h('span', { class: 'project-tile-arrow' }, icon('arrow', 16)),
      ),
      h('p', {
        class: 'project-tile-description',
        text:
          bacheca.description ||
          (bacheca.shared ? t('board.sharedBachecaDescription') : t('board.personalBachecaDescription')),
      }),
      h(
        'div',
        { class: 'project-tile-meta' },
        h('span', {}, icon('kanban', 13), String(bacheca.boardCount)),
        bacheca.shared ? h('span', {}, icon('users', 13), String(bacheca.memberCount)) : null,
      ),
      h('span', { class: 'project-tile-date', text: t('board.updated', { time: relativeTime(bacheca.updatedAt) }) }),
    );
  }

  function render(): void {
    page.replaceChildren(head);
    if (loading) {
      page.append(h('div', { class: 'board-status', role: 'status' }, icon('kanban', 19), t('common.loading')));
      return;
    }
    if (failed) {
      page.append(
        h(
          'div',
          { class: 'board-status', role: 'alert' },
          icon('cloud', 19),
          h('span', { text: t('board.bachecasLoadError') }),
          h('button', { type: 'button', class: 'btn small', onclick: () => void load() }, t('common.retry')),
        ),
      );
      return;
    }
    page.append(h('div', { class: 'project-grid' }, ...bachecas.map(bachecaTile)));
  }

  async function load(): Promise<void> {
    loading = true;
    failed = false;
    render();
    try {
      const response = await api<BachecasResponse>('/api/board/bachecas');
      if (disposed) return;
      bachecas = response.bachecas;
      loading = false;
      render();
    } catch {
      if (disposed) return;
      loading = false;
      failed = true;
      render();
    }
  }

  render();
  void load();

  return {
    node: page,
    destroy: () => {
      disposed = true;
    },
  };
}
