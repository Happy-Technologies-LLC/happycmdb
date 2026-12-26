// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

/**
 * Jobs API Controller
 *
 * This module provides REST API endpoints for job management:
 * - Trigger discovery/ETL jobs
 * - Get job status and progress
 * - List jobs by queue
 * - Cancel/retry jobs
 * - Get job statistics
 */

import { Request, Response } from 'express';
import { Job } from 'bullmq';
import { getQueueManager, logger, ScrubbedJobRetryError } from '@cmdb/common';
import type { DiscoveryProvider, ETLJobType } from '@cmdb/common';
import { getDiscoveryJobScheduler } from '@cmdb/discovery-engine';
import { getNeo4jClient } from '@cmdb/database';
import { getETLScheduler } from '@cmdb/etl-processor';

import { optionalRequestOrganizationId } from '../../middleware/auth.middleware';

import { JOB_LOCKED, JOB_NOT_FOUND, isJobLockedError, publicJob, reportedCiCount } from './job-scope';

interface ScheduleUpdate {
  cronExpression?: string;
  enabled?: boolean;
}

const SCHEDULE_UPDATE_FIELDS: Record<string, true> = {
  cronExpression: true,
  enabled: true,
};

const MAX_JOB_PAGE_SIZE = 100;
const MAX_JOB_START = 10_000;
const INVALID_JOB_PAGINATION = { success: false, error: 'Invalid job pagination' };
const DEEP_JOB_PAGES_UNAVAILABLE = { success: false, error: 'Deep job pages unavailable' };

const MAX_CLEAN_GRACE_MS = 31_536_000_000;
const MAX_CLEAN_LIMIT = 10_000;
const INVALID_CLEAN_REQUEST = { success: false, error: 'Invalid clean request' };

interface CleanRequest {
  grace: number;
  limit: number;
  type: 'completed' | 'failed';
}

function boundedInteger(value: unknown, fallback: number, min: number, max: number): number | null {
  if (value === undefined) {
    return fallback;
  }
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    return null;
  }
  return value >= min && value <= max ? value : null;
}

/**
 * Strict body parse for the clean endpoint: BullMQ `clean` also accepts wait, active, paused and
 * delayed, so only the two history states are allowed, and grace and limit are bounded integers.
 * Returns null for anything else; the caller answers with a fixed body that never echoes input.
 */
function cleanRequest(body: unknown): CleanRequest | null {
  const input = body === undefined ? {} : body;
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    return null;
  }
  const { grace, limit, type } = input as Record<string, unknown>;
  if (type !== undefined && type !== 'completed' && type !== 'failed') {
    return null;
  }
  const validType: CleanRequest['type'] = type === 'failed' ? 'failed' : 'completed';
  const validGrace = boundedInteger(grace, 3_600_000, 0, MAX_CLEAN_GRACE_MS);
  const validLimit = boundedInteger(limit, 1000, 1, MAX_CLEAN_LIMIT);
  if (validGrace === null || validLimit === null) {
    return null;
  }
  return { grace: validGrace, limit: validLimit, type: validType };
}

