import { of, throwError } from 'rxjs';
import { FeedJobsService } from './feed.jobs';

jest.mock('pg', () => ({ Pool: jest.fn().mockImplementation(() => ({ query: jest.fn() })) }));

function httpError(status: number, headers: Record<string, string> = {}) {
  const error: any = new Error(`Request failed with status code ${status}`);
  error.response = { status, headers };
  return throwError(() => error);
}

function page(ids: string[], pageNumber: number) {
  return of({
    status: 200,
    statusText: 'OK',
    data: {
      results: ids.map((id) => ({ $distinct_id: id, $properties: { $user_id: id } })),
      page: pageNumber,
      session_id: 'session-1',
    },
  });
}

describe('FeedJobsService.fetchAllMixpanelCohortUsers', () => {
  let http: { post: jest.Mock };
  let service: FeedJobsService;

  beforeEach(() => {
    process.env.MIXPANEL_API_KEY = 'test-key';
    http = { post: jest.fn() };
    const subscriber = {
      on: jest.fn(),
      connect: jest.fn().mockResolvedValue(undefined),
      subscribe: jest.fn().mockResolvedValue(undefined),
    };
    const redis: any = { duplicate: () => subscriber };
    service = new FeedJobsService(http as any, redis, {} as any, { query: jest.fn() } as any);
    jest.spyOn((service as any).logger, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('gives up after one request when Mixpanel answers 403, instead of retrying forever', async () => {
    http.post.mockReturnValue(httpError(403));

    await expect(service.fetchAllMixpanelCohortUsers()).rejects.toThrow('status 403');
    expect(http.post).toHaveBeenCalledTimes(1);
  });

  it('does not call Mixpanel again during the failure cooldown', async () => {
    http.post.mockReturnValue(httpError(403));
    await expect(service.fetchAllMixpanelCohortUsers()).rejects.toThrow();

    await expect(service.fetchAllMixpanelCohortUsers()).rejects.toThrow('skipped');
    expect(http.post).toHaveBeenCalledTimes(1);
  });

  it('retries a 429 a limited number of times, then gives up', async () => {
    jest.useFakeTimers();
    http.post.mockReturnValue(httpError(429, { 'retry-after': '5' }));

    const result = service.fetchAllMixpanelCohortUsers();
    const assertion = expect(result).rejects.toThrow('status 429');
    await jest.advanceTimersByTimeAsync(20_000);
    await assertion;
    expect(http.post).toHaveBeenCalledTimes(3);
  });

  it('pages until an empty page, shares one request between concurrent callers, and caches the result', async () => {
    http.post
      .mockReturnValueOnce(page(['a', 'b'], 0))
      .mockReturnValueOnce(page(['c'], 1))
      .mockReturnValueOnce(page([], 2));

    const [first, second] = await Promise.all([
      service.fetchAllMixpanelCohortUsers(),
      service.fetchAllMixpanelCohortUsers(),
    ]);
    const third = await service.fetchAllMixpanelCohortUsers();

    expect(first).toEqual(['a', 'b', 'c']);
    expect(second).toEqual(['a', 'b', 'c']);
    expect(third).toEqual(['a', 'b', 'c']);
    expect(http.post).toHaveBeenCalledTimes(3);
  });
});
