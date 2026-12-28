import { UserBatchDeleteEventHandler } from './user-batch-delete.event.handler';
import { UserDeleteEventHandler } from './user-delete-event.handler';

const USER_ID = 'user-1';

/** Answers every query with nothing, except the lookups the clean-up can't go on without. */
function fakePool(genderTableExists: boolean) {
    const queries: string[] = [];
    const client = {
        query: jest.fn(async (sql: string) => {
            queries.push(sql);
            if (sql.startsWith('SELECT email')) {
                return { rows: [{ email: 'someone@example.com', is_deleted: true }] };
            }
            if (sql.includes('to_regclass')) {
                return { rows: [{ exists: sql.includes('user_gender_edit') ? genderTableExists : true }] };
            }
            return { rows: [] };
        }),
        release: jest.fn(),
    };
    return { pool: { connect: async () => client } as any, queries };
}

describe('Deleting an account deletes its one-time changes', () => {
    const run = {
        'user.delete': async (pool: any) =>
            new UserDeleteEventHandler(pool, null, { sendHtmlEmail: jest.fn() } as any)
                .handle(JSON.stringify(JSON.stringify({ userId: USER_ID, timestamp: 1 }))),
        'user.batchDelete': async (pool: any) =>
            new UserBatchDeleteEventHandler(pool, null).handle('{}'),
    };

    describe.each(Object.keys(run))('%s', (event) => {
        it('deletes the birthday row and the gender row', async () => {
            const { pool, queries } = fakePool(true);
            await run[event](pool);
            expect(queries).toContain('DELETE FROM user_birthday_edit WHERE user_id = $1');
            expect(queries).toContain('DELETE FROM user_gender_edit WHERE user_id = $1');
            expect(queries).toContain('COMMIT');
        });

        it('leaves the gender table alone until the API has created it', async () => {
            const { pool, queries } = fakePool(false);
            await run[event](pool);
            expect(queries).toContain('DELETE FROM user_birthday_edit WHERE user_id = $1');
            expect(queries).not.toContain('DELETE FROM user_gender_edit WHERE user_id = $1');
            expect(queries).toContain('COMMIT');
        });
    });
});