function nonNegativePageInteger(value: unknown, fallback: number): number | null {
  if (value === undefined) return fallback;
  if (typeof value !== 'string' || !/^\d+$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

/**
 * `readEnd` is the inclusive last queue position to read: one past the page, so the read learns
 * whether a next page exists without ever touching more than limit + 1 positions.
 */
function jobPage(query: Request['query']): { start: number; readEnd: number; limit: number } | 'deep' | null {
  const start = nonNegativePageInteger(query.start, 0);
  const requestedEnd = nonNegativePageInteger(query.end, 99);
  const requestedLimit = nonNegativePageInteger(query.limit, MAX_JOB_PAGE_SIZE);
  if (start === null || requestedEnd === null || requestedLimit === null) return null;
  if (start > MAX_JOB_START) return 'deep';
  if (requestedEnd < start) return null;
  const limit = Math.min(requestedEnd - start + 1, requestedLimit, MAX_JOB_PAGE_SIZE);
  return { start, readEnd: start + limit, limit };
}

/** Drops the one-past-the-page probe job; `hasMore` is true exactly when it was present. */
function takePage<T>(read: T[], limit: number): { items: T[]; hasMore: boolean } {
  return { items: read.slice(0, limit), hasMore: read.length > limit };
}

/**
 * True when a completed BullMQ job carries both timestamps needed to
 * compute its duration. Narrows the optional fields so callers never
 * fabricate a 0ms duration from a missing timestamp.
 */
function hasCompletionTimestamps(
  job: Job
): job is Job & { processedOn: number; finishedOn: number } {
  return typeof job.processedOn === 'number' && typeof job.finishedOn === 'number';
}

/**
 * Jobs Controller
 */
export class JobsController {
  private queueManager = getQueueManager();
  private discoveryJobScheduler = getDiscoveryJobScheduler();
  private neo4jClient = getNeo4jClient();
  private etlScheduler = getETLScheduler();

  /**
   * POST /api/v1/jobs/discovery/:provider
   * Trigger immediate discovery job
   */
  async triggerDiscovery(_req: Request, res: Response): Promise<void> {
    res.status(409).json({
      success: false, error: 'Conflict',
      message: 'Create runs through organization-owned definitions',
    });
  }

  /**
   * POST /api/v1/jobs/etl/:type
   * Trigger immediate ETL job
   * NOTE: Not yet implemented - ETL jobs should be triggered via BullMQ queue directly
   */
  async triggerETL(req: Request, res: Response): Promise<void> {
    try {
      const type = req.params['type'] as ETLJobType;

      // TODO: Implement ETL job triggering through BullMQ queue
      res.status(501).json({
        success: false,
        error: 'ETL job triggering not yet implemented',
        message: 'Please use BullMQ queue directly to trigger ETL jobs',
        type,
      });
    } catch (err: any) {
      logger.error('Error triggering ETL job');
      res.status(500).json({
        success: false,
        error: 'Failed to trigger ETL job',
      });
    }
  }

  /**
   * GET /api/v1/jobs/:queueName/:jobId
   * Get job status and progress
   */
  async getJobStatus(req: Request, res: Response): Promise<void> {
    try {
      const { queueName, jobId } = req.params;

      if (!queueName || !jobId) {
        res.status(400).json({
          success: false,
          error: 'Queue name and job ID are required',
        });
        return;
      }

      const job = await this.queueManager.getJob(queueName, jobId);
      if (!job) {
        res.status(404).json(JOB_NOT_FOUND);
        return;
      }
      res.json({ success: true, data: await publicJob(job, queueName) });
    } catch {
      logger.error('Error getting job status');
      res.status(500).json({ success: false, error: 'Failed to get job status' });
    }
  }

  /**
   * GET /api/v1/jobs/:queueName
   * List jobs in a queue
   */
  async listJobs(req: Request, res: Response): Promise<void> {
    try {
      const { queueName } = req.params;

      if (!queueName) {
        res.status(400).json({
          success: false,
          error: 'Queue name is required',
        });
        return;
      }

      const page = jobPage(req.query);
      if (!page) { res.status(400).json(INVALID_JOB_PAGINATION); return; }
      if (page === 'deep') { res.status(400).json(DEEP_JOB_PAGES_UNAVAILABLE); return; }
      const { state = 'waiting' } = req.query;
      const queue = page.limit > 0 ? this.queueManager.getQueue(queueName) : null;

      let read: Job[] = [];
      if (queue) {
        switch (state) {
          case 'waiting':
            read = await queue.getWaiting(page.start, page.readEnd);
            break;
          case 'active':
            read = await queue.getActive(page.start, page.readEnd);
            break;
          case 'completed':
            read = await queue.getCompleted(page.start, page.readEnd);
            break;
          case 'failed':
            read = await queue.getFailed(page.start, page.readEnd);
            break;
          case 'delayed':
            read = await queue.getDelayed(page.start, page.readEnd);
            break;
          default:
            read = await queue.getWaiting(page.start, page.readEnd);
        }
      }

      const { items: jobs, hasMore } = takePage(read, page.limit);
      const jobsData = await Promise.all(jobs.map((job) => publicJob(job, queueName)));

      res.json({
        success: true,
        data: { queueName, state, jobs: jobsData, count: jobsData.length },
        pagination: { limit: page.limit, offset: page.start, hasMore },
      });
    } catch {
      logger.error('Error listing jobs');
      res.status(500).json({ success: false, error: 'Failed to list jobs' });
    }
  }

  /**
   * DELETE /api/v1/jobs/:queueName/:jobId
   * Cancel/remove a job
   */
  async cancelJob(req: Request, res: Response): Promise<void> {
    try {
      const { queueName, jobId } = req.params;

      if (!queueName || !jobId) {
        res.status(400).json({
          success: false,
          error: 'Queue name and job ID are required',
        });
        return;
      }

      const job = await this.queueManager.getJob(queueName, jobId);
      if (!job) {
        res.status(404).json(JOB_NOT_FOUND);
        return;
      }
      await this.queueManager.removeJob(queueName, jobId);

      logger.info(`Job ${jobId} cancelled in queue ${queueName}`);

      res.json({
        success: true,
        data: {
          jobId,
          queueName,
          message: 'Job cancelled successfully',
        },
      });
    } catch (error) {
      if (isJobLockedError(error)) {
        res.status(409).json(JOB_LOCKED);
        return;
      }
      logger.error('Error cancelling job');
      res.status(500).json({ success: false, error: 'Failed to cancel job' });
    }
  }

  /**
   * POST /api/v1/jobs/:queueName/:jobId/retry
   * Retry a failed job
   */
  async retryJob(req: Request, res: Response): Promise<void> {
    try {
      const { queueName, jobId } = req.params;

      if (!queueName || !jobId) {
        res.status(400).json({
          success: false,
          error: 'Queue name and job ID are required',
        });
        return;
      }

      const job = await this.queueManager.getJob(queueName, jobId);
      if (!job) {
        res.status(404).json(JOB_NOT_FOUND);
        return;
      }
      await this.queueManager.retryJob(queueName, jobId);

      logger.info(`Job ${jobId} retried in queue ${queueName}`);

      res.json({
        success: true,
        data: {
          jobId,
          queueName,
          message: 'Job retried successfully',
        },
      });
    } catch (error) {
      if (error instanceof ScrubbedJobRetryError) {
        res.status(409).json({
          success: false, error: 'Conflict', message: 'Job input unavailable; resubmit the original workload',
        });
        return;
      }
      logger.error('Error retrying job');
      res.status(500).json({ success: false, error: 'Failed to retry job' });
    }
  }

  /**
   * GET /api/v1/jobs/stats
   * Get statistics for all queues
   */
  async getJobStats(_req: Request, res: Response): Promise<void> {
    try {
      const queueNames = [
        'discovery-nmap',
        'discovery-ssh',
        'discovery-active-directory',
        'discovery-snmp',
        'etl-sync',
        'etl-full-refresh',
        'etl-change-detection',
        'etl-reconciliation',
      ];

      const stats = await Promise.all(
        queueNames.map(async (queueName) => {
          try {
            return await this.queueManager.getQueueStats(queueName);
          } catch (err) {
            logger.error(`Error getting stats for ${queueName}`);
            return {
              queueName,
              error: 'Failed to get stats',
            };
          }
        })
      );

      res.json({
        success: true,
        data: {
          queues: stats,
          totalQueues: queueNames.length,
        },
      });
    } catch (err: any) {
      logger.error('Error getting job stats');
      res.status(500).json({
        success: false,
        error: 'Failed to get job stats',
      });
    }
  }

  /**
   * GET /api/v1/jobs/discovery
   * List all discovery jobs across all providers
   *
   * Scalable implementation: Fetches job IDs from Redis sorted sets and loads full jobs using Job.fromId()
   * This avoids BullMQ queue initialization issues and scales better for high-volume discovery
   */
  async listDiscoveryJobs(req: Request, res: Response): Promise<void> {
    try {
      const { page, limit, provider, status } = req.query;
      const pageNum = nonNegativePageInteger(page, 1);
      const limitNum = nonNegativePageInteger(limit, 10);
      const start = pageNum === null || limitNum === null ? NaN : (pageNum - 1) * limitNum;
      if (pageNum === null || pageNum < 1 || limitNum === null || limitNum < 1 ||
          !Number.isSafeInteger(start)) {
        res.status(400).json(INVALID_JOB_PAGINATION);
        return;
      }
      if (start > MAX_JOB_START) {
        res.status(400).json(DEEP_JOB_PAGES_UNAVAILABLE);
        return;
      }
      if (provider && !['nmap', 'ssh', 'active-directory', 'snmp', 'aws', 'azure', 'gcp', 'ai'].includes(String(provider))) {
        res.status(400).json({ success: false, error: 'Invalid discovery provider' });
        return;
      }
      const end = start + limitNum - 1;
      const organizationId = optionalRequestOrganizationId(req);

      const discoveryQueues = provider
        ? [`discovery-${provider}`]
        : [
            'discovery-nmap',
            'discovery-ssh',
            'discovery-active-directory',
            'discovery-snmp',
          ];

      // Get jobs from all discovery queues using scalable Redis approach
      const allJobs = await Promise.all(
        discoveryQueues.map(async (queueName) => {
          try {
            const queue = this.queueManager.getQueue(queueName);
            const redis = await queue.client;
            const providerName = queueName.replace(/^discovery-/, '');

            // Fetch job IDs directly from Redis sorted sets (much more scalable)
            const jobIdSets: string[][] = [];

            logger.info(`Fetching jobs for ${queueName}`, { status, queueName });

            if (status === 'completed' || !status) {
              try {
                const completedIds = await redis.zrange(`bull:${queueName}:completed`, 0, 99);
                logger.info(`Completed jobs sampled for ${queueName}`, { count: completedIds.length });
                if (completedIds.length > 0) jobIdSets.push(completedIds);
              } catch (err: any) {
                logger.warn(`Failed to fetch completed jobs for ${queueName}`);
              }
            }

            if (status === 'failed' || !status) {
              try {
                const failedIds = await redis.zrange(`bull:${queueName}:failed`, 0, 99);
                if (failedIds.length > 0) jobIdSets.push(failedIds);
              } catch (err: any) {
                logger.warn(`Failed to fetch failed jobs for ${queueName}`);
              }
            }

            // `active` and `wait` are Redis lists (only completed/failed/delayed are sorted
            // sets), so they are read through the BullMQ Queue API, not zrange.
            if (status === 'active' || !status) {
              try {
                const activeJobs = await queue.getActive(0, 99);
                const activeIds = activeJobs.map((job) => job.id).filter((id): id is string => !!id);
                if (activeIds.length > 0) jobIdSets.push(activeIds);
              } catch (err: any) {
                logger.warn(`Failed to fetch active jobs for ${queueName}`);
              }
            }

            if (status === 'pending' || !status) {
              try {
                const waitingJobs = await queue.getWaiting(0, 99);
                const waitingIds = waitingJobs.map((job) => job.id).filter((id): id is string => !!id);
                if (waitingIds.length > 0) jobIdSets.push(waitingIds);
              } catch (err: any) {
                logger.warn(`Failed to fetch waiting jobs for ${queueName}`);
              }

              try {
                const delayedIds = await redis.zrange(`bull:${queueName}:delayed`, 0, 99);
                if (delayedIds.length > 0) jobIdSets.push(delayedIds);
              } catch (err: any) {
                logger.warn(`Failed to fetch delayed jobs for ${queueName}`);
              }
            }

            // Flatten job IDs
            const allJobIds = jobIdSets.flat();
            logger.info(`Loaded discovery job IDs for ${queueName}`, { count: allJobIds.length });

            // Only the platform-admin route reaches this list. Legacy payloads
            // are never serialized even when they contain stored credentials.
            const jobs = await Promise.all(
              allJobIds.map(async (jobId) => {
                try {
                  const job = await Job.fromId(queue, jobId);
                  if (!job) return null;
                  const state = await job.getState();
                  return {
                    id: job.id,
                    provider: providerName,
                    queueName,
                    status: state,
                    createdAt: job.timestamp,
                    processedOn: job.processedOn,
                    finishedOn: job.finishedOn,
                    attemptsMade: job.attemptsMade,
                    discoveredCIs: reportedCiCount(job, state, organizationId),
                  };
                } catch (err) {
                  logger.debug('Could not load discovery job');
                  return null;
                }
              })
            );

            // Filter out nulls (jobs that couldn't be loaded)
            return jobs.filter((job) => job !== null);
          } catch (err) {
            logger.error(`Error getting jobs for ${queueName}`);
            return [];
          }
        })
      );

      // Flatten and sort by timestamp
      const flatJobs = allJobs.flat().sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));

      // Paginate
      const paginatedJobs = flatJobs.slice(start, end + 1);
      const total = flatJobs.length;

      res.json({
        success: true,
        data: paginatedJobs,
        pagination: {
          page: pageNum,
          limit: limitNum,
          total,
          totalPages: Math.ceil(total / limitNum),
        },
      });
    } catch {
      logger.error('Error listing discovery jobs');
      res.status(500).json({ success: false, error: 'Failed to list discovery jobs' });
    }
  }

  /**
   * GET /api/v1/jobs/discovery/stats
   * Get discovery-specific statistics across all discovery providers
   */
  async getDiscoveryStats(req: Request, res: Response): Promise<void> {
    try {
      const { provider: providerFilter } = req.query;

      const discoveryQueues = providerFilter
        ? [`discovery-${providerFilter}`]
        : [
            'discovery-nmap',
            'discovery-ssh',
            'discovery-active-directory',
            'discovery-snmp',
          ];

      // Get queue stats and CI counts from Neo4j
      const stats = await Promise.all(
        discoveryQueues.map(async (queueName) => {
          try {
            const queueStats = await this.queueManager.getQueueStats(queueName);
            const provider = queueName.replace(/^discovery-/, '') as DiscoveryProvider;

            // Query Neo4j for CI count by provider
            // Check both top-level discovery_provider and metadata for backward compatibility
            let ciCount = 0;
            try {
              const neo4jClient = this.neo4jClient;
              const session = neo4jClient.getSession();
              const result = await session.run(
                `MATCH (ci:CI)
                 WHERE ci.status IN ['active', 'inactive', 'maintenance']
                   AND (ci.discovery_provider = $provider
                        OR ci.metadata CONTAINS '"discovery_provider":"' + $provider + '"')
                 RETURN count(ci) as total`,
                { provider }
              );
              ciCount = result.records[0]?.get('total').toNumber() || 0;
              await session.close();
            } catch (neoErr) {
              logger.error(`Error querying Neo4j for ${provider} CIs`);
            }

            // Real average duration computed from a recent sample of completed
            // jobs on this queue (finishedOn - processedOn). null when no
            // completed job in the sample carries both timestamps.
            const averageDurationMs = await this.getAverageJobDuration(queueName);

            // Real schedule-enabled state from the shared discovery job
            // scheduler contract (same source of truth as
            // GET /jobs/schedules/discovery). undefined (not fabricated
            // true/false) when this provider has no registered schedule.
            const schedule = this.discoveryJobScheduler.getSchedule(provider);

            return {
              provider,
              ...queueStats,
              totalDiscoveredCIs: ciCount,
              averageDurationMs,
              enabled: schedule?._enabled,
            };
          } catch (err) {
            logger.error(`Error getting stats for ${queueName}`);
            const provider = queueName.replace(/^discovery-/, '');
            return {
              provider,
              queueName,
              waiting: 0,
              active: 0,
              completed: 0,
              failed: 0,
              delayed: 0,
              totalDiscoveredCIs: 0,
              averageDurationMs: null,
              enabled: undefined,
              error: 'Queue not configured',
            };
          }
        })
      );

      res.json({
        success: true,
        data: stats,
      });
    } catch (err: any) {
      logger.error('Error getting discovery stats');
      res.status(500).json({
        success: false,
        error: 'Failed to get discovery stats',
      });
    }
  }

  /**
   * Compute the average duration (ms) of a recent sample of completed jobs
   * on the given queue, from BullMQ's own processedOn/finishedOn
   * timestamps. Returns null when no sampled job has both timestamps
   * (e.g. queue not configured, or nothing has completed yet) rather than
   * fabricating a 0ms duration.
   */
  private async getAverageJobDuration(queueName: string): Promise<number | null> {
    try {
      const queue = this.queueManager.getQueue(queueName);
      const completedJobs = await queue.getCompleted(0, 99);
      const durations = completedJobs
        .filter(hasCompletionTimestamps)
        .map((job) => job.finishedOn - job.processedOn);

      if (durations.length === 0) {
        return null;
      }

      return durations.reduce((sum, duration) => sum + duration, 0) / durations.length;
    } catch (err) {
      logger.error(`Error computing average job duration for ${queueName}`);
      return null;
    }
  }

  /**
   * GET /api/v1/jobs/:queueName/failed
   * Get failed jobs for a queue
   */
  async getFailedJobs(req: Request, res: Response): Promise<void> {
    try {
      const { queueName } = req.params;

      if (!queueName) {
        res.status(400).json({
          success: false,
          error: 'Queue name is required',
        });
        return;
      }

      const page = jobPage(req.query);
      if (!page) { res.status(400).json(INVALID_JOB_PAGINATION); return; }
      if (page === 'deep') { res.status(400).json(DEEP_JOB_PAGES_UNAVAILABLE); return; }
      const read = page.limit > 0
        ? await this.queueManager.getFailedJobs(queueName, page.start, page.readEnd)
        : [];
      const { items: failedJobs, hasMore } = takePage(read, page.limit);

      const jobsData = await Promise.all(
        failedJobs.map((job) => publicJob(job, queueName))
      );

      res.json({
        success: true,
        data: {
          queueName,
          failedJobs: jobsData,
          count: jobsData.length,
        },
        pagination: { limit: page.limit, offset: page.start, hasMore },
      });
    } catch {
      logger.error('Error getting failed jobs');
      res.status(500).json({ success: false, error: 'Failed to get failed jobs' });
    }
  }

  /**
   * POST /api/v1/jobs/:queueName/clean
   * Clean old completed/failed jobs
   */
  async cleanQueue(req: Request, res: Response): Promise<void> {
    try {
      const { queueName } = req.params;

      if (!queueName) {
        res.status(400).json({
          success: false,
          error: 'Queue name is required',
        });
        return;
      }

      const clean = cleanRequest(req.body);
      if (clean === null) {
        res.status(400).json(INVALID_CLEAN_REQUEST);
        return;
      }

      await this.queueManager.cleanQueue(queueName, clean.grace, clean.limit, clean.type);

      logger.info(`Cleaned ${clean.type} jobs from queue ${queueName}`, {
        grace: clean.grace,
        limit: clean.limit,
      });

      res.json({
        success: true,
        data: {
          queueName,
          message: `Cleaned ${clean.type} jobs older than ${clean.grace}ms`,
        },
      });
    } catch (err: any) {
      logger.error('Error cleaning queue');
      res.status(500).json({
        success: false,
        error: 'Failed to clean queue',
      });
    }
  }

  /**
   * GET /api/v1/jobs/schedules/discovery
   * Get all discovery schedules
   */
  async getDiscoverySchedules(_req: Request, res: Response): Promise<void> {
    try {
      const schedules = (await this.discoveryJobScheduler.getSchedulesView()).map((schedule) => ({
        provider: schedule._provider,
        queueName: schedule._queueName,
        cronExpression: schedule._cronPattern,
        enabled: schedule._enabled,
      }));

      res.status(200).json({
        success: true,
        data: schedules,
      });
    } catch (err: any) {
      logger.error('Error getting discovery schedules');
      res.status(500).json({
        success: false,
        error: 'Failed to get discovery schedules',
      });
    }
  }

  /**
   * GET /api/v1/jobs/schedules/etl
   * Get all ETL schedules
   */
  async getETLSchedules(_req: Request, res: Response): Promise<void> {
    try {
      const schedules = (await this.etlScheduler.getSchedulesView()).map((schedule) => ({
        type: schedule._type,
        queueName: schedule._queueName,
        cronExpression: schedule._cronPattern,
        enabled: schedule._enabled,
      }));

      res.status(200).json({
        success: true,
        data: schedules,
      });
    } catch (err: any) {
      logger.error('Error getting ETL schedules');
      res.status(500).json({
        success: false,
        error: 'Failed to get ETL schedules',
      });
    }
  }

  /**
   * PUT /api/v1/jobs/schedules/discovery/:provider
   * Update discovery schedule
   */
  async updateDiscoverySchedule(req: Request, res: Response): Promise<void> {
    try {
      const provider = req.params['provider'] as DiscoveryProvider;
      const update = this.parseScheduleUpdate(req.body);
      if (!update) {
        res.status(400).json({
          success: false,
          error: 'Bad Request',
          message: 'cronExpression must be a five-part cron expression and enabled must be a boolean; no other fields are supported',
        });
        return;
      }

      const { cronExpression, enabled } = update;
      if (enabled !== false || cronExpression !== undefined) {
        res.status(409).json({
          success: false, error: 'Conflict',
          message: 'Provider-level discovery schedules are retired; schedule an organization-owned definition',
        });
        return;
      }
      await this.discoveryJobScheduler.disableSchedule(provider);
      const schedule = await this.discoveryJobScheduler.getScheduleView(provider);
      res.status(200).json({
        success: true,
        data: {
          provider,
          queueName: schedule?._queueName,
          cronExpression: schedule?._cronPattern,
          enabled: false,
        },
        message: `Discovery schedule for ${provider} disabled successfully`,
      });
    } catch (err) {
      logger.error('Error updating discovery schedule');
      res.status(500).json({
        success: false,
        error: 'Failed to update discovery schedule',
      });
    }
  }

  /**
   * PUT /api/v1/jobs/schedules/etl/:type
   * Update ETL schedule
   */
  async updateETLSchedule(req: Request, res: Response): Promise<void> {
    try {
      const type = req.params['type'] as ETLJobType;
      const update = this.parseScheduleUpdate(req.body);
      if (!update) {
        res.status(400).json({
          success: false,
          error: 'Bad Request',
          message: 'cronExpression must be a five-part cron expression and enabled must be a boolean; no other fields are supported',
        });
        return;
      }

      const { cronExpression, enabled } = update;

      const schedule = await this.etlScheduler.getScheduleView(type);
      if (!schedule) {
        res.status(404).json({
          success: false,
          error: 'Not Found',
          message: `No schedule found for ETL type: ${type}`,
        });
        return;
      }

      if (cronExpression !== undefined) {
        await this.etlScheduler.updateSchedule(type, cronExpression);
      }

      if (enabled !== undefined && enabled !== schedule._enabled) {
        if (enabled) {
          await this.etlScheduler.enableSchedule(type);
        } else {
          await this.etlScheduler.disableSchedule(type);
        }
      }

      const updated = (await this.etlScheduler.getScheduleView(type))!;

      logger.info(`Schedule updated for ${type}`, { cronExpression, enabled });

      res.status(200).json({
        success: true,
        data: {
          type,
          queueName: updated._queueName,
          cronExpression: updated._cronPattern,
          enabled: updated._enabled,
        },
        message: `ETL schedule for ${type} updated successfully`,
      });
    } catch (err) {
      logger.error('Error updating ETL schedule');
      res.status(500).json({
        success: false,
        error: 'Failed to update ETL schedule',
      });
    }
  }
  private parseScheduleUpdate(body: unknown): ScheduleUpdate | undefined {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return undefined;
    }

    const update = body as Record<string, unknown>;
    if (
      Object.keys(update).some((field) => !Object.hasOwn(SCHEDULE_UPDATE_FIELDS, field)) ||
      (update.cronExpression === undefined && update.enabled === undefined) ||
      (update.cronExpression !== undefined &&
        (typeof update.cronExpression !== 'string' ||
          update.cronExpression.trim().split(/\s+/).length !== 5)) ||
      (update.enabled !== undefined && typeof update.enabled !== 'boolean')
    ) {
      return undefined;
    }

    return {
      ...(typeof update.cronExpression === 'string' && { cronExpression: update.cronExpression }),
      ...(typeof update.enabled === 'boolean' && { enabled: update.enabled }),
    };
  }

}

// Export singleton instance
export const jobsController = new JobsController();
