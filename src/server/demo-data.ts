import { randomUUID } from 'node:crypto';
import { Store } from './store.js';
import type { EventData, TaskEvent } from '../shared/events.js';

export function seedDemo(store: Store) {
  const now = Date.now();
  const examples: {
    id: string;
    collector: string;
    title: string;
    objective: string;
    project: string;
    machine: string;
    age: number;
    events: EventData[];
  }[] = [
    {
      id: 'd0000000-0000-4000-8000-000000000001',
      collector: 'demo-studio',
      title: 'Make the photo library feel faster',
      objective: 'Reduce load time and keep the gallery smooth on mobile.',
      project: 'photo-library',
      machine: 'studio-mac',
      age: 42,
      events: [
        {
          kind: 'plan',
          milestones: [
            { text: 'Trace the slow gallery requests', completed: true },
            { text: 'Add thumbnail caching', completed: true },
            { text: 'Check scrolling on mobile', completed: false },
            { text: 'Run the regression suite', completed: false },
          ],
        },
        {
          kind: 'progress',
          text: 'Thumbnail caching is in place. I’m checking the mobile gallery to make sure images stay sharp as you scroll.',
        },
        {
          kind: 'command',
          itemId: 'demo-cmd-1',
          command: 'npm run test:gallery',
          output:
            'DEMO OUTPUT\n✓ cached thumbnails render\n✓ gallery handles missing images\nMobile checks still in progress.',
          truncated: false,
          status: 'in_progress',
          exitCode: null,
        },
        {
          kind: 'files',
          changes: [
            { path: 'src/gallery/Thumbnail.tsx', kind: 'update' },
            { path: 'src/cache/thumbnails.ts', kind: 'add' },
          ],
          status: 'completed',
        },
      ],
    },
    {
      id: 'd0000000-0000-4000-8000-000000000002',
      collector: 'demo-studio',
      title: 'Bring order to the notes archive',
      objective: 'Group imported notes without losing their original links.',
      project: 'fieldnotes',
      machine: 'studio-mac',
      age: 29,
      events: [
        {
          kind: 'plan',
          milestones: [
            { text: 'Inspect the imported note formats', completed: true },
            { text: 'Confirm how duplicates should be handled', completed: false },
            { text: 'Build and validate the importer', completed: false },
          ],
        },
        {
          kind: 'progress',
          text: 'The import mapping is ready. There are notes with matching titles but different content; a merge preference is needed before continuing.',
        },
        { kind: 'input', text: 'Keep both versions of duplicate notes, or merge them?' },
      ],
    },
    {
      id: 'd0000000-0000-4000-8000-000000000003',
      collector: 'demo-lab',
      title: 'Check the nightly backup routine',
      objective: 'Inspect backup rotation and document the restore procedure.',
      project: 'homelab',
      machine: 'lab-mini',
      age: 18,
      events: [
        {
          kind: 'progress',
          text: 'I found the rotation settings and started checking the restore steps. No validation results have been reported yet.',
        },
        {
          kind: 'command',
          itemId: 'demo-cmd-2',
          command: 'cat docs/restore.md',
          output: '',
          truncated: true,
          status: 'completed',
          exitCode: 0,
        },
      ],
    },
    {
      id: 'd0000000-0000-4000-8000-000000000004',
      collector: 'demo-studio',
      title: 'Give the reading list a fresh start',
      objective: 'Add keyboard navigation and simplify saved article filters.',
      project: 'reading-room',
      machine: 'studio-mac',
      age: 72,
      events: [
        {
          kind: 'progress',
          text: 'Keyboard navigation and the new filters are implemented. The model turn has ended; review the result before treating the overall task as complete.',
        },
        { kind: 'turn-ended', failed: false },
        { kind: 'run-ended', exitCode: 0, interrupted: false },
      ],
    },
    {
      id: 'd0000000-0000-4000-8000-000000000005',
      collector: 'demo-studio',
      title: 'Tidy up the weekly digest',
      objective: 'Improve email spacing and fix broken article links.',
      project: 'weekly-digest',
      machine: 'studio-mac',
      age: 115,
      events: [
        {
          kind: 'plan',
          milestones: [
            { text: 'Repair article links', completed: true },
            { text: 'Adjust email spacing', completed: true },
            { text: 'Check the rendered email', completed: true },
          ],
        },
        {
          kind: 'progress',
          text: 'The spacing is consistent and article links resolve correctly. The result is ready.',
        },
        { kind: 'turn-ended', failed: false },
        {
          kind: 'report',
          status: 'completed',
          text: 'Demo: email layout and link fixes reviewed and accepted.',
          validation: 'Demo: 18 checks passed; desktop and mobile previews reviewed.',
        },
      ],
    },
  ];
  for (const x of examples) {
    if (store.task(x.id)) continue;
    const data: EventData[] = [
      {
        kind: 'created',
        title: x.title,
        objective: x.objective,
        project: x.project,
        machine: x.machine,
        demo: true,
      },
      { kind: 'started' },
      ...x.events,
    ];
    const events: TaskEvent[] = data.map((d, i) => ({
      version: 1,
      id: randomUUID(),
      taskId: x.id,
      seq: i + 1,
      at: new Date(now - x.age * 60000 + i * 60000).toISOString(),
      data: d,
    }));
    store.ingest(x.collector, events);
  }
  store.heartbeat('demo-lab', 'lab-mini', 3, 0, new Date(now - 5 * 60000).toISOString());
  demoHeartbeat(store);
}
export function demoHeartbeat(store: Store) {
  store.heartbeat('demo-studio', 'studio-mac', 0, 0);
}
