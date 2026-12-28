import { UserBatchDeleteEventHandler } from './user-batch-delete.event.handler';
import { UserDeleteEventHandler } from './user-delete-event.handler';

const USER_ID = 'user-1';
const POST_ID = 'post-1';

/** One event of theirs and one report about a photo of theirs; every other lookup finds nothing. */
function fakePool(memoriesExist: boolean) {
    const queries: { sql: string; params?: unknown[] }[] = [];
    const client = {
        query: jest.fn(async (sql: string, params?: unknown[]) => {
            queries.push({ sql, params });
            if (sql.startsWith('SELECT email')) {
                return { rows: [{ email: 'someone@example.com', is_deleted: true }] };
            }
            if (sql.includes('to_regclass')) {
                return { rows: [{ exists: sql.includes(`'memory'`) ? memoriesExist : true }] };
            }
            if (sql.startsWith('SELECT id FROM post WHERE user_id')) {
                return { rows: [{ id: POST_ID }] };
            }
            if (sql.includes('reported_memory_id IS NOT NULL')) {
                return { rows: [{ id: 'report-1', reported_memory_id: 'memory-1' }] };
            }
            return { rows: [] };
        }),
        release: jest.fn(),
    };
    const indexOf = (part: string) => queries.findIndex(({ sql }) => sql.includes(part));
    return { pool: { connect: async () => client } as any, queries, indexOf };
}

describe('Deleting an account deletes its memories', () => {
    const run = {
        'user.delete': async (pool: any) =>
            new UserDeleteEventHandler(pool, null, { sendHtmlEmail: jest.fn() } as any)
                .handle(JSON.stringify(JSON.stringify({ userId: USER_ID, timestamp: 1 }))),
        'user.batchDelete': async (pool: any) =>
            new UserBatchDeleteEventHandler(pool, null).handle('{}'),
    };

    describe.each(Object.keys(run))('%s', (event) => {
        it('deletes the rows of their events while the participants still lead to them', async () => {
            const { pool, queries, indexOf } = fakePool(true);
            await run[event](pool);
            const rows = indexOf(`'memoriesAdded', 'memoriesAsk', 'memoryRemovalRequest'`);
            expect(rows).toBeGreaterThan(-1);
            expect(queries[rows].params).toEqual([POST_ID]);
            expect(rows).toBeLessThan(indexOf('DELETE FROM post_participant'));
        });

        it('marks the events of their photos, then clears the traces, then deletes the photos', async () => {
            const { pool, indexOf } = fakePool(true);
            await run[event](pool);
            const steps = [
                'UPDATE memory_event SET dirty = true',
                'DELETE FROM notification n',
                'DELETE FROM memory WHERE added_by',
                'DELETE FROM memory_on_profile',
                'DELETE FROM memory_removal_request',
                'DELETE FROM memory_removal_push',
                'COMMIT',
            ].map(indexOf);
            expect(steps).not.toContain(-1);
            expect(steps).toEqual([...steps].sort((a, b) => a - b));
        });

        it('archives reports about their photos before deleting them', async () => {
            const { pool, queries, indexOf } = fakePool(true);
            await run[event](pool);
            const archived = indexOf('INSERT INTO archived_report');
            expect(queries[archived].params).toEqual([
                'report-1',
                JSON.stringify({ id: 'report-1', reported_memory_id: 'memory-1' }),
            ]);
            expect(archived).toBeLessThan(indexOf('DELETE FROM report WHERE reported_user_id'));
        });

        it('leaves everything of memories alone until the API has created the tables', async () => {
            const { pool, queries } = fakePool(false);
            await run[event](pool);
            const touched = queries.filter(({ sql }) => /memory_|FROM memory |memoriesAdded/.test(sql));
            expect(touched).toEqual([]);
            expect(queries.map(({ sql }) => sql)).toContain('COMMIT');
        });
    });
});
