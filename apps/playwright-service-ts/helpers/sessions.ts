import { randomUUID } from 'node:crypto';
import type { Express, Response } from 'express';
import {
  errors,
  type BrowserContext,
  type CDPSession,
  type Page,
} from 'playwright';
import {
  BrowserActionError,
  BrowserActionTimeout,
  runActions,
  type BrowserAction,
} from './actions';
import { parseInteract, translatePlan } from './interact';

interface GuardedContext {
  context: BrowserContext;
  securityState: { blockedNavigationRequestUrl: string | null };
}

interface Session {
  started: number;
  busy: boolean;
  expiry?: NodeJS.Timeout;
  browser?: GuardedContext & { page: Page; cdp: CDPSession };
}

function positiveSetting(value: string | undefined, fallback: number) {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 && n <= 2_147_483_647 ? n : fallback;
}

function output(
  last: BrowserAction,
  results: Awaited<ReturnType<typeof runActions>>,
) {
  switch (last.type) {
    case 'scrape':
      return results.scrapes.at(-1)!.html;
    case 'screenshot':
      return results.screenshots.at(-1)!;
    case 'executeJavascript': {
      const item = results.javascriptReturns.at(-1)!;
      if (item.type === 'undefined') return '';
      return typeof item.value === 'string'
        ? item.value
        : JSON.stringify(item.value);
    }
    default:
      return '';
  }
}

function failure(res: Response, status: number, error: string) {
  return res.status(status).json({ success: false, error });
}

export function mountSessions(
  app: Express,
  createContext: () => Promise<GuardedContext>,
  assertSafeTargetUrl: (url: string) => Promise<void>,
) {
  // A resume must never silently open a fresh page after a process restart.
  const instance = randomUUID();
  const idleMs = positiveSetting(process.env.INTERACT_IDLE_TTL_MS, 300_000);
  const cap = positiveSetting(process.env.MAX_INTERACT_SESSIONS, 5);
  const sessions = new Map<string, Session>();

  async function destroy(id: string, session: Session) {
    session.busy = true;
    clearTimeout(session.expiry);
    try {
      await session.browser?.context.close();
    } finally {
      sessions.delete(id);
    }
  }

  function scheduleExpiry(id: string, session: Session, delay = idleMs) {
    clearTimeout(session.expiry);
    session.expiry = setTimeout(() => {
      destroy(id, session).catch(() =>
        console.warn('Could not close expired session'),
      );
    }, delay);
    session.expiry.unref();
  }

  app.delete('/interact/:id', async (req, res) => {
    const { id } = req.params;
    const session = sessions.get(id);
    if (!session) return failure(res, 404, 'Session not found.');
    if (session.busy) return failure(res, 409, 'Session is busy.');
    await destroy(id, session);
    return res.json({
      success: true,
      status: 'destroyed',
      sessionDurationMs: Date.now() - session.started,
      creditsBilled: 0,
    });
  });

  app.post('/interact/:id', async (req, res) => {
    const { id } = req.params;
    const {
      instance: previous,
      url,
      code,
      actions,
      planning,
      timeoutMs,
    } = req.body ?? {};
    const existing = sessions.get(id);
    if (previous && previous !== instance)
      return failure(res, 404, 'Session not found.');
    if (!existing && previous)
      return failure(res, 410, 'Session has been destroyed.');
    if (!existing && typeof url !== 'string')
      return failure(res, 404, 'Session not found.');
    if (existing?.busy) return failure(res, 409, 'Session is busy.');
    if (!Number.isInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 300_000) {
      return failure(res, 400, 'Invalid execution timeout.');
    }

    // The API refreshes its Redis record when the idle period starts,
    // including when a failed plan leaves the original page intact.
    function sessionHeaders() {
      res.set('X-Interact-Instance', instance);
      res.set('X-Interact-Idle-Ms', String(idleMs));
    }
    function rejectPlan(message: string) {
      if (existing) {
        sessionHeaders();
        scheduleExpiry(id, existing);
      }
      return failure(res, 502, message);
    }
    if (planning === 'cancel') {
      return rejectPlan(
        'The AI provider did not return a valid Interact action plan.',
      );
    }

    let plan: BrowserAction[];
    try {
      plan =
        typeof code === 'string' ? parseInteract(code) : translatePlan(actions);
    } catch (error) {
      const message =
        error instanceof Error ? error.message : 'Invalid action plan.';
      return code === undefined
        ? rejectPlan(message)
        : failure(res, 400, message);
    }
    if (!existing && sessions.size >= cap) {
      return failure(res, 429, 'Playwright session capacity reached.');
    }

    // Reserve synchronously, including contexts that are still being opened.
    const session: Session = existing ?? { started: Date.now(), busy: true };
    sessions.set(id, session);
    session.busy = true;
    clearTimeout(session.expiry);
    const deadline = Date.now() + timeoutMs;
    const remaining = () => {
      const ms = deadline - Date.now();
      if (ms <= 0) throw new errors.TimeoutError();
      return ms;
    };

    try {
      // Preflight all explicit destinations before mutating the page. The
      // context's request interception and pinned proxy also cover redirects.
      for (const action of plan) {
        if (action.type === 'goto') {
          try {
            await assertSafeTargetUrl(action.url);
          } catch {
            return failure(res, 400, 'Blocked page.goto destination.');
          }
        }
      }
      if (!session.browser) {
        try {
          await assertSafeTargetUrl(url);
        } catch {
          return failure(res, 400, 'Blocked initial page destination.');
        }
        const guarded = await createContext();
        try {
          const page = await guarded.context.newPage();
          const cdp = await guarded.context.newCDPSession(page);
          session.browser = { ...guarded, page, cdp };
        } catch (error) {
          await guarded.context.close();
          throw error;
        }
      }
      const { page, cdp, securityState } = session.browser;
      sessionHeaders();
      const navigate = async (target: string) => {
        await page.goto(target, { timeout: remaining(), waitUntil: 'load' });
      };
      if (!existing) await navigate(url);
      const results = await runActions(page, cdp, plan, deadline, navigate);
      if (securityState.blockedNavigationRequestUrl) {
        throw new BrowserActionError('Blocked navigation.');
      }
      const result = output(plan[plan.length - 1], results);
      return res.json({
        success: true,
        output: typeof code === 'string' ? undefined : result,
        result,
        stdout: '',
        stderr: '',
        exitCode: 0,
        killed: false,
        truncated: false,
      });
    } catch (error) {
      // Closing the context also cancels any browser work left by a deadline.
      const blocked =
        session.browser?.securityState.blockedNavigationRequestUrl;
      await destroy(id, session);
      if (blocked) return failure(res, 400, 'Blocked navigation.');
      if (
        error instanceof BrowserActionTimeout ||
        error instanceof errors.TimeoutError
      ) {
        return failure(res, 408, 'Interaction timed out.');
      }
      if (error instanceof BrowserActionError)
        return failure(res, 400, error.message);
      return failure(res, 502, 'Could not run the browser interaction.');
    } finally {
      if (sessions.get(id) === session) {
        if (!session.browser) {
          sessions.delete(id);
        } else {
          session.busy = false;
          // Inspection is only the first half of a prompt. The plan, cancel
          // or DELETE ends the wait. Bound it if the API disappears instead.
          const inspecting = planning === 'inspect' && res.statusCode === 200;
          scheduleExpiry(
            id,
            session,
            inspecting ? Math.max(0, deadline - Date.now()) + 2000 : idleMs,
          );
        }
      }
    }
  });

  return () => ({
    activeSessions: sessions.size,
    maxSessions: cap,
    idleTtlMs: idleMs,
  });
}
