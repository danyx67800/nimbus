import { api, downloadUrl } from '../api.js';
import { openFileViewer } from '../file-viewer.js';
import { t } from '../i18n.js';
import { navigate } from '../router.js';
import { state } from '../store.js';
import {
  avatarEl,
  confirmDialog,
  emptyState,
  formatBytes,
  formatDate,
  formatQuota,
  h,
  icon,
  type MenuItem,
  type ModalAction,
  openModal,
  promptDialog,
  relativeTime,
  showMenu,
  toast,
} from '../ui.js';
import { enqueueUploads } from '../uploads.js';
import type { View } from './types.js';

type ProjectTab = 'overview' | 'boards' | 'tasks' | 'notes' | 'files';
type TaskStatus = 'todo' | 'doing' | 'done';

interface ProjectSummary {
  id: string;
  ownerId: string;
  name: string;
  description: string;
  role: 'owner' | 'member';
  chatRoomId: string | null;
  memberCount: number;
  boardCount: number;
  cardCount: number;
  openCardCount: number;
  fileCount: number;
  usedBytes: number;
  quotaBytes: number;
  createdAt: number;
  updatedAt: number;
}

interface ProjectMember {
  id: string;
  username: string;
  displayName: string;
  role: 'owner' | 'member';
  status?: string;
}

interface ProjectBoard {
  id: string;
  name: string;
  description: string;
  position: number;
  createdBy?: string | null;
  creator?: { id: string; username: string; displayName: string } | null;
  columnCount?: number;
  cardCount?: number;
  updatedAt: number;
}

interface ProjectNote {
  id: string;
  title: string;
  body: string;
  createdAt: number;
  updatedAt: number;
  author: { id: string; username: string; displayName: string };
}

interface ProjectActivity {
  id: string;
  title: string;
  description: string;
  status: TaskStatus;
  dueAt: number | null;
  dueComplete: boolean;
  updatedAt: number;
  columnId: string;
  columnTitle: string;
  boardId: string;
  boardName: string;
  tasksDone: number;
  tasksTotal: number;
  commentCount: number;
  attachmentCount: number;
  assignees: ProjectMember[];
}

interface ProjectFile {
  id: string;
  parentId: string | null;
  projectId: string | null;
  name: string;
  kind: 'file' | 'folder';
  size: number;
  mime: string;
  version: number;
  createdAt: number;
  updatedAt: number;
  permission: 'owner' | 'write' | 'read';
  scanStatus?: string;
}

interface ProjectDetailResponse {
  project: Omit<ProjectSummary, 'memberCount' | 'boardCount' | 'cardCount' | 'openCardCount' | 'fileCount'>;
  members: ProjectMember[];
  boards: ProjectBoard[];
  stats: {
    boards: number;
    members: number;
    cards: number;
    openCards: number;
    doneCards: number;
    files: number;
    usedBytes: number;
    notes: number;
  };
  recentNotes: ProjectNote[];
}

interface ProjectFilesResponse {
  items: ProjectFile[];
  breadcrumb: Array<{ id: string; name: string }>;
  parentId: string | null;
  storage: { usedBytes: number; quotaBytes: number };
}

const TABS: ProjectTab[] = ['overview', 'boards', 'tasks', 'notes', 'files'];

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : t('common.error');
}

function tabFromUrl(): ProjectTab {
  const tab = new URLSearchParams(location.search).get('tab') as ProjectTab | null;
  return tab && TABS.includes(tab) ? tab : 'overview';
}

function statusLabel(status: TaskStatus): string {
  return t(`board.status.${status}`);
}

function statusClass(status: TaskStatus): string {
  return `status-${status}`;
}

function storagePercent(used: number, quota: number): number {
  if (quota <= 0) return 0;
  return Math.min(100, Math.round((used / quota) * 100));
}

