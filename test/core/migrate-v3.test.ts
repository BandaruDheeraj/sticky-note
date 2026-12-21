import { describe, expect, it } from 'vitest';
import { convertV3Thread, v3SessionIds, v3Threads, v3TranscriptContent } from '../../src/core/migrate-v3.js';

const now = new Date('2026-12-20T12:00:00Z');

const v3 = {
  id: '6869e313-b4fa-4f20-b894-c72da6265c8e',
  status: 'stale',
  user: 'grantharris',
  branch: 'feature/search-optimization',
  created_at: '2026-04-09T10:00:00.000Z',
  closed_at: null,
  last_activity_at: '2026-05-10T23:17:07.508Z',
  files_touched: ['bin/mcp-server.js', 'bin/mcp-server.js', 'bin/cli.js'],
  narrative: 'Optimizing the search_threads tool.',
  last_note: 'Stuck on the regex.',
  failed_approaches: ['Built an in-memory index; went stale after writes.'],
  related_session_ids: ['s-1', 's-1', 's-2'],
  contributors: ['dbandaru'],
  work_type: 'debugging',
  tool: 'claude-code',
};

describe('convertV3Thread', () => {
  it('maps v3 fields onto a v4 thread', () => {
    const t = convertV3Thread(v3, now);
    expect(t).toMatchObject({
      id: v3.id,
      status: 'stale',
      workType: 'investigation',
      author: { name: 'grantharris' },
      contributors: [{ name: 'grantharris' }, { name: 'dbandaru' }],
      branch: 'feature/search-optimization',
      files: ['bin/mcp-server.js', 'bin/cli.js'],
      narrative: 'Optimizing the search_threads tool.\n\nStuck on the regex.',
      failedApproaches: [{ description: 'Built an in-memory index; went stale after writes.', at: '2026-04-09T10:00:00.000Z' }],
      sessions: [
        { id: 's-1', agent: 'claude-code', startedAt: '2026-04-09T10:00:00.000Z', endedAt: null, lastActiveAt: '2026-05-10T23:17:07.508Z' },
        { id: 's-2', agent: 'claude-code', startedAt: '2026-04-09T10:00:00.000Z', endedAt: null, lastActiveAt: '2026-05-10T23:17:07.508Z' },
      ],
      createdAt: '2026-04-09T10:00:00.000Z',
      updatedAt: '2026-05-10T23:17:07.508Z',
      closedAt: null,
    });
    expect(t.title.length).toBeGreaterThan(0);
  });

  it('maps v3 status names and unknown work types', () => {
    expect(convertV3Thread({ ...v3, status: 'open', work_type: 'something-else' }, now)).toMatchObject({ status: 'active', workType: 'other' });
    expect(convertV3Thread({ ...v3, status: 'stuck' }, now).status).toBe('stuck');
  });

  it('brings expired v3 threads over as tombstones', () => {
    const t = convertV3Thread({ id: 'old-1', status: 'expired', user: 'dbandaru', closed_at: '2026-04-13T21:25:13.814Z', files_touched: ['a.ts'] }, now);
    expect(t).toMatchObject({ status: 'expired', title: '(expired)', files: [], narrative: '' });
  });

  it('tolerates missing fields', () => {
    const t = convertV3Thread({ id: 'bare' }, now);
    expect(t).toMatchObject({ id: 'bare', status: 'active', author: { name: 'unknown' }, branch: null, files: [], createdAt: now.toISOString() });
  });
});

describe('v3 file readers', () => {
  it('finds threads and their session ids, ignoring junk entries', () => {
    const data = { version: '2', threads: [v3, { no: 'id' }, null] };
    expect(v3Threads(data)).toHaveLength(1);
    expect(v3SessionIds(v3)).toEqual(['s-1', 's-2']);
  });

  it('unwraps transcript files, redacting only when the file was not already redacted', () => {
    const redact = (t: string) => t.replace(/SECRET/g, '[REDACTED]');
    const wrapper = (redacted: boolean) => JSON.stringify({ session_id: 's', redacted, transcript: '{"type":"user"} SECRET' });
    expect(v3TranscriptContent(wrapper(true), redact)).toBe('{"type":"user"} SECRET');
    expect(v3TranscriptContent(wrapper(false), redact)).toBe('{"type":"user"} [REDACTED]');
    expect(v3TranscriptContent('not json', redact)).toBeNull();
    expect(v3TranscriptContent(JSON.stringify({ transcript: 3 }), redact)).toBeNull();
  });
});
