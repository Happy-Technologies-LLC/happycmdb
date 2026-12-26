// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

import { useState, useEffect, useCallback, useRef } from 'react';
import { aiPatternService, AIDiscoverySession, SessionFilters, CostAnalytics, PatternAnalysisResult } from '../services/ai-pattern.service';
import { useToast } from '../contexts/ToastContext';

export interface UseDiscoverySessionsReturn {
  sessions: AIDiscoverySession[];
  loading: boolean;
  error: string | null;
  loadSessions: (filters?: SessionFilters) => Promise<void>;
  getSession: (sessionId: string) => Promise<AIDiscoverySession | null>;
  analyzeSession: (sessionId: string) => Promise<PatternAnalysisResult | null>;
  compileAndSubmitPatterns: () => Promise<{ compiled: number; submitted: number; errors: string[] } | null>;
  costAnalytics: CostAnalytics | null;
  /** The date bounds `costAnalytics` was read with. */
  costBounds: { dateFrom?: string; dateTo?: string } | null;
  /** True until the first cost read has an answer. */
  costLoading: boolean;
  /** True while the latest cost read is unanswered; `costAnalytics` and `costError` are then from earlier reads. */
  costPending: boolean;
  /** Why the last cost read failed; cleared only by a successful one, so a retry keeps it until it has an answer. */
  costError: string | null;
  loadCostAnalytics: (dateFrom?: string, dateTo?: string) => Promise<void>;
  learningStats: {
    totalPatterns: number;
    activePatterns: number;
    pendingReview: number;
    autoApproved: number;
    manualApproved: number;
    totalSessions: number;
    avgConfidence: number;
  } | null;
  loadLearningStats: () => Promise<void>;
}

export const useDiscoverySessions = (): UseDiscoverySessionsReturn => {
  const [sessions, setSessions] = useState<AIDiscoverySession[]>([]);
  const [loading, setLoading] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const [costAnalytics, setCostAnalytics] = useState<CostAnalytics | null>(null);
  const [costBounds, setCostBounds] = useState<{ dateFrom?: string; dateTo?: string } | null>(null);
  const [costLoading, setCostLoading] = useState<boolean>(true);
  const [costPending, setCostPending] = useState<boolean>(true);
  const [costError, setCostError] = useState<string | null>(null);
  const costRequest = useRef(0);
  const [learningStats, setLearningStats] = useState<{
    totalPatterns: number;
    activePatterns: number;
    pendingReview: number;
    autoApproved: number;
    manualApproved: number;
    totalSessions: number;
    avgConfidence: number;
  } | null>(null);
  const { showToast } = useToast();
  const mountedRef = useRef(true);

  useEffect(() => {
    // StrictMode runs this cleanup and then the effect again on the same instance.
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const loadSessions = useCallback(async (filters?: SessionFilters) => {
    setLoading(true);
    setError(null);
    try {
      const data = await aiPatternService.listSessions(filters);
      if (mountedRef.current) {
        setSessions(data);
      }
    } catch (err: any) {
      const errorMsg = err.response?.data?.message || err.message || 'Failed to load sessions';
      if (mountedRef.current) {
        setError(errorMsg);
      }
      showToast(errorMsg, 'error');
    } finally {
      if (mountedRef.current) {
        setLoading(false);
      }
    }
  }, [showToast]);

  const getSession = useCallback(async (sessionId: string): Promise<AIDiscoverySession | null> => {
    try {
      const session = await aiPatternService.getSession(sessionId);
      return session;
    } catch (err: any) {
      const errorMsg = err.response?.data?.message || err.message || 'Failed to load session';
      showToast(errorMsg, 'error');
      return null;
    }
  }, [showToast]);

  const analyzeSession = useCallback(async (sessionId: string): Promise<PatternAnalysisResult | null> => {
    try {
      const result = await aiPatternService.analyzeSession(sessionId);
      if (result.isPattern) {
        showToast('Pattern detected in session!', 'success');
      } else {
        showToast('No pattern detected in this session', 'info');
      }
      return result;
    } catch (err: any) {
      const errorMsg = err.response?.data?.message || err.message || 'Failed to analyze session';
      showToast(errorMsg, 'error');
      return null;
    }
  }, [showToast]);

  const compileAndSubmitPatterns = useCallback(async (): Promise<{
    compiled: number;
    submitted: number;
    errors: string[];
  } | null> => {
    try {
      const result = await aiPatternService.compileAndSubmitPatterns();
      if (result.compiled > 0) {
        showToast(`Compiled ${result.compiled} patterns, submitted ${result.submitted} for review`, 'success');
      } else {
        showToast('No new patterns found to compile', 'info');
      }
      return result;
    } catch (err: any) {
      const errorMsg = err.response?.data?.message || err.message || 'Failed to compile patterns';
      showToast(errorMsg, 'error');
      return null;
    }
  }, [showToast]);

  const loadCostAnalytics = useCallback(async (dateFrom?: string, dateTo?: string) => {
    // Only the latest read counts: an older range's late answer must not replace a newer one's.
    const request = ++costRequest.current;
    setCostPending(true);
    try {
      const data = await aiPatternService.getCostAnalytics(dateFrom, dateTo);
      if (mountedRef.current && request === costRequest.current) {
        setCostAnalytics(data);
        setCostBounds({ dateFrom, dateTo });
        setCostError(null);
        setCostLoading(false);
        setCostPending(false);
      }
    } catch (err: any) {
      if (request !== costRequest.current) return;
      const errorMsg = err.response?.data?.message || err.message || 'Failed to load cost analytics';
      if (mountedRef.current) {
        setCostError(errorMsg);
        setCostLoading(false);
        setCostPending(false);
      }
      showToast(errorMsg, 'error');
    }
  }, [showToast]);

  const loadLearningStats = useCallback(async () => {
    try {
      const data = await aiPatternService.getLearningStats();
      if (mountedRef.current) {
        setLearningStats(data);
      }
    } catch (err: any) {
      const errorMsg = err.response?.data?.message || err.message || 'Failed to load learning stats';
      showToast(errorMsg, 'error');
    }
  }, [showToast]);

  // Load sessions on mount. Cost is read by the view that shows it, for the range that view shows.
  useEffect(() => {
    loadSessions();
    loadLearningStats();
  }, [loadSessions, loadLearningStats]);

  return {
    sessions,
    loading,
    error,
    loadSessions,
    getSession,
    analyzeSession,
    compileAndSubmitPatterns,
    costAnalytics,
    costBounds,
    costLoading,
    costPending,
    costError,
    loadCostAnalytics,
    learningStats,
    loadLearningStats,
  };
};
