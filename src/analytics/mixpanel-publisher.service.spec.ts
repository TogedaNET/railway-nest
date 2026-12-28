import { of } from 'rxjs';
import { AnalyticsConfig, readAnalyticsConfig } from './analytics.config';
import {
  AnalyticsEvent,
  MixpanelPublisher,
} from './mixpanel-publisher.service';

describe('MixpanelPublisher', () => {
  const config: AnalyticsConfig = {
    ...readAnalyticsConfig({}),
    projectId: 'test-project',
    projectToken: 'test-token',
    importAuthorization: 'Basic c2E6c2VjcmV0',
  };
  const event = (key: string): AnalyticsEvent => ({
    key,
    name: 'Event Ended',
    distinctId: 'u1',
    time: new Date('2026-12-01T10:00:00Z'),
    properties: { postId: 'p1', clubId: undefined, isPaid: false, price: 0 },
  });
  let http: { post: jest.Mock };
  let pool: { query: jest.Mock };

  beforeEach(() => {
    http = { post: jest.fn() };
    pool = { query: jest.fn().mockResolvedValue({ rows: [] }) };
  });

  const recordedKeys = () =>
    pool.query.mock.calls.flatMap(([, params]) => params[0]);

  it('derives a 32-character hex $insert_id from the key, the same every time', () => {
    expect(MixpanelPublisher.insertId('att:v1:p1:u1')).toMatch(
      /^[0-9a-f]{32}$/,
    );
    expect(MixpanelPublisher.insertId('att:v1:p1:u1')).toBe(
      MixpanelPublisher.insertId('att:v1:p1:u1'),
    );
    expect(MixpanelPublisher.insertId('att:v1:p1:u1')).not.toBe(
      MixpanelPublisher.insertId('att:v1:p1:u2'),
    );
  });

  it('sends typed properties with an explicit time and records the accepted keys', async () => {
    http.post.mockReturnValue(
      of({ status: 200, data: { code: 200, num_records_imported: 1 } }),
    );
    const publisher = new MixpanelPublisher(http as any, pool as any, config);

    await expect(publisher.publishOnce([event('ended:p1')])).resolves.toBe(1);

    const [url, body, options] = http.post.mock.calls[0];
    expect(url).toBe('https://api-eu.mixpanel.com/import');
    expect(options.params).toEqual({ strict: 1, project_id: 'test-project' });
    expect(options.headers.Authorization).toBe('Basic c2E6c2VjcmV0');
    expect(body[0]).toEqual({
      event: 'Event Ended',
      properties: {
        postId: 'p1',
        isPaid: false,
        price: 0,
        time: Date.parse('2026-12-01T10:00:00Z'),
        distinct_id: 'u1',
        $insert_id: MixpanelPublisher.insertId('ended:p1'),
      },
    });
    expect(recordedKeys()).toEqual(['ended:p1']);
  });

  it('records only the events Mixpanel accepted when it rejects some of a batch', async () => {
    http.post.mockReturnValue(
      of({
        status: 400,
        data: {
          code: 400,
          num_records_imported: 1,
          failed_records: [
            {
              index: 1,
              insert_id: MixpanelPublisher.insertId('ended:p2'),
              field: 'x',
              message: 'bad',
            },
          ],
        },
      }),
    );
    const publisher = new MixpanelPublisher(http as any, pool as any, config);
    jest
      .spyOn((publisher as any).logger, 'error')
      .mockImplementation(() => undefined);

    await expect(
      publisher.publishOnce([event('ended:p1'), event('ended:p2')]),
    ).resolves.toBe(1);
    expect(recordedKeys()).toEqual(['ended:p1']);
  });

  it('authorizes /import with the service account, or else the existing MIXPANEL_API_KEY', () => {
    expect(
      readAnalyticsConfig({
        MIXPANEL_SERVICE_ACCOUNT_USERNAME: 'sa',
        MIXPANEL_SERVICE_ACCOUNT_SECRET: 'secret',
        MIXPANEL_API_KEY: 'other',
      }).importAuthorization,
    ).toBe(`Basic ${Buffer.from('sa:secret').toString('base64')}`);
    expect(
      readAnalyticsConfig({ MIXPANEL_API_KEY: 'c2E6c2VjcmV0' })
        .importAuthorization,
    ).toBe('Basic c2E6c2VjcmV0');
    expect(readAnalyticsConfig({}).importAuthorization).toBeUndefined();
  });

  it('refuses to write to the production project outside PROD', async () => {
    const publisher = new MixpanelPublisher(http as any, pool as any, {
      ...config,
      projectId: config.productionProjectId,
    });

    await expect(publisher.publishOnce([event('ended:p1')])).rejects.toThrow(
      'outside PROD',
    );
    expect(http.post).not.toHaveBeenCalled();
  });

  it('writes to the production project from PROD', async () => {
    http.post.mockReturnValue(of({ status: 200, data: { code: 200 } }));
    const publisher = new MixpanelPublisher(http as any, pool as any, {
      ...config,
      projectId: config.productionProjectId,
      isProduction: true,
    });

    await expect(publisher.publishOnce([event('ended:p1')])).resolves.toBe(1);
  });

  it('treats a profile update Mixpanel did not confirm as a failure, although it answers 200', async () => {
    http.post.mockReturnValue(
      of({ status: 200, data: { status: 0, error: 'invalid' } }),
    );
    const publisher = new MixpanelPublisher(http as any, pool as any, config);

    await expect(
      publisher.updateProfiles([
        { distinctId: 'u1', set: { homeCity: 'Sofia' } },
      ]),
    ).rejects.toThrow('rejected');
  });

  it('sends $set and $set_once as separate updates with the project token', async () => {
    http.post.mockReturnValue(of({ status: 200, data: { status: 1 } }));
    const publisher = new MixpanelPublisher(http as any, pool as any, config);

    await publisher.updateProfiles([
      {
        distinctId: 'u1',
        set: { lifetimeRealEvents: 2 },
        setOnce: { firstRealEventAt: '2026-01-01T00:00:00' },
      },
    ]);

    expect(http.post.mock.calls[0][1]).toEqual([
      {
        $token: 'test-token',
        $distinct_id: 'u1',
        $ip: '0',
        $set: { lifetimeRealEvents: 2 },
      },
      {
        $token: 'test-token',
        $distinct_id: 'u1',
        $ip: '0',
        $set_once: { firstRealEventAt: '2026-01-01T00:00:00' },
      },
    ]);
  });
});
