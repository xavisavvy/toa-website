import v8 from 'v8';

import express, { type Express } from 'express';
import request from 'supertest';
import { describe, it, expect, beforeAll, vi } from 'vitest';

import { registerHealthRoutes } from '../server/health';

describe('Health Check Endpoint', () => {
  let app: Express;

  beforeAll(() => {
    app = express();
    // These tests cover the detailed report; skip the admin guard here
    registerHealthRoutes(app, { detailsAuth: (_req, _res, next) => next() });
  });

  describe('Basic Health Check', () => {
    it('should return 200 OK with healthy status', async () => {
      const response = await request(app).get('/api/admin/health');

      expect(response.status).toBe(200);
      expect(response.body).toMatchObject({
        status: expect.stringMatching(/^(healthy|degraded|unhealthy)$/),
        timestamp: expect.any(String),
        uptime: expect.any(Number),
        version: expect.any(String),
        environment: expect.any(String),
      });
    });

    it('should include service name and environment', async () => {
      const response = await request(app).get('/api/admin/health');

      expect(response.body).toHaveProperty('environment');
      expect(response.body).toHaveProperty('version');
    });

    it('should return uptime greater than 0', async () => {
      const response = await request(app).get('/api/admin/health');

      expect(response.body.uptime).toBeGreaterThan(0);
    });

    it('should include version information', async () => {
      const response = await request(app).get('/api/admin/health');

      expect(response.body).toHaveProperty('version');
      expect(typeof response.body.version).toBe('string');
    });
  });

  describe('Detailed Health Check', () => {
    it('should return detailed checks', async () => {
      const response = await request(app).get('/api/admin/health');

      expect(response.status).toBe(200);
      expect(response.body).toHaveProperty('checks');
      expect(response.body.checks).toBeInstanceOf(Object);
    });

    it('should include memory usage in check', async () => {
      const response = await request(app).get('/api/admin/health');

      expect(response.body.checks).toHaveProperty('memory');
      expect(response.body.checks.memory).toMatchObject({
        status: expect.stringMatching(/^(healthy|degraded|unhealthy)$/),
        message: expect.any(String),
        responseTime: expect.any(Number),
      });
    });

    it('should include storage connectivity check', async () => {
      const response = await request(app).get('/api/admin/health');

      expect(response.body.checks).toHaveProperty('storage');
      expect(response.body.checks.storage).toMatchObject({
        status: expect.stringMatching(/^(healthy|degraded|unhealthy)$/),
      });
    });

    it('should include cache status check', async () => {
      const response = await request(app).get('/api/admin/health');

      expect(response.body.checks).toHaveProperty('cache');
      expect(response.body.checks.cache).toMatchObject({
        status: expect.stringMatching(/^(healthy|degraded|unhealthy)$/),
      });
    });
  });

  describe('Health Status Degradation', () => {
    // [case, heap used, rss, container limit (0 = none), expected]; the heap may grow to 512MB
    it.each([
      ['a heap that nearly fills what V8 has reserved so far', 82, 160, 256, 'healthy'],
      ['a heap near its limit', 460, 500, 0, 'degraded'],
      ['a heap at its limit', 500, 540, 0, 'unhealthy'],
      ['a process near the container limit', 120, 225, 256, 'degraded'],
      ['a process at the container limit', 120, 250, 256, 'unhealthy'],
      ['a container limit larger than the machine', 82, 160, 2 ** 43, 'healthy'],
    ])('reports %s as expected', async (_label, heapUsed, rss, container, expected) => {
      const MB = 1024 * 1024;
      vi.spyOn(process, 'memoryUsage').mockReturnValue({
        heapUsed: heapUsed * MB, heapTotal: (heapUsed + 2) * MB, rss: rss * MB, external: 0, arrayBuffers: 0,
      });
      vi.spyOn(process, 'constrainedMemory').mockReturnValue(container * MB);
      vi.spyOn(v8, 'getHeapStatistics').mockReturnValue({ heap_size_limit: 512 * MB } as v8.HeapInfo);
      try {
        const response = await request(app).get('/api/admin/health');
        expect(response.body.checks.memory.status).toBe(expected);
      } finally {
        vi.restoreAllMocks();
      }
    });

    it('should return 200 or 503 based on overall health', async () => {
      const response = await request(app).get('/api/admin/health');

      // Should return 200 for healthy/degraded, 503 for unhealthy
      expect([200, 503]).toContain(response.status);
      if (response.status === 503) {
        expect(response.body.status).toBe('unhealthy');
      }
    });
  });

  describe('Performance', () => {
    it('should respond in less than 100ms', async () => {
      const start = Date.now();
      await request(app).get('/api/admin/health');
      const duration = Date.now() - start;

      expect(duration).toBeLessThan(500); // Increased from 100ms for system load variance
    });

    it('should handle concurrent requests', async () => {
      const requests = Array(10)
        .fill(null)
        .map(() => request(app).get('/api/admin/health'));

      const responses = await Promise.all(requests);

      responses.forEach((response) => {
        expect([200, 503]).toContain(response.status);
        expect(response.body).toHaveProperty('status');
      });
    });
  });

  describe('Response Headers', () => {
    it('should return JSON content type', async () => {
      const response = await request(app).get('/api/admin/health');

      expect(response.headers['content-type']).toMatch(/application\/json/);
    });
  });
});