export function renderProjects(options: { projectId?: string } = {}): View {
  const page = h('div', { class: 'stack projects-page' });
  const projectId = options.projectId ?? null;
  let projects: ProjectSummary[] = [];
  let detail: ProjectDetailResponse | null = null;
  let loading = true;
  let failed = false;
  let disposed = false;
  let tab: ProjectTab = tabFromUrl();
  let tasks: ProjectActivity[] = [];
  let tasksLoaded = false;
  let tasksLoading = false;
  let taskFilter: 'all' | TaskStatus = 'all';
  let taskMine = false;
  let notes: ProjectNote[] = [];
  let notesLoaded = false;
  let notesLoading = false;
  let files: ProjectFile[] = [];
  let filesLoaded = false;
  let filesLoading = false;
  let filesParentId: string | null = null;
  let filesBreadcrumb: Array<{ id: string; name: string }> = [];
  let filesStorage = { usedBytes: 0, quotaBytes: 0 };
  let sectionsHost: HTMLElement = h('div', { class: 'stack' });

  async function loadProjects(): Promise<void> {
    loading = true;
    render();
    try {
      const response = await api<{ projects: ProjectSummary[] }>('/api/projects');
      if (disposed) return;
      projects = response.projects;
      failed = false;
    } catch (error) {
      if (disposed) return;
      failed = true;
      toast(errorMessage(error), 'error');
    } finally {
      loading = false;
      if (!disposed) render();
    }
  }

  async function loadDetail(): Promise<void> {
    if (!projectId) return;
    loading = true;
    failed = false;
    render();
    try {
      detail = await api<ProjectDetailResponse>(`/api/projects/${encodeURIComponent(projectId)}`);
      if (disposed) return;
      failed = false;
    } catch (error) {
      if (disposed) return;
      failed = true;
      toast(errorMessage(error), 'error');
    } finally {
      loading = false;
      if (!disposed) render();
    }
  }

  async function loadTasks(): Promise<void> {
    if (!projectId || tasksLoading) return;
    tasksLoading = true;
    render();
    try {
      const response = await api<{ tasks: ProjectActivity[] }>(`/api/projects/${encodeURIComponent(projectId)}/tasks`);
      if (disposed) return;
      tasks = response.tasks;
      tasksLoaded = true;
    } catch (error) {
      if (disposed) return;
      toast(errorMessage(error), 'error');
    } finally {
      tasksLoading = false;
      if (!disposed) render();
    }
  }

  async function loadNotes(): Promise<void> {
    if (!projectId || notesLoading) return;
    notesLoading = true;
    render();
    try {
      const response = await api<{ notes: ProjectNote[] }>(`/api/projects/${encodeURIComponent(projectId)}/notes`);
      if (disposed) return;
      notes = response.notes;
      notesLoaded = true;
    } catch (error) {
      if (disposed) return;
      toast(errorMessage(error), 'error');
    } finally {
      notesLoading = false;
      if (!disposed) render();
    }
  }

  async function loadFiles(parentId: string | null = filesParentId): Promise<void> {
    if (!projectId || filesLoading) return;
    filesLoading = true;
    render();
    try {
      const params = new URLSearchParams();
      if (parentId) params.set('parent', parentId);
      const response = await api<ProjectFilesResponse>(
        `/api/projects/${encodeURIComponent(projectId)}/files${params.size ? `?${params.toString()}` : ''}`,
      );
      if (disposed) return;
      files = response.items;
      filesBreadcrumb = response.breadcrumb;
      filesParentId = response.parentId;
      filesStorage = response.storage;
      filesLoaded = true;
    } catch (error) {
      if (disposed) return;
      toast(errorMessage(error), 'error');
    } finally {
      filesLoading = false;
      if (!disposed) render();
    }
  }

  function selectTab(next: ProjectTab): void {
    tab = next;
    const url = new URL(location.href);
    if (next === 'overview') url.searchParams.delete('tab');
    else url.searchParams.set('tab', next);
    history.replaceState(null, '', `${url.pathname}${url.search}`);
    render();
    if (next === 'tasks' && !tasksLoaded) void loadTasks();
    if (next === 'notes' && !notesLoaded) void loadNotes();
    if (next === 'files' && !filesLoaded) void loadFiles(null);
  }

  function projectTile(project: ProjectSummary): HTMLElement {
    const percent = storagePercent(project.usedBytes, project.quotaBytes);
    return h(
      'article',
      {
        class: 'project-tile',
        tabindex: '0',
        role: 'button',
        onclick: () => navigate(`/projects/${encodeURIComponent(project.id)}`),
        onkeydown: (event: KeyboardEvent) => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            navigate(`/projects/${encodeURIComponent(project.id)}`);
          }
        },
      },
      h(
        'div',
        { class: 'project-tile-head' },
        h('span', { class: 'project-tile-icon' }, icon('briefcase', 20)),
        h(
          'div',
          { class: 'grow' },
          h('strong', { text: project.name }),
          h('span', { text: t(`board.role.${project.role}`) }),
        ),
        h('span', { class: 'project-tile-arrow' }, icon('arrow', 16)),
      ),
      h('p', { class: 'project-tile-description', text: project.description || t('projects.noDescription') }),
      h(
        'div',
        { class: 'project-tile-meta' },
        h('span', {}, icon('users', 13), String(project.memberCount)),
        h('span', {}, icon('kanban', 13), String(project.boardCount)),
        h('span', {}, icon('checkSquare', 13), `${project.openCardCount}/${project.cardCount}`),
        h('span', {}, icon('paperclip', 13), String(project.fileCount)),
      ),
      h(
        'div',
        { class: 'project-tile-storage' },
        h(
          'div',
          { class: 'project-storage-label' },
          h('span', { text: t('projects.storage') }),
          h('span', { text: `${formatBytes(project.usedBytes)} · ${formatQuota(project.quotaBytes)}` }),
        ),
        h(
          'div',
          { class: 'project-storage-track', role: 'progressbar', 'aria-valuenow': String(percent) },
          h('i', { style: { width: `${percent}%` } }),
        ),
      ),
      h('span', { class: 'project-tile-date', text: t('projects.updated', { time: relativeTime(project.updatedAt) }) }),
    );
  }

  function openCreateProject(): void {
    const name = h('input', { class: 'input', maxlength: '80', placeholder: t('projects.namePlaceholder') });
    const description = h('textarea', {
      class: 'input',
      rows: '3',
      maxlength: '4000',
      placeholder: t('projects.descriptionPlaceholder'),
    });
    const modal = openModal({
      title: t('projects.new'),
      body: h(
        'div',
        { class: 'stack' },
        h('div', { class: 'field' }, h('label', { text: t('projects.name') }), name),
        h('div', { class: 'field' }, h('label', { text: t('projects.description') }), description),
        h('p', { class: 'soft', text: t('projects.createHint') }),
      ),
      actions: [
        { label: t('common.cancel') },
        {
          label: t('common.create'),
          kind: 'primary',
          close: false,
          onClick: async () => {
            const value = name.value.trim();
            if (!value) {
              name.focus();
              return;
            }
            try {
              const response = await api<{ project: ProjectSummary }>('/api/projects', {
                method: 'POST',
                body: { name: value, description: description.value },
              });
              toast(t('projects.created'), 'success');
              modal.close();
              navigate(`/projects/${encodeURIComponent(response.project.id)}`);
            } catch (error) {
              toast(errorMessage(error), 'error');
            }
          },
        },
      ],
    });
    name.focus();
  }

  function renderList(): void {
    const head = h(
      'div',
      { class: 'page-head' },
      h(
        'div',
        { class: 'grow' },
        h('h1', { text: t('projects.title') }),
        h('p', { class: 'sub', text: t('projects.subtitle') }),
      ),
      h(
        'div',
        { class: 'actions' },
        h(
          'button',
          { type: 'button', class: 'btn primary', onclick: openCreateProject },
          icon('plus', 16),
          t('projects.new'),
        ),
      ),
    );
    page.replaceChildren(head);
    if (loading) {
      page.append(h('div', { class: 'board-status', role: 'status' }, icon('briefcase', 19), t('common.loading')));
      return;
    }
    if (failed) {
      page.append(
        h(
          'div',
          { class: 'board-status', role: 'alert' },
          icon('cloud', 19),
          h('span', { text: t('projects.loadError') }),
          h('button', { type: 'button', class: 'btn small', onclick: () => void loadProjects() }, t('common.retry')),
        ),
      );
      return;
    }
    if (projects.length === 0) {
      page.append(
        emptyState(
          'briefcase',
          t('projects.emptyTitle'),
          t('projects.emptyText'),
          h(
            'button',
            { type: 'button', class: 'btn primary', onclick: openCreateProject },
            icon('plus', 16),
            t('projects.new'),
          ),
        ),
      );
      return;
    }
    page.append(h('div', { class: 'project-grid' }, ...projects.map(projectTile)));
  }

  function openMembers(): void {
    if (!detail) return;
    const current = detail;
    const list = h('div', { class: 'board-member-list' });
    const renderRows = (): void => {
      list.replaceChildren();
      for (const member of current.members) {
        const remove =
          current.project.role === 'owner' && member.id !== current.project.ownerId
            ? h(
                'button',
                {
                  type: 'button',
                  class: 'icon-btn danger-ghost',
                  'aria-label': t('projects.removeMember'),
                  title: t('projects.removeMember'),
                  onclick: async () => {
                    const confirmed = await confirmDialog({
                      title: t('projects.removeMember'),
                      message: t('projects.removeMemberText', { name: member.displayName }),
                      confirmLabel: t('common.remove'),
                      danger: true,
                    });
                    if (!confirmed) return;
                    try {
                      await api(
                        `/api/projects/${encodeURIComponent(current.project.id)}/members/${encodeURIComponent(member.id)}`,
                        { method: 'DELETE' },
                      );
                      toast(t('projects.memberRemoved'), 'success');
                      modal.close();
                      await loadDetail();
                    } catch (error) {
                      toast(errorMessage(error), 'error');
                    }
                  },
                },
                icon('close', 14),
              )
            : null;
        list.append(
          h(
            'div',
            { class: 'board-member-row' },
            avatarEl(member, { size: 'sm' }),
            h(
              'div',
              { class: 'board-member-copy' },
              h('strong', { text: member.displayName }),
              h('span', { text: `@${member.username} · ${t(`board.role.${member.role}`)}` }),
            ),
            remove,
          ),
        );
      }
    };
    renderRows();
    const body = h('div', { class: 'stack' }, list);
    if (current.project.role === 'owner') {
      const candidates = state.contacts.filter(
        (contact) => !contact.blocked && !current.members.some((member) => member.id === contact.id),
      );
      const addList = h('div', { class: 'board-member-list' });
      for (const contact of candidates) {
        addList.append(
          h(
            'div',
            { class: 'board-member-row' },
            avatarEl(contact, { size: 'sm' }),
            h(
              'div',
              { class: 'board-member-copy' },
              h('strong', { text: contact.displayName }),
              h('span', { text: `@${contact.username}` }),
            ),
            h(
              'button',
              {
                type: 'button',
                class: 'btn small primary',
                onclick: async () => {
                  try {
                    await api(`/api/projects/${encodeURIComponent(current.project.id)}/members`, {
                      method: 'POST',
                      body: { userId: contact.id },
                    });
                    toast(t('projects.memberAdded'), 'success');
                    modal.close();
                    await loadDetail();
                  } catch (error) {
                    toast(errorMessage(error), 'error');
                  }
                },
              },
              icon('plus', 13),
              t('board.addMember'),
            ),
          ),
        );
      }
      body.append(
        h('div', { class: 'board-member-section-title', text: t('board.addMember') }),
        candidates.length > 0 ? addList : h('p', { class: 'soft', text: t('board.noMoreMembers') }),
      );
    }
    const modal = openModal({
      title: t('projects.members'),
      body,
      actions: [{ label: t('common.close') }],
    });
  }

  function openProjectSettings(): void {
    if (!detail) return;
    const current = detail;
    const name = h('input', { class: 'input', maxlength: '80', value: current.project.name });
    const description = h('textarea', {
      class: 'input',
      maxlength: '4000',
      rows: '4',
      placeholder: t('projects.descriptionPlaceholder'),
    });
    description.value = current.project.description;
    const modal = openModal({
      title: t('projects.settings'),
      body: h(
        'div',
        { class: 'stack' },
        h('div', { class: 'field' }, h('label', { text: t('projects.name') }), name),
        h('div', { class: 'field' }, h('label', { text: t('projects.description') }), description),
        h(
          'button',
          {
            type: 'button',
            class: 'btn small',
            onclick: () => {
              modal.close();
              openMembers();
            },
          },
          icon('users', 14),
          t('board.manageMembers'),
        ),
      ),
      actions: [
        { label: t('common.cancel') },
        {
          label: t('common.save'),
          kind: 'primary',
          close: false,
          onClick: async () => {
            const value = name.value.trim();
            if (!value) {
              name.focus();
              return;
            }
            try {
              await api(`/api/projects/${encodeURIComponent(current.project.id)}`, {
                method: 'PATCH',
                body: { name: value, description: description.value },
              });
              toast(t('common.saved'), 'success');
              modal.close();
              await loadDetail();
            } catch (error) {
              toast(errorMessage(error), 'error');
            }
          },
        },
      ],
    });
  }

  async function deleteProject(): Promise<void> {
    if (!detail) return;
    const confirmed = await confirmDialog({
      title: t('projects.deleteProject'),
      message: t('projects.deleteProjectText', { name: detail.project.name }),
      confirmLabel: t('common.delete'),
      danger: true,
    });
    if (!confirmed) return;
    try {
      await api(`/api/projects/${encodeURIComponent(detail.project.id)}`, { method: 'DELETE' });
      toast(t('projects.projectDeleted'), 'success');
      navigate('/projects', { replace: true });
    } catch (error) {
      toast(errorMessage(error), 'error');
    }
  }

  async function moveToBoard(): Promise<void> {
    if (!detail) return;
    const confirmed = await confirmDialog({
      title: t('projects.moveToBoard'),
      message: t('projects.moveToBoardText', { name: detail.project.name }),
      confirmLabel: t('projects.moveToBoard'),
    });
    if (!confirmed) return;
    try {
      const response = await api<{ shared?: boolean }>(
        `/api/projects/${encodeURIComponent(detail.project.id)}/to-personal`,
        { method: 'POST' },
      );
      toast(t('projects.movedToBoard'), 'success');
      navigate(
        response.shared
          ? `/board?project=${encodeURIComponent(detail.project.id)}`
          : `/board?bacheca=${encodeURIComponent(detail.project.id)}`,
      );
    } catch (error) {
      toast(errorMessage(error), 'error');
    }
  }

  function openProjectMenu(anchor: HTMLElement): void {
    if (!detail) return;
    const items: MenuItem[] = [];
    if (detail.project.role === 'owner') {
      items.push({ label: t('projects.settings'), iconName: 'settings', onClick: openProjectSettings });
    }
    if (detail.project.chatRoomId) {
      items.push({
        label: t('board.projectChat'),
        iconName: 'chat',
        onClick: () => navigate(`/chat/${encodeURIComponent(detail!.project.chatRoomId!)}`),
      });
    }
    if (detail.project.role === 'owner') {
      items.push({
        label: t('projects.deleteProject'),
        iconName: 'trash',
        danger: true,
        onClick: () => void deleteProject(),
      });
    }
    showMenu(anchor, items);
  }

  async function createBoard(): Promise<void> {
    if (!detail) return;
    const name = await promptDialog({
      title: t('board.newBoard'),
      label: t('board.boardName'),
      placeholder: t('board.boardNamePlaceholder'),
      confirmLabel: t('common.create'),
    });
    if (!name) return;
    try {
      await api(`/api/projects/${encodeURIComponent(detail.project.id)}/boards`, {
        method: 'POST',
        body: { name },
      });
      toast(t('board.boardCreated'), 'success');
      await loadDetail();
    } catch (error) {
      toast(errorMessage(error), 'error');
    }
  }

  async function renameBoard(board: ProjectBoard): Promise<void> {
    if (!detail) return;
    const name = await promptDialog({
      title: t('board.renameBoard'),
      label: t('board.boardName'),
      value: board.name,
      confirmLabel: t('common.save'),
    });
    if (!name || name === board.name) return;
    try {
      await api(`/api/board/boards/${encodeURIComponent(board.id)}`, { method: 'PATCH', body: { name } });
      await loadDetail();
    } catch (error) {
      toast(errorMessage(error), 'error');
    }
  }

  async function deleteBoard(board: ProjectBoard): Promise<void> {
    if (!detail) return;
    const confirmed = await confirmDialog({
      title: t('board.deleteBoard'),
      message: t('board.deleteBoardText', { name: board.name }),
      confirmLabel: t('common.delete'),
      danger: true,
    });
    if (!confirmed) return;
    try {
      await api(`/api/board/boards/${encodeURIComponent(board.id)}`, { method: 'DELETE' });
      toast(t('board.boardDeleted'), 'success');
      await loadDetail();
    } catch (error) {
      toast(errorMessage(error), 'error');
    }
  }

  function openBoardMenu(anchor: HTMLElement, board: ProjectBoard): void {
    const items: MenuItem[] = [
      { label: t('board.renameBoard'), iconName: 'pencil', onClick: () => void renameBoard(board) },
    ];
    if (detail?.project.role === 'owner' && detail.boards.length > 1) {
      items.push({
        label: t('board.deleteBoard'),
        iconName: 'trash',
        danger: true,
        onClick: () => void deleteBoard(board),
      });
    }
    showMenu(anchor, items);
  }

  function boardCard(board: ProjectBoard): HTMLElement {
    const menuButton = h(
      'button',
      {
        type: 'button',
        class: 'icon-btn',
        'aria-label': t('board.boardMenu'),
        onclick: (event: MouseEvent) => {
          event.stopPropagation();
          openBoardMenu(menuButton, board);
        },
      },
      icon('more', 16),
    );
    return h(
      'article',
      {
        class: 'project-board-card',
        onclick: (event: MouseEvent) => {
          if ((event.target as Element).closest('button, a')) return;
          navigate(`/projects/${encodeURIComponent(detail!.project.id)}/boards/${encodeURIComponent(board.id)}`);
        },
      },
      h(
        'div',
        { class: 'project-board-head' },
        h('span', { class: 'project-board-icon' }, icon('kanban', 18)),
        h(
          'div',
          { class: 'grow' },
          h('strong', { text: board.name }),
          h('span', { text: board.description || t('projects.noDescription') }),
        ),
        menuButton,
      ),
      h(
        'div',
        { class: 'project-board-meta' },
        h('span', {}, icon('grid', 13), t('projects.columnsCount', { n: String(board.columnCount ?? 0) })),
        h('span', {}, icon('checkSquare', 13), t('projects.cardsCount', { n: String(board.cardCount ?? 0) })),
        h('span', { class: 'soft' }, relativeTime(board.updatedAt)),
        board.creator
          ? h(
              'span',
              { class: 'soft project-board-author' },
              icon('user', 13),
              t('projects.createdBy', { name: board.creator.displayName }),
            )
          : null,
      ),
      h(
        'a',
        {
          class: 'btn small',
          href: `/projects/${encodeURIComponent(detail!.project.id)}/boards/${encodeURIComponent(board.id)}`,
        },
        t('common.open'),
        icon('arrow', 14),
      ),
    );
  }

  function openNoteEditor(note?: ProjectNote): void {
    if (!detail) return;
    const title = h('input', {
      class: 'input',
      maxlength: '160',
      placeholder: t('projects.noteTitlePlaceholder'),
      value: note?.title ?? '',
    });
    const body = h('textarea', {
      class: 'input project-note-input',
      rows: '14',
      maxlength: '50000',
      placeholder: t('projects.noteBodyPlaceholder'),
    });
    body.value = note?.body ?? '';
    const actions: ModalAction[] = [{ label: t('common.cancel') }];
    if (note && (note.author.id === state.user?.id || detail.project.role === 'owner')) {
      actions.push({
        label: t('common.delete'),
        kind: 'danger',
        close: false,
        onClick: async () => {
          const confirmed = await confirmDialog({
            title: t('projects.deleteNote'),
            message: t('projects.deleteNoteText', { name: note.title || t('projects.untitledNote') }),
            confirmLabel: t('common.delete'),
            danger: true,
          });
          if (!confirmed) return;
          try {
            await api(`/api/projects/${encodeURIComponent(detail!.project.id)}/notes/${encodeURIComponent(note.id)}`, {
              method: 'DELETE',
            });
            toast(t('projects.noteDeleted'), 'success');
            modal.close();
            notesLoaded = false;
            await loadDetail();
          } catch (error) {
            toast(errorMessage(error), 'error');
          }
        },
      });
    }
    actions.push({
      label: t('common.save'),
      kind: 'primary',
      close: false,
      onClick: async () => {
        try {
          if (note) {
            await api(`/api/projects/${encodeURIComponent(detail!.project.id)}/notes/${encodeURIComponent(note.id)}`, {
              method: 'PATCH',
              body: { title: title.value, body: body.value },
            });
          } else {
            await api(`/api/projects/${encodeURIComponent(detail!.project.id)}/notes`, {
              method: 'POST',
              body: { title: title.value, body: body.value },
            });
          }
          toast(t('projects.noteSaved'), 'success');
          modal.close();
          notesLoaded = false;
          await loadDetail();
        } catch (error) {
          toast(errorMessage(error), 'error');
        }
      },
    });
    const modal = openModal({
      title: note ? t('projects.editNote') : t('projects.newNote'),
      wide: true,
      className: 'project-note-modal',
      body: h(
        'div',
        { class: 'stack' },
        h('div', { class: 'field' }, h('label', { text: t('projects.noteTitle') }), title),
        h('div', { class: 'field' }, h('label', { text: t('projects.noteBody') }), body),
        h('p', { class: 'soft', text: t('projects.noteHint') }),
      ),
      actions,
    });
    title.focus();
  }

  function openTaskCard(task: ProjectActivity): void {
    if (!detail) return;
    navigate(
      `/projects/${encodeURIComponent(detail.project.id)}/boards/${encodeURIComponent(task.boardId)}?card=${encodeURIComponent(task.id)}`,
    );
  }

  async function changeTaskStatus(task: ProjectActivity, status: TaskStatus): Promise<void> {
    if (task.status === status) return;
    try {
      await api(`/api/board/cards/${encodeURIComponent(task.id)}`, { method: 'PATCH', body: { status } });
      await loadTasks();
    } catch (error) {
      toast(errorMessage(error), 'error');
    }
  }

  async function createFolder(): Promise<void> {
    if (!detail) return;
    const name = await promptDialog({
      title: t('projects.newFolder'),
      label: t('projects.folderName'),
      confirmLabel: t('common.create'),
    });
    if (!name) return;
    try {
      await api(`/api/projects/${encodeURIComponent(detail.project.id)}/folders`, {
        method: 'POST',
        body: { name, parentId: filesParentId },
      });
      toast(t('projects.folderCreated'), 'success');
      await loadFiles(filesParentId);
    } catch (error) {
      toast(errorMessage(error), 'error');
    }
  }

  async function renameFile(file: ProjectFile): Promise<void> {
    const name = await promptDialog({
      title: t('common.rename'),
      label: t('projects.fileName'),
      value: file.name,
      confirmLabel: t('common.save'),
    });
    if (!name || name === file.name) return;
    try {
      await api(`/api/files/${encodeURIComponent(file.id)}`, { method: 'PATCH', body: { name } });
      await loadFiles(filesParentId);
    } catch (error) {
      toast(errorMessage(error), 'error');
    }
  }

  async function deleteFile(file: ProjectFile): Promise<void> {
    const confirmed = await confirmDialog({
      title: t('common.delete'),
      message: t('projects.deleteFileText', { name: file.name }),
      confirmLabel: t('common.delete'),
      danger: true,
    });
    if (!confirmed) return;
    try {
      await api(`/api/files/${encodeURIComponent(file.id)}`, { method: 'DELETE' });
      toast(t('projects.fileDeleted'), 'success');
      await loadFiles(filesParentId);
    } catch (error) {
      toast(errorMessage(error), 'error');
    }
  }

  function fileMenu(anchor: HTMLElement, file: ProjectFile): void {
    const items: MenuItem[] = [];
    if (file.kind === 'file') {
      items.push({
        label: t('common.download'),
        iconName: 'download',
        onClick: () => {
          const link = document.createElement('a');
          link.href = downloadUrl(file.id, { inline: false });
          link.download = file.name;
          link.click();
        },
      });
    }
    items.push({ label: t('common.rename'), iconName: 'pencil', onClick: () => void renameFile(file) });
    if (detail?.project.role === 'owner') {
      items.push({
        label: t('common.delete'),
        iconName: 'trash',
        danger: true,
        onClick: () => void deleteFile(file),
      });
    }
    showMenu(anchor, items);
  }

  function fileRow(file: ProjectFile): HTMLElement {
    const menuButton = h(
      'button',
      {
        type: 'button',
        class: 'icon-btn',
        'aria-label': t('projects.fileMenu'),
        onclick: (event: MouseEvent) => {
          event.stopPropagation();
          fileMenu(menuButton, file);
        },
      },
      icon('more', 16),
    );
    return h(
      'div',
      {
        class: 'project-file-row',
        role: 'listitem',
        tabindex: '0',
        onclick: () => {
          if (file.kind === 'folder') void loadFiles(file.id);
          else openFileViewer(file, { showDetails: false });
        },
        onkeydown: (event: KeyboardEvent) => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            if (file.kind === 'folder') void loadFiles(file.id);
            else openFileViewer(file, { showDetails: false });
          }
        },
      },
      h(
        'span',
        { class: `file-icon ${file.kind === 'folder' ? 'folder' : ''}` },
        icon(file.kind === 'folder' ? 'folder' : file.mime === 'application/pdf' ? 'pdf' : 'file', 18),
      ),
      h(
        'div',
        { class: 'grow' },
        h('strong', { class: 'project-file-name', text: file.name }),
        h('span', { class: 'project-file-meta' }, file.kind === 'folder' ? t('files.folder') : formatBytes(file.size)),
      ),
      h('span', { class: 'project-file-date', text: formatDate(file.updatedAt) }),
      h(
        'div',
        { class: 'row project-file-actions' },
        file.kind === 'file'
          ? h(
              'a',
              {
                class: 'icon-btn',
                href: downloadUrl(file.id, { inline: false }),
                download: file.name,
                'aria-label': t('common.download'),
                title: t('common.download'),
                onclick: (event: MouseEvent) => event.stopPropagation(),
              },
              icon('download', 15),
            )
          : null,
        menuButton,
      ),
    );
  }

  function renderOverview(): HTMLElement {
    if (!detail) return h('div');
    const { project, stats } = detail;
    const percent = storagePercent(stats.usedBytes, project.quotaBytes);
    const statItems = [
      { icon: 'kanban', label: t('projects.boards'), value: String(stats.boards) },
      { icon: 'checkSquare', label: t('projects.openCards'), value: String(stats.openCards) },
      { icon: 'check', label: t('projects.doneCards'), value: String(stats.doneCards) },
      { icon: 'paperclip', label: t('projects.files'), value: String(stats.files) },
      { icon: 'note', label: t('projects.notes'), value: String(stats.notes) },
      { icon: 'users', label: t('projects.members'), value: String(stats.members) },
    ];
    const boardsPreview = detail.boards.slice(0, 4);
    const notesPreview = detail.recentNotes.slice(0, 4);
    return h(
      'div',
      { class: 'stack project-overview' },
      h(
        'div',
        { class: 'project-stat-grid' },
        ...statItems.map((item) =>
          h(
            'div',
            { class: 'project-stat' },
            h('span', { class: 'project-stat-icon' }, icon(item.icon, 18)),
            h('b', { text: item.value }),
            h('span', { text: item.label }),
          ),
        ),
      ),
      h(
        'div',
        { class: 'project-storage-panel' },
        h(
          'div',
          { class: 'project-storage-head' },
          h(
            'div',
            {},
            h('span', { text: t('projects.storage') }),
            h('strong', { text: `${formatBytes(stats.usedBytes)} / ${formatQuota(project.quotaBytes)}` }),
          ),
          h('span', { text: `${percent}%` }),
        ),
        h(
          'div',
          { class: 'project-storage-track', role: 'progressbar', 'aria-valuenow': String(percent) },
          h('i', { style: { width: `${percent}%` } }),
        ),
        h('p', { class: 'soft', text: t('projects.storageHint') }),
      ),
      h(
        'div',
        { class: 'project-overview-columns' },
        h(
          'section',
          { class: 'project-panel' },
          h(
            'div',
            { class: 'project-panel-head' },
            h('h2', { text: t('projects.boards') }),
            h('button', { type: 'button', class: 'btn small', onclick: () => selectTab('boards') }, t('common.open')),
          ),
          boardsPreview.length === 0
            ? h('p', { class: 'soft', text: t('projects.noBoards') })
            : h(
                'div',
                { class: 'project-mini-list' },
                ...boardsPreview.map((board) =>
                  h(
                    'button',
                    {
                      type: 'button',
                      class: 'project-mini-row',
                      onclick: () =>
                        navigate(`/projects/${encodeURIComponent(project.id)}/boards/${encodeURIComponent(board.id)}`),
                    },
                    icon('kanban', 16),
                    h('span', { class: 'grow', text: board.name }),
                    h('span', { class: 'soft', text: t('projects.cardsCount', { n: String(board.cardCount ?? 0) }) }),
                    icon('chevron', 14),
                  ),
                ),
              ),
        ),
        h(
          'section',
          { class: 'project-panel' },
          h(
            'div',
            { class: 'project-panel-head' },
            h('h2', { text: t('projects.documentation') }),
            h('button', { type: 'button', class: 'btn small', onclick: () => selectTab('notes') }, t('common.open')),
          ),
          notesPreview.length === 0
            ? h('p', { class: 'soft', text: t('projects.noNotes') })
            : h(
                'div',
                { class: 'project-mini-list' },
                ...notesPreview.map((note) =>
                  h(
                    'button',
                    { type: 'button', class: 'project-mini-row', onclick: () => selectTab('notes') },
                    icon('note', 16),
                    h('span', { class: 'grow', text: note.title || t('projects.untitledNote') }),
                    h('span', { class: 'soft', text: relativeTime(note.updatedAt) }),
                    icon('chevron', 14),
                  ),
                ),
              ),
        ),
      ),
      h(
        'section',
        { class: 'project-panel' },
        h(
          'div',
          { class: 'project-panel-head' },
          h('h2', { text: t('projects.members') }),
          h('button', { type: 'button', class: 'btn small', onclick: openMembers }, t('board.manageMembers')),
        ),
        h(
          'div',
          { class: 'project-member-strip' },
          ...detail.members.map((member) =>
            h(
              'div',
              { class: 'project-member-chip' },
              avatarEl(member, { size: 'sm', showStatus: false }),
              h('span', { text: member.displayName }),
              h('small', { text: t(`board.role.${member.role}`) }),
            ),
          ),
        ),
      ),
    );
  }

  function renderBoards(): HTMLElement {
    if (!detail) return h('div');
    return h(
      'div',
      { class: 'stack' },
      h(
        'div',
        { class: 'project-section-head' },
        h(
          'div',
          {},
          h('h2', { text: t('projects.boards') }),
          h('p', { class: 'soft', text: t('projects.boardsHint') }),
        ),
        h(
          'button',
          { type: 'button', class: 'btn primary', onclick: () => void createBoard() },
          icon('plus', 16),
          t('board.newBoard'),
        ),
      ),
      detail.boards.length === 0
        ? emptyState(
            'kanban',
            t('projects.noBoards'),
            t('projects.noBoardsText'),
            h(
              'button',
              { type: 'button', class: 'btn primary', onclick: () => void createBoard() },
              icon('plus', 16),
              t('board.newBoard'),
            ),
          )
        : h('div', { class: 'project-board-grid' }, ...detail.boards.map(boardCard)),
    );
  }

  function renderTasks(): HTMLElement {
    if (!detail) return h('div');
    if (tasksLoading && !tasksLoaded) {
      return h('div', { class: 'board-status', role: 'status' }, icon('checkSquare', 19), t('common.loading'));
    }
    const filtered = tasks.filter((task) => {
      if (taskFilter !== 'all' && task.status !== taskFilter) return false;
      if (taskMine && !task.assignees.some((member) => member.id === state.user?.id)) return false;
      return true;
    });
    const filters: Array<{ key: 'all' | TaskStatus; label: string }> = [
      { key: 'all', label: t('projects.all') },
      { key: 'todo', label: t('board.status.todo') },
      { key: 'doing', label: t('board.status.doing') },
      { key: 'done', label: t('board.status.done') },
    ];
    return h(
      'div',
      { class: 'stack' },
      h(
        'div',
        { class: 'project-section-head' },
        h(
          'div',
          {},
          h('h2', { text: t('projects.activities') }),
          h('p', { class: 'soft', text: t('projects.tasksHint') }),
        ),
      ),
      h(
        'div',
        { class: 'project-task-toolbar' },
        h(
          'div',
          { class: 'project-filter-pills' },
          ...filters.map((entry) =>
            h(
              'button',
              {
                type: 'button',
                class: `project-filter-pill${taskFilter === entry.key ? ' on' : ''}`,
                onclick: () => {
                  taskFilter = entry.key;
                  render();
                },
              },
              entry.label,
            ),
          ),
        ),
        h(
          'label',
          { class: 'project-mine-toggle' },
          h('input', {
            type: 'checkbox',
            checked: taskMine,
            onchange: (event: Event) => {
              taskMine = (event.currentTarget as HTMLInputElement).checked;
              render();
            },
          }),
          h('span', { text: t('projects.onlyMine') }),
        ),
      ),
      filtered.length === 0
        ? emptyState(
            'checkSquare',
            t('projects.noTasksTitle'),
            t('projects.noTasksText'),
            h(
              'button',
              {
                type: 'button',
                class: 'btn primary',
                onclick: () => selectTab('boards'),
              },
              t('projects.boards'),
            ),
          )
        : h(
            'div',
            { class: 'project-task-list' },
            ...filtered.map((task) =>
              h(
                'article',
                { class: 'project-task-row' },
                h(
                  'select',
                  {
                    class: `project-task-status ${statusClass(task.status)}`,
                    'aria-label': t('board.cardStatus'),
                    onchange: (event: Event) =>
                      void changeTaskStatus(task, (event.currentTarget as HTMLSelectElement).value as TaskStatus),
                    onclick: (event: MouseEvent) => event.stopPropagation(),
                  },
                  ...(['todo', 'doing', 'done'] as TaskStatus[]).map((status) =>
                    h('option', { value: status, selected: status === task.status, text: statusLabel(status) }),
                  ),
                ),
                h(
                  'button',
                  {
                    type: 'button',
                    class: 'project-task-main',
                    onclick: () => openTaskCard(task),
                  },
                  h('strong', { text: task.title }),
                  h(
                    'span',
                    { class: 'project-task-meta' },
                    `${task.boardName} · ${task.columnTitle}`,
                    task.tasksTotal > 0 ? ` · ${task.tasksDone}/${task.tasksTotal}` : '',
                    task.dueAt ? ` · ${t('projects.due', { date: formatDate(task.dueAt) })}` : '',
                  ),
                ),
                h(
                  'div',
                  { class: 'avatar-stack project-task-people' },
                  ...task.assignees
                    .slice(0, 4)
                    .map((member) =>
                      avatarEl({ id: member.id, displayName: member.displayName }, { size: 'sm', showStatus: false }),
                    ),
                ),
                task.commentCount > 0
                  ? h(
                      'span',
                      { class: 'project-task-count', title: t('board.comments') },
                      icon('chat', 12),
                      String(task.commentCount),
                    )
                  : null,
                task.attachmentCount > 0
                  ? h(
                      'span',
                      { class: 'project-task-count', title: t('board.attachments') },
                      icon('paperclip', 12),
                      String(task.attachmentCount),
                    )
                  : null,
              ),
            ),
          ),
    );
  }

  function renderNotes(): HTMLElement {
    if (!detail) return h('div');
    if (notesLoading && !notesLoaded) {
      return h('div', { class: 'board-status', role: 'status' }, icon('note', 19), t('common.loading'));
    }
    return h(
      'div',
      { class: 'stack' },
      h(
        'div',
        { class: 'project-section-head' },
        h(
          'div',
          {},
          h('h2', { text: t('projects.documentation') }),
          h('p', { class: 'soft', text: t('projects.notesHint') }),
        ),
        h(
          'button',
          { type: 'button', class: 'btn primary', onclick: () => openNoteEditor() },
          icon('plus', 16),
          t('projects.newNote'),
        ),
      ),
      notes.length === 0
        ? emptyState(
            'note',
            t('projects.noNotes'),
            t('projects.noNotesText'),
            h(
              'button',
              { type: 'button', class: 'btn primary', onclick: () => openNoteEditor() },
              icon('plus', 16),
              t('projects.newNote'),
            ),
          )
        : h(
            'div',
            { class: 'project-note-grid' },
            ...notes.map((note) =>
              h(
                'article',
                {
                  class: 'project-note-card',
                  tabindex: '0',
                  onclick: () => openNoteEditor(note),
                  onkeydown: (event: KeyboardEvent) => {
                    if (event.key === 'Enter' || event.key === ' ') {
                      event.preventDefault();
                      openNoteEditor(note);
                    }
                  },
                },
                h(
                  'div',
                  { class: 'project-note-head' },
                  h('span', {}, icon('note', 16)),
                  h('strong', { text: note.title || t('projects.untitledNote') }),
                ),
                h('p', { text: note.body.slice(0, 220) }),
                h(
                  'div',
                  { class: 'project-note-foot' },
                  h('span', { text: note.author.displayName }),
                  h('span', { text: relativeTime(note.updatedAt) }),
                ),
              ),
            ),
          ),
    );
  }

  function renderFiles(): HTMLElement {
    if (!detail) return h('div');
    if (filesLoading && !filesLoaded) {
      return h('div', { class: 'board-status', role: 'status' }, icon('folder', 19), t('common.loading'));
    }
    const percent = storagePercent(filesStorage.usedBytes, filesStorage.quotaBytes);
    const uploadInput = h('input', {
      type: 'file',
      hidden: true,
      multiple: true,
      'aria-label': t('projects.uploadFiles'),
    });
    uploadInput.addEventListener('change', async () => {
      const selected = [...(uploadInput.files ?? [])];
      uploadInput.value = '';
      if (selected.length === 0) return;
      const uploaded = await enqueueUploads(selected, filesParentId, detail?.project.id ?? null);
      if (uploaded.some(Boolean)) await loadFiles(filesParentId);
    });
    return h(
      'div',
      { class: 'stack' },
      h(
        'div',
        { class: 'project-section-head' },
        h(
          'div',
          {},
          h('h2', { text: t('projects.projectFiles') }),
          h('p', { class: 'soft', text: t('projects.filesHint') }),
        ),
        h(
          'div',
          { class: 'row wrap' },
          h(
            'button',
            { type: 'button', class: 'btn', onclick: () => uploadInput.click() },
            icon('upload', 16),
            t('projects.uploadFiles'),
          ),
          h(
            'button',
            { type: 'button', class: 'btn', onclick: () => void createFolder() },
            icon('folder', 16),
            t('projects.newFolder'),
          ),
        ),
      ),
      uploadInput,
      h(
        'div',
        { class: 'project-storage-panel compact' },
        h(
          'div',
          { class: 'project-storage-head' },
          h(
            'div',
            {},
            h('span', { text: t('projects.storage') }),
            h('strong', { text: `${formatBytes(filesStorage.usedBytes)} / ${formatQuota(filesStorage.quotaBytes)}` }),
          ),
          h('span', { text: `${percent}%` }),
        ),
        h(
          'div',
          { class: 'project-storage-track', role: 'progressbar', 'aria-valuenow': String(percent) },
          h('i', { style: { width: `${percent}%` } }),
        ),
      ),
      h(
        'div',
        { class: 'breadcrumb project-breadcrumb' },
        h(
          'button',
          {
            type: 'button',
            onclick: () => void loadFiles(null),
          },
          icon('folder', 14),
          t('projects.rootFolder'),
        ),
        ...filesBreadcrumb.map((crumb) =>
          h(
            'span',
            { class: 'project-crumb' },
            h('span', { class: 'sep', text: '/' }),
            h('button', { type: 'button', onclick: () => void loadFiles(crumb.id), text: crumb.name }),
          ),
        ),
      ),
      files.length === 0
        ? emptyState(
            'folder',
            t('projects.emptyFilesTitle'),
            t('projects.emptyFilesText'),
            h(
              'button',
              { type: 'button', class: 'btn primary', onclick: () => uploadInput.click() },
              icon('upload', 16),
              t('projects.uploadFiles'),
            ),
          )
        : h('div', { class: 'project-file-list', role: 'list' }, ...files.map(fileRow)),
    );
  }

  function renderTab(): HTMLElement {
    if (!detail) return h('div');
    if (tab === 'overview') return renderOverview();
    if (tab === 'boards') return renderBoards();
    if (tab === 'tasks') {
      if (!tasksLoaded && !tasksLoading) void loadTasks();
      return renderTasks();
    }
    if (tab === 'notes') {
      if (!notesLoaded && !notesLoading) void loadNotes();
      return renderNotes();
    }
    if (!filesLoaded && !filesLoading) void loadFiles(null);
    return renderFiles();
  }

  function renderWorkspace(): void {
    if (!detail) {
      page.replaceChildren(
        h('div', { class: 'page-head' }, h('div', { class: 'grow' }, h('h1', { text: t('projects.title') }))),
      );
      if (loading)
        page.append(h('div', { class: 'board-status', role: 'status' }, icon('briefcase', 19), t('common.loading')));
      else if (failed)
        page.append(
          h(
            'div',
            { class: 'board-status', role: 'alert' },
            icon('cloud', 19),
            h('span', { text: t('projects.loadError') }),
            h('button', { type: 'button', class: 'btn small', onclick: () => void loadDetail() }, t('common.retry')),
          ),
        );
      return;
    }
    const { project } = detail;
    const head = h(
      'div',
      { class: 'page-head project-head' },
      h(
        'div',
        { class: 'grow' },
        h('a', { class: 'project-back', href: '/projects' }, icon('arrowLeft', 14), t('projects.title')),
        h('h1', { text: project.name }),
        h('p', { class: 'sub', text: project.description || t('projects.noDescription') }),
      ),
      h(
        'div',
        { class: 'actions' },
        project.chatRoomId
          ? h(
              'button',
              {
                type: 'button',
                class: 'btn small',
                onclick: () => navigate(`/chat/${encodeURIComponent(project.chatRoomId!)}`),
              },
              icon('chat', 15),
              t('board.projectChat'),
            )
          : null,
        h(
          'button',
          { type: 'button', class: 'btn small', onclick: () => void moveToBoard() },
          icon('kanban', 15),
          t('projects.moveToBoard'),
        ),
        h(
          'button',
          { type: 'button', class: 'btn small', onclick: openMembers },
          icon('users', 15),
          t('projects.members'),
        ),
        h(
          'button',
          {
            type: 'button',
            class: 'icon-btn',
            'aria-label': t('projects.settings'),
            onclick: (event: MouseEvent) => openProjectMenu(event.currentTarget as HTMLElement),
          },
          icon('more', 18),
        ),
      ),
    );
    const tabs = h(
      'div',
      { class: 'project-tabs', role: 'tablist', 'aria-label': t('projects.title') },
      ...TABS.map((entry) =>
        h(
          'button',
          {
            type: 'button',
            role: 'tab',
            'aria-selected': tab === entry ? 'true' : 'false',
            class: tab === entry ? 'on' : '',
            onclick: () => selectTab(entry),
          },
          t(`projects.tab.${entry}`),
        ),
      ),
    );
    sectionsHost = h('div', { class: 'stack project-section' }, renderTab());
    page.replaceChildren(head, tabs, sectionsHost);
  }

  function render(): void {
    if (disposed) return;
    if (projectId) renderWorkspace();
    else renderList();
  }

  render();
  if (projectId) void loadDetail();
  else void loadProjects();

  return {
    node: page,
    destroy: () => {
      disposed = true;
    },
  };
}
