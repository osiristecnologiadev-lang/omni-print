import { UnauthorizedException, type ExecutionContext } from '@nestjs/common';
import { AgentAuthGuard, CHECKIN_WRITE_THROTTLE_MS } from './agent-auth.guard';
import { hashToken } from './token.util';

// Regression coverage for a real false alarm: lastCheckinAt was only set by
// the 6-hourly version check, so DAC's agent - reading 43 printers all day -
// showed "Inativo" because its DNS failed at exactly those moments.

function contextWithAuthHeader(header?: string): { ctx: ExecutionContext; req: any } {
  const req: any = { headers: header ? { authorization: header } : {} };
  const ctx = { switchToHttp: () => ({ getRequest: () => req }) } as unknown as ExecutionContext;
  return { ctx, req };
}

describe('AgentAuthGuard', () => {
  let prisma: { agentToken: { findUnique: jest.Mock; update: jest.Mock } };
  let guard: AgentAuthGuard;

  const token = (over: Record<string, unknown> = {}) => ({
    id: 'tok1',
    tenantId: 't1',
    customerId: 'c1',
    revokedAt: null,
    lastCheckinAt: null,
    ...over,
  });

  beforeEach(() => {
    prisma = { agentToken: { findUnique: jest.fn(), update: jest.fn().mockResolvedValue({}) } };
    guard = new AgentAuthGuard(prisma as any);
  });

  it('rejects a revoked token without touching lastCheckinAt', async () => {
    prisma.agentToken.findUnique.mockResolvedValue(token({ revokedAt: new Date() }));
    const { ctx } = contextWithAuthHeader('Bearer abc');
    await expect(guard.canActivate(ctx)).rejects.toBeInstanceOf(UnauthorizedException);
    expect(prisma.agentToken.update).not.toHaveBeenCalled();
  });

  it('records a check-in on any authenticated request', async () => {
    prisma.agentToken.findUnique.mockResolvedValue(token());
    const { ctx, req } = contextWithAuthHeader('Bearer abc');
    await expect(guard.canActivate(ctx)).resolves.toBe(true);
    expect(prisma.agentToken.findUnique).toHaveBeenCalledWith({ where: { tokenHash: hashToken('abc') } });
    expect(prisma.agentToken.update).toHaveBeenCalledWith({
      where: { id: 'tok1' },
      data: { lastCheckinAt: expect.any(Date) },
    });
    expect(req.agentTokenId).toBe('tok1');
  });

  it('does not rewrite the row within the throttle window', async () => {
    prisma.agentToken.findUnique.mockResolvedValue(token({ lastCheckinAt: new Date(Date.now() - 60_000) }));
    await guard.canActivate(contextWithAuthHeader('Bearer abc').ctx);
    expect(prisma.agentToken.update).not.toHaveBeenCalled();
  });

  it('rewrites once the throttle window has passed', async () => {
    prisma.agentToken.findUnique.mockResolvedValue(
      token({ lastCheckinAt: new Date(Date.now() - CHECKIN_WRITE_THROTTLE_MS - 1000) }),
    );
    await guard.canActivate(contextWithAuthHeader('Bearer abc').ctx);
    expect(prisma.agentToken.update).toHaveBeenCalledTimes(1);
  });

  it('still authenticates when the check-in write fails', async () => {
    prisma.agentToken.findUnique.mockResolvedValue(token());
    prisma.agentToken.update.mockRejectedValue(new Error('db down'));
    await expect(guard.canActivate(contextWithAuthHeader('Bearer abc').ctx)).resolves.toBe(true);
  });
});
